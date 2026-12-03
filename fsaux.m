// Injected into eyeREST (Tauri app) via an LC_LOAD_DYLIB load command.
//
// 1. Always-on-top Tao windows (the blink smile overlay) join all Spaces,
//    including other apps' full-screen Spaces, at status-bar level.
// 2. The app is forced to be a menu-bar-only agent (no Dock icon); macOS only
//    shows such overlays over full-screen apps for agent apps.
// 3. The main window: minimize hides the window (reopen it via the menu-bar
//    icon's Open), close quits the app after a confirmation. The window's traffic lights are HTML
//    calling Tauri's minimize() (-> miniaturize:) and hide() (-> orderOut:).
// 4. JS injection (fsaux-inject.js): automatic camera, smile while no face is
//    detected, auto-start of monitoring.
// 5. Menu-bar icon menu: Open / Start / Stop / Exit.
// 6. The overlay is re-centered on the current screen whenever it is shown.
// 7. Usage statistics: screen-on time per day from the power-management log,
//    screen sleep/wake and every appearance of the smile are reported to the
//    JS, which keeps the daily statistics and draws them.
// 8. Run at startup: the app is registered as a login item (SMAppService
//    mainAppService). A second copy of the app quits.
// 10. Runs without the App Sandbox; the web data is moved out of the sandbox
//     container once (section 9).
// 9. The main window stays hidden at launch (monitoring starts by itself); it
//    opens via the menu's Open, by opening the app again while it runs, or
//    when the JS asks (camera permission / first-run intro still pending).
#import <AppKit/AppKit.h>
#import <objc/runtime.h>
#import <objc/message.h>
#import <WebKit/WebKit.h>
#import <ServiceManagement/ServiceManagement.h>
#import <AVFoundation/AVFoundation.h>

static const NSWindowCollectionBehavior kAdd =
    NSWindowCollectionBehaviorCanJoinAllSpaces |
    NSWindowCollectionBehaviorFullScreenAuxiliary |
    NSWindowCollectionBehaviorStationary |
    NSWindowCollectionBehaviorIgnoresCycle;
static const NSWindowCollectionBehavior kRemove =
    NSWindowCollectionBehaviorFullScreenPrimary |
    NSWindowCollectionBehaviorFullScreenNone |
    NSWindowCollectionBehaviorMoveToActiveSpace |
    NSWindowCollectionBehaviorManaged;

static void (*origSetLevel)(id, SEL, NSWindowLevel);
static void (*origSetCB)(id, SEL, NSWindowCollectionBehavior);
static BOOL (*origSetPolicy)(id, SEL, NSApplicationActivationPolicy);
static void (*origPerformClose)(id, SEL, id);
static void (*origClose)(id, SEL);
static void (*origOrderOut)(id, SEL, id);
static void (*origMiniaturize)(id, SEL, id);
static void (*origPerformMiniaturize)(id, SEL, id);
static void (*origDeminiaturize)(id, SEL, id);
static BOOL (*origIsMiniaturized)(id, SEL);

// Log file: ~/Library/Logs/eyeREST-patch.log
static const unsigned long long kLogMaxBytes = 2 * 1024 * 1024;
static void fsaux_log(NSWindow *w, NSString *what) {
    NSString *p = [NSHomeDirectory() stringByAppendingPathComponent:@"Library/Logs/eyeREST-patch.log"];
    NSString *line = [NSString stringWithFormat:@"%@ %@ %@ title=%@ level=%ld cb=0x%lx style=0x%lx frame=%@\n",
        [NSDate date], what, NSStringFromClass([w class]), w.title, (long)w.level,
        (unsigned long)w.collectionBehavior, (unsigned long)w.styleMask, NSStringFromRect(w.frame)];
    NSFileHandle *h = [NSFileHandle fileHandleForWritingAtPath:p];
    if (!h) { [line writeToFile:p atomically:NO encoding:NSUTF8StringEncoding error:nil]; return; }
    // Capped: at 2 MB the log becomes fsaux.log.old (replacing the previous
    // one) and a new log starts, so at most about 4 MB are kept.
    if ([h seekToEndOfFile] > kLogMaxBytes) {
        [h closeFile];
        NSString *old = [p stringByAppendingString:@".old"];
        NSFileManager *fm = [NSFileManager defaultManager];
        [fm removeItemAtPath:old error:nil];
        [fm moveItemAtPath:p toPath:old error:nil];
        [line writeToFile:p atomically:NO encoding:NSUTF8StringEncoding error:nil];
        return;
    }
    [h writeData:[line dataUsingEncoding:NSUTF8StringEncoding]]; [h closeFile];
}

static BOOL fsaux_isTao(NSWindow *w) {
    return [NSStringFromClass([w class]) hasPrefix:@"Tao"];
}

static BOOL quitting;

// Until the user opens it, the main window stays hidden after launch.
static BOOL keepMainHidden = YES;

// The smile overlay: the Tao window the app itself makes always-on-top.
static __weak NSWindow *overlayWindow;

static BOOL fsaux_isOverlay(NSWindow *w) {
    return w && w == overlayWindow;
}

static BOOL fsaux_isMainWindow(NSWindow *w) {
    // The main window has no native title bar (its traffic lights are HTML),
    // so it is identified as "the Tao window that isn't the overlay".
    return !quitting && fsaux_isTao(w) && !fsaux_isOverlay(w);
}

// --- 1. overlay over full-screen Spaces ---

static const NSWindowLevel kOverlayLevel = NSStatusWindowLevel;

static void hookSetLevel(NSWindow *self, SEL _cmd, NSWindowLevel level) {
    if (!overlayWindow && level > NSNormalWindowLevel && fsaux_isTao(self)) overlayWindow = self;
    if (fsaux_isOverlay(self)) {
        origSetLevel(self, _cmd, MAX(level, kOverlayLevel));
        origSetCB(self, @selector(setCollectionBehavior:), (self.collectionBehavior & ~kRemove) | kAdd);
        fsaux_log(self, @"setLevel(top)");
    } else {
        origSetLevel(self, _cmd, level);
    }
}

static void hookSetCB(NSWindow *self, SEL _cmd, NSWindowCollectionBehavior cb) {
    if (fsaux_isOverlay(self)) cb = (cb & ~kRemove) | kAdd;
    origSetCB(self, _cmd, cb);
}

// The app centers the overlay once, when it creates it, so after switching
// between a big and a small display it ends up off-center. Re-center it on the
// screen in use (the one with the active app's focused window) whenever it
// is shown and whenever the display setup changes.
static void (*origOrderWindow)(id, SEL, NSWindowOrderingMode, NSInteger);
static void (*origOrderFrontRegardless)(id, SEL);

static void fsaux_centerOverlay(NSWindow *w) {
    NSScreen *screen = [NSScreen mainScreen] ?: w.screen;
    if (!screen) return;
    NSRect vis = screen.frame, f = w.frame;  // same as the app's own centering
    NSPoint o = NSMakePoint(round(NSMidX(vis) - f.size.width / 2), round(NSMidY(vis) - f.size.height / 2));
    if (!NSEqualPoints(o, f.origin)) {
        [w setFrameOrigin:o];
        fsaux_log(w, @"overlay centered");
    }
}

static void fsaux_runJS(NSString *js);

// The overlay just went from hidden to visible: one smile, counted by the JS
// unless it is the no-face smile.
static void fsaux_overlayShowing(NSWindow *w) {
    fsaux_centerOverlay(w);
    if (!w.isVisible) fsaux_runJS(@"window.__fsaux && window.__fsaux.smileShown()");
}

static BOOL fsaux_isMainWindow(NSWindow *w);
static BOOL fsaux_keepHidden(NSWindow *w);

static void hookOrderWindow(NSWindow *self, SEL _cmd, NSWindowOrderingMode mode, NSInteger rel) {
    if (mode != NSWindowOut && fsaux_isOverlay(self)) fsaux_overlayShowing(self);
    if (mode != NSWindowOut && fsaux_keepHidden(self)) return;
    origOrderWindow(self, _cmd, mode, rel);
}

static void hookOrderFrontRegardless(NSWindow *self, SEL _cmd) {
    if (fsaux_isOverlay(self)) fsaux_overlayShowing(self);
    if (fsaux_keepHidden(self)) return;
    origOrderFrontRegardless(self, _cmd);
}

static void fsaux_observeScreenChanges(void) {
    [[NSNotificationCenter defaultCenter] addObserverForName:NSApplicationDidChangeScreenParametersNotification
        object:nil queue:nil usingBlock:^(NSNotification *n) {
            if (overlayWindow) fsaux_centerOverlay(overlayWindow);
            // Opening the lid or (un)plugging a display can change the
            // usable cameras without a camera notification.
            fsaux_runJS(@"window.__fsaux && window.__fsaux.cameraChanged && window.__fsaux.cameraChanged()");
        }];
}

// While eyeREST is the active app and its main window is focused, that window
// sits just above the overlay so the smile never blocks the settings; otherwise
// it is an ordinary window again. (An agent app's window can stay key while the
// app is inactive, so app activation is checked too.)
static void fsaux_updateMainWindowLevel(void) {
    for (NSWindow *w in NSApp.windows) {
        if (!fsaux_isMainWindow(w)) continue;
        BOOL front = NSApp.isActive && w.isKeyWindow && w.isVisible;
        NSWindowLevel want = front ? kOverlayLevel + 1 : NSNormalWindowLevel;
        if (w.level != want) origSetLevel(w, @selector(setLevel:), want);
    }
}

static void fsaux_observeMainWindowFocus(void) {
    NSNotificationCenter *nc = [NSNotificationCenter defaultCenter];
    for (NSNotificationName name in @[NSWindowDidBecomeKeyNotification, NSWindowDidResignKeyNotification,
                                      NSApplicationDidBecomeActiveNotification, NSApplicationDidResignActiveNotification]) {
        [nc addObserverForName:name object:nil queue:nil usingBlock:^(NSNotification *n) {
            fsaux_updateMainWindowLevel();
        }];
    }
}

// --- 2. no Dock icon ---

static BOOL hookSetPolicy(NSApplication *self, SEL _cmd, NSApplicationActivationPolicy p) {
    return origSetPolicy(self, _cmd, NSApplicationActivationPolicyAccessory);
}

// --- 3. minimize = hide, close = quit ---

static void fsaux_quit(NSWindow *w, NSString *why) {
    quitting = YES;
    fsaux_log(w, why);
    origOrderOut(w, @selector(orderOut:), nil);
    // We are inside tao's event handler (it holds a lock that terminate: needs),
    // so quit on the next run-loop turn; hard-exit if that doesn't finish.
    dispatch_async(dispatch_get_main_queue(), ^{ [NSApp terminate:nil]; });
    dispatch_after(dispatch_time(DISPATCH_TIME_NOW, 2 * NSEC_PER_SEC), dispatch_get_main_queue(), ^{ exit(0); });
}

// Every user-initiated exit asks first (logout/shutdown don't go through here).
// The alert runs on the next run-loop turn, outside tao's event handler.
static NSString *uiLang = @"en";  // app language code, reported by the JS
static NSNumber *currentRate;       // blinks per minute over the last 10 minutes, from the JS (nil = no data)
static NSMenuItem *rateItem;       // the menu's current-rate line (set once the menu exists)
static NSString *fsaux_currentRateText(void);
static void fsaux_updateTrayColor(void);

// Exit dialog texts: title, message, quit, cancel.
static NSArray<NSString *> *fsaux_quitTexts(void) {
    static NSDictionary<NSString *, NSArray<NSString *> *> *texts;
    if (!texts) texts = @{
        @"en": @[@"Quit eyeREST?", @"Your blinking will no longer be monitored.", @"Quit", @"Cancel"],
        @"de": @[@"eyeREST beenden?", @"Ihre Blinzler werden dann nicht mehr überwacht.", @"Beenden", @"Abbrechen"],
        @"it": @[@"Uscire da eyeREST?", @"I tuoi battiti di ciglia non saranno più monitorati.", @"Esci", @"Annulla"],
        @"es": @[@"¿Salir de eyeREST?", @"Tus parpadeos dejarán de monitorizarse.", @"Salir", @"Cancelar"],
        @"ru": @[@"Выйти из eyeREST?", @"Моргания больше не будут отслеживаться.", @"Выйти", @"Отменить"],
        @"ja": @[@"eyeREST を終了しますか？", @"まばたきのモニタリングが停止します。", @"終了", @"キャンセル"],
        @"zh": @[@"退出 eyeREST？", @"将不再监测您的眨眼。", @"退出", @"取消"],
    };
    return texts[uiLang] ?: texts[@"en"];
}
static BOOL confirming;

static void fsaux_confirmQuit(NSWindow *w, NSString *why) {
    if (confirming || quitting) return;
    confirming = YES;
    dispatch_async(dispatch_get_main_queue(), ^{
        [NSApp activateIgnoringOtherApps:YES];
        NSAlert *a = [NSAlert new];
        NSArray<NSString *> *tx = fsaux_quitTexts();
        a.messageText = tx[0];
        a.informativeText = tx[1];
        [a addButtonWithTitle:tx[2]];
        [a addButtonWithTitle:tx[3]].keyEquivalent = @"\033";
        // runModal resets the level, and macOS may not let a background agent
        // app come to the front: raise the alert once the modal loop runs.
        [[NSRunLoop mainRunLoop] performInModes:@[NSModalPanelRunLoopMode] block:^{
            a.window.level = NSStatusWindowLevel + 2;  // above the main window and the smile
            [a.window orderFrontRegardless];
            [a.window makeKeyWindow];
        }];
        BOOL quit = [a runModal] == NSAlertFirstButtonReturn;
        confirming = NO;
        if (quit) fsaux_quit(w, why);
        else fsaux_log(w, [why stringByAppendingString:@" cancelled"]);
    });
}

static void hookPerformClose(NSWindow *self, SEL _cmd, id sender) {
    if (fsaux_isMainWindow(self)) return fsaux_confirmQuit(self, @"performClose->quit");
    origPerformClose(self, _cmd, sender);
}

// eyeREST's HTML close button calls Tauri's window.hide(), i.e. orderOut:.
static void hookOrderOut(NSWindow *self, SEL _cmd, id sender) {
    if (fsaux_isMainWindow(self) && self.isVisible) return fsaux_confirmQuit(self, @"orderOut->quit");
    origOrderOut(self, _cmd, sender);
}

static void hookClose(NSWindow *self, SEL _cmd) {
    // Programmatic close (e.g. a custom HTML close button calling window.close()).
    if (fsaux_isMainWindow(self) && self.isVisible) return fsaux_confirmQuit(self, @"close->quit");
    origClose(self, _cmd);
}

// The window hidden by minimize; reported as minimized so the menu-bar icon's
// "if minimized, unminimize" logic brings it back via deminiaturize:.
static __weak NSWindow *hiddenWindow;

static void fsaux_hide(NSWindow *w, NSString *why) {
    fsaux_log(w, why);
    hiddenWindow = w;
    origOrderOut(w, @selector(orderOut:), nil);
}

static BOOL hookIsMiniaturized(NSWindow *self, SEL _cmd) {
    if (self == hiddenWindow && !self.isVisible) return YES;
    return origIsMiniaturized(self, _cmd);
}

static void hookMiniaturize(NSWindow *self, SEL _cmd, id sender) {
    if (fsaux_isMainWindow(self)) return fsaux_hide(self, @"miniaturize->hide");
    origMiniaturize(self, _cmd, sender);
}

static void hookPerformMiniaturize(NSWindow *self, SEL _cmd, id sender) {
    if (fsaux_isMainWindow(self)) return fsaux_hide(self, @"performMiniaturize->hide");
    origPerformMiniaturize(self, _cmd, sender);
}

static void hookDeminiaturize(NSWindow *self, SEL _cmd, id sender) {
    if (self == hiddenWindow) {
        hiddenWindow = nil;
        keepMainHidden = NO;
        fsaux_log(self, @"deminiaturize->show");
        [NSApp activateIgnoringOtherApps:YES];
        [self makeKeyAndOrderFront:nil];
        return;
    }
    origDeminiaturize(self, _cmd, sender);
}

// After launch the main window is not shown; it counts as
// minimized, so the menu's Open (deminiaturize:) brings it up. Ghosting it for
// a camera request is still allowed.
static BOOL ghosted;

static BOOL fsaux_keepHidden(NSWindow *w) {
    if (!keepMainHidden || ghosted || !fsaux_isMainWindow(w)) return NO;
    if (hiddenWindow != w) { hiddenWindow = w; fsaux_log(w, @"launch: main window kept hidden"); }
    return YES;
}

static void *swizzle(Class c, SEL sel, void *imp) {
    return (void *)method_setImplementation(class_getInstanceMethod(c, sel), (IMP)imp);
}

// --- 4. JavaScript injection into the app's WebViews ---
// Contents/Resources/fsaux-inject.js is added as a user script to every
// WKWebView. JS talks back via window.webkit.messageHandlers.fsaux.postMessage
// ({cmd: 'log', msg} | {cmd: 'state', running} | {cmd: 'ghost', on} | {cmd: 'menu', item} |
//  {cmd: 'windows'} | {cmd: 'write', name, data} | {cmd: 'screentime'} | {cmd: 'export', name, data} |
//  {cmd: 'copyview', x, y, w, h} | {cmd: 'relaunch'}).

static NSHashTable<WKWebView *> *webViews;  // weak
static BOOL monitoringRunning;
static id fsaux_menuTarget(void);
static void fsaux_sendScreenTime(void);
static void fsaux_sendScreenState(void);
static void fsaux_setAutostart(BOOL on);
static NSWindow *fsaux_mainWindow(void);
static void fsaux_sendAutostart(void);

// WebKit only grants camera requests while the page's window is on screen.
// When the hidden main window needs the camera, show it fully transparent,
// click-through and without activating the app, until the request finishes.
static int ghostCount;
static BOOL ghostWasMinimized;  // window was hidden by minimize (hiddenWindow)

static void fsaux_unghost(NSWindow *w) {
    ghosted = NO;
    ghostWasMinimized = NO;
    ghostCount = 0;
    w.alphaValue = 1;
    w.ignoresMouseEvents = NO;
}

static void fsaux_ghost(NSWindow *w, BOOL on) {
    if (!w) return;
    if (on) {
        if (++ghostCount > 1 || w.isVisible) return;
        fsaux_log(w, @"ghost show (camera request while hidden)");
        ghosted = YES;
        // Otherwise AppKit treats ordering it front as un-minimizing, which
        // would activate the app via the deminiaturize: hook.
        ghostWasMinimized = (w == hiddenWindow);
        hiddenWindow = nil;
        w.alphaValue = 0;
        w.ignoresMouseEvents = YES;
        [w orderFrontRegardless];
        // Safety net in case a request never finishes.
        dispatch_after(dispatch_time(DISPATCH_TIME_NOW, 10 * NSEC_PER_SEC), dispatch_get_main_queue(), ^{
            if (ghosted) { ghostCount = 1; fsaux_ghost(w, NO); }
        });
    } else {
        if (ghostCount > 0) ghostCount--;
        if (ghostCount > 0 || !ghosted) return;
        fsaux_log(w, @"ghost hide");
        origOrderOut(w, @selector(orderOut:), nil);
        if (ghostWasMinimized) hiddenWindow = w;
        fsaux_unghost(w);
    }
}

@interface FsauxBridge : NSObject <WKScriptMessageHandler>
@end

@implementation FsauxBridge
- (void)userContentController:(WKUserContentController *)ucc didReceiveScriptMessage:(WKScriptMessage *)m {
    NSDictionary *d = [m.body isKindOfClass:[NSDictionary class]] ? m.body : @{};
    NSString *cmd = d[@"cmd"];
    if ([cmd isEqual:@"log"]) {
        fsaux_log(m.webView.window, [NSString stringWithFormat:@"JS %@", d[@"msg"]]);
    } else if ([cmd isEqual:@"state"]) {
        // Sent on every change of running state, language or current rate.
        BOOL was = monitoringRunning;
        static BOOL logged;
        monitoringRunning = [d[@"running"] boolValue];
        if ([d[@"lang"] isKindOfClass:[NSString class]]) uiLang = d[@"lang"];
        currentRate = [d[@"rate"] isKindOfClass:[NSNumber class]] ? d[@"rate"] : nil;
        // Live, also while the menu is open.
        if (rateItem) rateItem.title = fsaux_currentRateText();
        fsaux_updateTrayColor();
        if (!logged || was != monitoringRunning) fsaux_log(m.webView.window, monitoringRunning ? @"state running" : @"state stopped");
        logged = YES;
    } else if ([cmd isEqual:@"ghost"]) {
        fsaux_ghost(m.webView.window, [d[@"on"] boolValue]);
    } else if ([cmd isEqual:@"menu"]) {
        // Debug: trigger a menu item without clicking ({cmd: 'menu', item: 'stop'}).
        SEL sel = NSSelectorFromString([d[@"item"] stringByAppendingString:@":"]);
        id t = fsaux_menuTarget();
        if ([t respondsToSelector:sel]) ((void (*)(id, SEL, id))objc_msgSend)(t, sel, nil);
    } else if ([cmd isEqual:@"screentime"]) {
        // The JS asks when it starts and when the statistics panel opens.
        fsaux_sendScreenTime();
        fsaux_sendScreenState();
    } else if ([cmd isEqual:@"autostart"]) {
        // {cmd: 'autostart'} reports the state, {cmd: 'autostart', on} changes it.
        if (d[@"on"]) fsaux_setAutostart([d[@"on"] boolValue]);
        fsaux_sendAutostart();
    } else if ([cmd isEqual:@"relaunch"]) {
        // Quit and start again (at most every 10 minutes): a shell opens the
        // app again once this process has ended.
        NSUserDefaults *ud = [NSUserDefaults standardUserDefaults];
        double last = [ud doubleForKey:@"fsaux-last-relaunch"], now = [NSDate date].timeIntervalSince1970;
        if (now - last < 600) { fsaux_log(m.webView.window, @"relaunch skipped (last one under 10 minutes ago)"); return; }
        [ud setDouble:now forKey:@"fsaux-last-relaunch"];
        [ud synchronize];
        NSTask *t = [NSTask new];
        t.executableURL = [NSURL fileURLWithPath:@"/bin/sh"];
        t.arguments = @[@"-c", [NSString stringWithFormat:@"while kill -0 %d 2>/dev/null; do sleep 0.5; done; sleep 1; /usr/bin/open -b com.vinlemon.eyeREST", getpid()]];
        NSError *err;
        if (![t launchAndReturnError:&err]) { fsaux_log(m.webView.window, [NSString stringWithFormat:@"relaunch failed: %@", err]); return; }
        fsaux_quit(fsaux_mainWindow(), @"relaunch");
    } else if ([cmd isEqual:@"copyview"]) {
        // {cmd: 'copyview', x, y, w, h}: copy that part of the page (CSS px)
        // to the clipboard as an image, exactly as it is shown.
        WKWebView *wv = m.webView;
        WKSnapshotConfiguration *cfg = [WKSnapshotConfiguration new];
        cfg.rect = NSMakeRect([d[@"x"] doubleValue], [d[@"y"] doubleValue], [d[@"w"] doubleValue], [d[@"h"] doubleValue]);
        [wv takeSnapshotWithConfiguration:cfg completionHandler:^(NSImage *img, NSError *err) {
            BOOL ok = NO;
            if (img) {
                NSPasteboard *pb = [NSPasteboard generalPasteboard];
                [pb clearContents];
                ok = [pb writeObjects:@[img]];
            }
            fsaux_log(wv.window, [NSString stringWithFormat:@"copy view: %@ %@", ok ? @"ok" : @"failed", err ?: @""]);
            [wv evaluateJavaScript:[NSString stringWithFormat:@"window.__fsaux && window.__fsaux.copied && window.__fsaux.copied(%@)", ok ? @"true" : @"false"] completionHandler:nil];
        }];
    } else if ([cmd isEqual:@"export"]) {
        // {cmd: 'export', name, data}: save the statistics as a file the user picks.
        NSString *name = [[d[@"name"] description] lastPathComponent], *data = [d[@"data"] description];
        NSWindow *w = m.webView.window;
        dispatch_async(dispatch_get_main_queue(), ^{
            NSSavePanel *p = [NSSavePanel savePanel];
            p.nameFieldStringValue = name;
            p.canCreateDirectories = YES;
            [NSApp activateIgnoringOtherApps:YES];
            [p beginSheetModalForWindow:w completionHandler:^(NSModalResponse r) {
                if (r != NSModalResponseOK || !p.URL) return;
                NSError *err;
                BOOL ok = [data writeToURL:p.URL atomically:YES encoding:NSUTF8StringEncoding error:&err];
                fsaux_log(w, [NSString stringWithFormat:@"export %@: %@", p.URL.path, ok ? @"ok" : err]);
            }];
        });
    } else if ([cmd isEqual:@"windows"]) {
        for (NSWindow *w in NSApp.windows) {
            fsaux_log(w, w.isVisible ? @"window (visible)" : @"window (hidden)");
            NSMutableArray *stack = [NSMutableArray arrayWithObject:@[w.contentView ?: [NSNull null], @0]];
            while (stack.count) {
                NSArray *e = stack.lastObject; [stack removeLastObject];
                if (e[0] == [NSNull null]) continue;
                NSView *v = e[0]; int d = [e[1] intValue];
                fsaux_log(w, [NSString stringWithFormat:@"  view %*s%@ %@", d * 2, "", NSStringFromClass([v class]), NSStringFromRect(v.frame)]);
                if (d < 6) for (NSView *c in v.subviews.reverseObjectEnumerator) [stack addObject:@[c, @(d + 1)]];
            }
        }
    } else if ([cmd isEqual:@"write"]) {
        NSString *dir = [NSTemporaryDirectory() stringByAppendingPathComponent:@"fsaux-dump"];
        [[NSFileManager defaultManager] createDirectoryAtPath:dir withIntermediateDirectories:YES attributes:nil error:nil];
        NSString *name = [[d[@"name"] description] lastPathComponent];
        [[d[@"data"] description] writeToFile:[dir stringByAppendingPathComponent:name] atomically:YES encoding:NSUTF8StringEncoding error:nil];
    }
}
@end

static id (*origWebViewInit)(id, SEL, NSRect, WKWebViewConfiguration *);

static id hookWebViewInit(WKWebView *self, SEL _cmd, NSRect frame, WKWebViewConfiguration *cfg) {
    static FsauxBridge *bridge;
    if (!bridge) bridge = [FsauxBridge new];
    NSString *path = [[NSBundle mainBundle] pathForResource:@"fsaux-inject" ofType:@"js"];
    NSString *js = path ? [NSString stringWithContentsOfFile:path encoding:NSUTF8StringEncoding error:nil] : nil;
    if (js) {
        WKUserContentController *ucc = cfg.userContentController;
        @try { [ucc addScriptMessageHandler:bridge name:@"fsaux"]; } @catch (NSException *e) {}
        [ucc addUserScript:[[WKUserScript alloc] initWithSource:js
            injectionTime:WKUserScriptInjectionTimeAtDocumentStart forMainFrameOnly:YES]];
    }
    id wv = origWebViewInit(self, _cmd, frame, cfg);
    if (!webViews) webViews = [NSHashTable weakObjectsHashTable];
    if (wv) [webViews addObject:wv];
    return wv;
}

// --- 7. usage statistics ---
// Screen-on seconds per local day, from the "Display is turned on/off" (and
// sleep) entries of `pmset -g log`. macOS keeps about a week of that log, so the
// JS stores each day it receives. Days before the log's first entry are left
// out, and the first one is partial.

static NSDictionary *fsaux_screenTimeFromLog(NSString *log) {
    static NSRegularExpression *re;
    if (!re) re = [NSRegularExpression regularExpressionWithPattern:
        @"^(\\d{4}-\\d\\d-\\d\\d \\d\\d:\\d\\d:\\d\\d [+-]\\d{4}) +(?:Notification +\\tDisplay is turned (on|off)|(Sleep) +\\t)"
        options:NSRegularExpressionAnchorsMatchLines error:nil];
    NSDateFormatter *fmt = [NSDateFormatter new];
    fmt.locale = [NSLocale localeWithLocaleIdentifier:@"en_US_POSIX"];
    fmt.dateFormat = @"yyyy-MM-dd HH:mm:ss Z";
    NSDateFormatter *dayFmt = [NSDateFormatter new];
    dayFmt.locale = fmt.locale;
    dayFmt.dateFormat = @"yyyy-MM-dd";
    NSDateFormatter *hourFmt = [NSDateFormatter new];
    hourFmt.locale = fmt.locale;
    hourFmt.dateFormat = @"yyyy-MM-dd HH";
    NSCalendar *cal = [NSCalendar currentCalendar];
    NSMutableDictionary<NSString *, NSNumber *> *days = [NSMutableDictionary dictionary];
    NSMutableDictionary<NSString *, NSNumber *> *hours = [NSMutableDictionary dictionary];

    // Split each screen-on interval at hour boundaries (day boundaries are
    // hour boundaries too) and add it up per local day and per local hour.
    __block NSDate *onSince = nil, *first = nil;
    void (^addRange)(NSDate *, NSDate *) = ^(NSDate *a, NSDate *b) {
        while ([a compare:b] == NSOrderedAscending) {
            NSDateComponents *c = [cal components:NSCalendarUnitYear | NSCalendarUnitMonth | NSCalendarUnitDay | NSCalendarUnitHour fromDate:a];
            NSDate *next = [cal dateByAddingUnit:NSCalendarUnitHour value:1 toDate:[cal dateFromComponents:c] options:0];
            NSDate *end = [next compare:b] == NSOrderedAscending ? next : b;
            NSTimeInterval sec = [end timeIntervalSinceDate:a];
            NSString *d = [dayFmt stringFromDate:a], *h = [hourFmt stringFromDate:a];
            days[d] = @(days[d].doubleValue + sec);
            hours[h] = @(hours[h].doubleValue + sec);
            a = end;
        }
    };
    for (NSTextCheckingResult *m in [re matchesInString:log options:0 range:NSMakeRange(0, log.length)]) {
        NSDate *t = [fmt dateFromString:[log substringWithRange:[m rangeAtIndex:1]]];
        if (!t) continue;
        if (!first) first = t;
        BOOL on = [m rangeAtIndex:2].location != NSNotFound && [[log substringWithRange:[m rangeAtIndex:2]] isEqual:@"on"];
        if (on) { if (!onSince) onSince = t; }
        else if (onSince) { addRange(onSince, t); onSince = nil; }
    }
    if (onSince) addRange(onSince, [NSDate date]);
    if (!first) return nil;
    return @{@"first": [dayFmt stringFromDate:first], @"firstHour": [hourFmt stringFromDate:first], @"days": days, @"hours": hours};
}

static void fsaux_sendScreenTime(void) {
    dispatch_async(dispatch_get_global_queue(QOS_CLASS_UTILITY, 0), ^{
        NSTask *task = [NSTask new];
        task.executableURL = [NSURL fileURLWithPath:@"/usr/bin/pmset"];
        task.arguments = @[@"-g", @"log"];
        NSPipe *pipe = [NSPipe pipe];
        task.standardOutput = pipe;
        task.standardError = [NSFileHandle fileHandleWithNullDevice];
        NSError *err;
        if (![task launchAndReturnError:&err]) {
            dispatch_async(dispatch_get_main_queue(), ^{ fsaux_log(nil, [NSString stringWithFormat:@"pmset failed: %@", err]); });
            return;
        }
        NSData *data = [pipe.fileHandleForReading readDataToEndOfFile];
        [task waitUntilExit];
        NSString *log = [[NSString alloc] initWithData:data encoding:NSUTF8StringEncoding] ?: @"";
        NSDictionary *st = fsaux_screenTimeFromLog(log);
        dispatch_async(dispatch_get_main_queue(), ^{
            fsaux_log(nil, [NSString stringWithFormat:@"screen time: %lu bytes of log, %lu days from %@",
                (unsigned long)data.length, (unsigned long)[st[@"days"] count], st[@"first"]]);
            if (!st) return;
            NSData *json = [NSJSONSerialization dataWithJSONObject:st options:0 error:nil];
            fsaux_runJS([NSString stringWithFormat:@"window.__fsaux && window.__fsaux.screenTime(%@)",
                [[NSString alloc] initWithData:json encoding:NSUTF8StringEncoding]]);
        });
    });
}

// Screen asleep or the session locked: tracking time stops counting.
static BOOL screenAsleep, sessionLocked;

static void fsaux_sendScreenState(void) {
    fsaux_runJS([NSString stringWithFormat:@"window.__fsaux && window.__fsaux.screenOn(%@)",
        (screenAsleep || sessionLocked) ? @"false" : @"true"]);
}

// WebKit holds back the page's "devicechange" event while the window is
// hidden, so camera plugs/unplugs are reported to the JS from here.
static void fsaux_observeCameras(void) {
    NSNotificationCenter *nc = [NSNotificationCenter defaultCenter];
    for (NSNotificationName name in @[AVCaptureDeviceWasConnectedNotification, AVCaptureDeviceWasDisconnectedNotification]) {
        [nc addObserverForName:name object:nil queue:[NSOperationQueue mainQueue] usingBlock:^(NSNotification *n) {
            AVCaptureDevice *dev = n.object;
            if ([dev isKindOfClass:[AVCaptureDevice class]] && ![dev hasMediaType:AVMediaTypeVideo]) return;
            fsaux_log(nil, [NSString stringWithFormat:@"camera %@: %@",
                [name isEqual:AVCaptureDeviceWasConnectedNotification] ? @"connected" : @"disconnected",
                [dev isKindOfClass:[AVCaptureDevice class]] ? dev.localizedName : @"?"]);
            fsaux_runJS(@"window.__fsaux && window.__fsaux.cameraChanged && window.__fsaux.cameraChanged()");
        }];
    }
}

static void fsaux_observeScreenState(void) {
    NSNotificationCenter *wc = [[NSWorkspace sharedWorkspace] notificationCenter];
    [wc addObserverForName:NSWorkspaceScreensDidSleepNotification object:nil queue:nil usingBlock:^(NSNotification *n) {
        screenAsleep = YES; fsaux_sendScreenState();
    }];
    [wc addObserverForName:NSWorkspaceScreensDidWakeNotification object:nil queue:nil usingBlock:^(NSNotification *n) {
        screenAsleep = NO; fsaux_sendScreenState();
        fsaux_runJS(@"window.__fsaux && window.__fsaux.cameraChanged && window.__fsaux.cameraChanged()");
    }];
    NSDistributedNotificationCenter *dc = [NSDistributedNotificationCenter defaultCenter];
    [dc addObserverForName:@"com.apple.screenIsLocked" object:nil queue:nil usingBlock:^(NSNotification *n) {
        sessionLocked = YES; fsaux_sendScreenState();
    }];
    [dc addObserverForName:@"com.apple.screenIsUnlocked" object:nil queue:nil usingBlock:^(NSNotification *n) {
        sessionLocked = NO; fsaux_sendScreenState();
    }];
}

// --- 8. run at startup ---
// "Run at startup" registers the app itself as a login item
// (SMAppService.mainAppService; macOS opens it at login like a double-click).
// A launchd agent inside the bundle can't be used: launchd refuses to start
// ad-hoc-signed programs that way ("Launch Constraint Violation", no Team ID).
// Earlier versions registered such an agent; it is removed once.

static SMAppService *fsaux_loginItem(void) API_AVAILABLE(macos(13.0)) {
    return [SMAppService mainAppService];
}

static BOOL fsaux_installedCopy(void) {
    return [[NSBundle mainBundle].bundlePath hasPrefix:@"/Applications/"];
}

static void fsaux_setAutostart(BOOL on) {
    if (@available(macOS 13.0, *)) {
        NSError *err;
        BOOL ok = on ? [fsaux_loginItem() registerAndReturnError:&err] : [fsaux_loginItem() unregisterAndReturnError:&err];
        fsaux_log(nil, [NSString stringWithFormat:@"autostart %@: %@ %@", on ? @"on" : @"off", ok ? @"ok" : @"failed", err ?: @""]);
    }
}

static void fsaux_migrateOldLoginAgent(void) {
    if (@available(macOS 13.0, *)) {
        NSUserDefaults *ud = [NSUserDefaults standardUserDefaults];
        if (![ud objectForKey:@"fsaux-autostart-build"] || !fsaux_installedCopy()) return;
        NSError *err;
        [[SMAppService agentServiceWithPlistName:@"com.vinlemon.eyeREST.fsaux-autostart.plist"] unregisterAndReturnError:&err];
        [ud removeObjectForKey:@"fsaux-autostart-build"];
        fsaux_log(nil, [NSString stringWithFormat:@"autostart: old login agent removed %@", err ?: @""]);
        fsaux_setAutostart(YES);  // it was on
    }
}

static void fsaux_sendAutostart(void) {
    NSString *state = @"unsupported";
    if (@available(macOS 13.0, *)) {
        switch (fsaux_loginItem().status) {
            case SMAppServiceStatusEnabled: state = @"on"; break;
            case SMAppServiceStatusRequiresApproval: state = @"approval"; break;
            default: state = @"off";
        }
    }
    fsaux_runJS([NSString stringWithFormat:@"window.__fsaux && window.__fsaux.autostartState('%@')", state]);
}

// Only one copy runs: a second one quits before it shows anything.
static void fsaux_quitIfDuplicate(void) {
    NSString *bid = [NSBundle mainBundle].bundleIdentifier;
    for (NSRunningApplication *a in [NSRunningApplication runningApplicationsWithBundleIdentifier:bid]) {
        if (a.processIdentifier != getpid() && !a.terminated) {
            fsaux_log(nil, [NSString stringWithFormat:@"already running (pid %d), quitting", a.processIdentifier]);
            exit(0);
        }
    }
}

// --- 5. menu-bar icon menu: Open / Start / Stop / Exit ---
// The icon is a TaoTrayTarget view (created by the tray-icon crate) inside the
// NSStatusBarButton; its clicks normally just show the window. Replace them
// with a menu.

static NSWindow *fsaux_mainWindow(void) {
    for (NSWindow *w in NSApp.windows) if (fsaux_isMainWindow(w)) return w;
    return nil;
}

static void fsaux_runJS(NSString *js) {
    NSWindow *main = fsaux_mainWindow();
    for (WKWebView *wv in webViews) {
        if (wv.window == main) [wv evaluateJavaScript:js completionHandler:nil];
    }
}

@interface FsauxMenu : NSObject <NSMenuItemValidation>
@end

@implementation FsauxMenu
- (void)open:(id)sender {
    NSWindow *w = fsaux_mainWindow();
    if (!w) return;
    hiddenWindow = nil;
    keepMainHidden = NO;
    fsaux_unghost(w);
    if (origIsMiniaturized(w, @selector(isMiniaturized))) origDeminiaturize(w, @selector(deminiaturize:), nil);
    [NSApp activateIgnoringOtherApps:YES];
    [w makeKeyAndOrderFront:nil];
}
- (void)start:(id)sender { fsaux_runJS(@"window.__fsaux && window.__fsaux.start()"); }
- (void)stop:(id)sender { fsaux_runJS(@"window.__fsaux && window.__fsaux.stop()"); }
- (void)exit:(id)sender { fsaux_confirmQuit(fsaux_mainWindow(), @"menu exit->quit"); }
// The app's info page, which its footer's robot icon opens (its
// "show_about" command is unused and does nothing).
// Opens the window with the statistics shown.
- (void)stats:(id)sender {
    [self open:sender];
    fsaux_runJS(@"window.__fsaux && window.__fsaux.openStats && window.__fsaux.openStats()");
}
- (void)about:(id)sender {
    [self open:sender];
    fsaux_runJS(@"window.__fsaux && window.__fsaux.about()");
}
- (BOOL)validateMenuItem:(NSMenuItem *)item {
    if (item.action == @selector(start:)) return !monitoringRunning;
    if (item.action == @selector(stop:)) return monitoringRunning;
    return YES;
}
@end

static id fsaux_menuTarget(void) {
    static FsauxMenu *target;
    if (!target) target = [FsauxMenu new];
    return target;
}

// Menu texts in the app's language: Open, Start, Stop, Exit, current rate
// ("%@" = blinks per minute over the last 10 minutes, or "—"), About, Statistics.
static NSArray<NSString *> *fsaux_menuTexts(void) {
    static NSDictionary<NSString *, NSArray<NSString *> *> *texts;
    if (!texts) texts = @{
        @"en": @[@"Open", @"Start", @"Stop", @"Exit", @"Current rate: %@ blinks/min", @"About eyeREST", @"Statistics"],
        @"de": @[@"Öffnen", @"Start", @"Stopp", @"Beenden", @"Aktuelle Rate: %@ Blinzler/min", @"Über eyeREST", @"Statistik"],
        @"it": @[@"Apri", @"Avvia", @"Ferma", @"Esci", @"Ritmo attuale: %@ battiti/min", @"Informazioni su eyeREST", @"Statistiche"],
        @"es": @[@"Abrir", @"Iniciar", @"Detener", @"Salir", @"Ritmo actual: %@ parpadeos/min", @"Acerca de eyeREST", @"Estadísticas"],
        @"ru": @[@"Открыть", @"Старт", @"Стоп", @"Выход", @"Сейчас: %@ морг./мин", @"Об eyeREST", @"Статистика"],
        @"ja": @[@"開く", @"開始", @"停止", @"終了", @"現在: %@ 回/分", @"eyeRESTについて", @"統計"],
        @"zh": @[@"打开", @"开始", @"停止", @"退出", @"当前: %@ 次/分钟", @"关于 eyeREST", @"统计"],
    };
    return texts[uiLang] ?: texts[@"en"];
}


static NSString *fsaux_currentRateText(void) {
    NSString *v = @"—";
    if (currentRate) {
        NSNumberFormatter *f = [NSNumberFormatter new];
        f.locale = [NSLocale localeWithLocaleIdentifier:uiLang];
        f.maximumFractionDigits = 0;
        v = [f stringFromNumber:currentRate];
    }
    return [NSString stringWithFormat:fsaux_menuTexts()[4], v];
}

static void fsaux_showTrayMenu(NSView *view) {
    static NSMenu *menu;
    static NSArray<NSMenuItem *> *items;
    if (!menu) {
        id target = fsaux_menuTarget();
        menu = [[NSMenu alloc] initWithTitle:@"eyeREST"];
        menu.autoenablesItems = YES;
        // Non-clickable: no action, so it shows greyed out.
        rateItem = [menu addItemWithTitle:@"" action:nil keyEquivalent:@""];
        [menu addItem:[NSMenuItem separatorItem]];
        NSMutableArray *list = [NSMutableArray array];
        for (NSString *sel in @[@"open:", @"stats:", @"start:", @"stop:", @"-", @"about:", @"exit:"]) {
            if ([sel isEqual:@"-"]) { [menu addItem:[NSMenuItem separatorItem]]; continue; }
            NSMenuItem *i = [menu addItemWithTitle:@"" action:NSSelectorFromString(sel) keyEquivalent:@""];
            i.target = target;
            [list addObject:i];
        }
        items = list;
    }
    NSArray<NSString *> *tx = fsaux_menuTexts();
    // items: Open, Statistics, Start, Stop, About, Exit
    NSArray<NSString *> *titles = @[tx[0], tx[6], tx[1], tx[2], tx[5], tx[3]];
    for (NSUInteger k = 0; k < items.count; k++) items[k].title = titles[k];
    rateItem.title = fsaux_currentRateText();
    // The status-bar button's appearance follows the menu bar (often dark);
    // the menu should look like any other menu, following the system.
    menu.appearance = NSApp.effectiveAppearance;
    NSView *button = view.superview ?: view;
    [menu popUpMenuPositioningItem:nil atLocation:NSMakePoint(0, -4) inView:button];
}

static void trayMouseDown(NSView *self, SEL _cmd, NSEvent *e) { fsaux_showTrayMenu(self); }
static void trayIgnore(NSView *self, SEL _cmd, NSEvent *e) {}

// Opening the app again while it runs (Finder, Spotlight, Launchpad) shows
// the main window. Added to tao's app delegate once it exists.
static BOOL (*origShouldReopen)(id, SEL, NSApplication *, BOOL);

static BOOL hookShouldReopen(id self, SEL _cmd, NSApplication *app, BOOL visible) {
    fsaux_log(nil, @"reopen -> open main window");
    [fsaux_menuTarget() open:nil];
    return origShouldReopen ? origShouldReopen(self, _cmd, app, visible) : NO;
}

static void fsaux_hookReopenWhenReady(void) {
    id delegate = NSApp.delegate;
    if (!delegate) {
        dispatch_after(dispatch_time(DISPATCH_TIME_NOW, 200 * NSEC_PER_MSEC), dispatch_get_main_queue(), ^{ fsaux_hookReopenWhenReady(); });
        return;
    }
    SEL sel = @selector(applicationShouldHandleReopen:hasVisibleWindows:);
    Class c = [delegate class];
    Method m = class_getInstanceMethod(c, sel);
    if (m) origShouldReopen = (void *)method_setImplementation(m, (IMP)hookShouldReopen);
    else class_addMethod(c, sel, (IMP)hookShouldReopen, "c@:@c");
}

static void fsaux_hookTrayWhenReady(void) {
    Class c = objc_getClass("TaoTrayTarget");
    if (!c) {
        dispatch_after(dispatch_time(DISPATCH_TIME_NOW, 200 * NSEC_PER_MSEC), dispatch_get_main_queue(), ^{ fsaux_hookTrayWhenReady(); });
        return;
    }
    const char *types = method_getTypeEncoding(class_getInstanceMethod([NSView class], @selector(mouseDown:)));
    // class_replaceMethod only touches TaoTrayTarget, never NSView itself.
    class_replaceMethod(c, @selector(mouseDown:), (IMP)trayMouseDown, types);
    class_replaceMethod(c, @selector(rightMouseDown:), (IMP)trayMouseDown, types);
    class_replaceMethod(c, @selector(mouseUp:), (IMP)trayIgnore, types);
    class_replaceMethod(c, @selector(rightMouseUp:), (IMP)trayIgnore, types);
    fsaux_log(nil, @"tray menu installed");
}

// --- menu-bar icon: violet when blinking a lot ---
// The app sets one of four icons (grey, green, red, orange face) through the
// tray-icon crate, which calls -[NSStatusBarButton setImage:]. While the
// current rate (last 10 minutes, from the JS) is above HIGH_RATE blinks/min,
// the green face is shown violet instead: an unusually high rate can mean
// irritated or tired eyes.
// It turns green again only once the rate is down to HIGH_RATE_OFF.
#define HIGH_RATE 30
#define HIGH_RATE_OFF 27  // back to green only at or below this, so it doesn't flicker around 30
static void (*origStatusSetImage)(id, SEL, NSImage *);
static __weak NSButton *trayButton;
static NSImage *trayOriginal;  // the icon the app set last
static BOOL trayViolet;

// Body colour of a face icon: a pixel at the left edge, half-way down
// (the eyes and mouth are further in). RGBA, premultiplied.
static CGImageRef fsaux_cgImage(NSImage *img) {
    NSBitmapImageRep *best = nil;
    for (NSImageRep *r in img.representations)
        if ([r isKindOfClass:[NSBitmapImageRep class]] && (!best || r.pixelsWide > best.pixelsWide)) best = (NSBitmapImageRep *)r;
    if (best) return best.CGImage;
    return [img CGImageForProposedRect:NULL context:nil hints:nil];
}

static CGContextRef fsaux_rgbaContext(CGImageRef cg) {
    size_t w = CGImageGetWidth(cg), h = CGImageGetHeight(cg);
    CGColorSpaceRef cs = CGColorSpaceCreateDeviceRGB();
    CGContextRef ctx = CGBitmapContextCreate(NULL, w, h, 8, w * 4, cs, kCGImageAlphaPremultipliedLast | kCGBitmapByteOrder32Big);
    CGColorSpaceRelease(cs);
    if (ctx) CGContextDrawImage(ctx, CGRectMake(0, 0, w, h), cg);
    return ctx;
}

static NSImage *fsaux_violetVersion(NSImage *img) {
    static NSMapTable<NSImage *, NSImage *> *cache;
    if (!cache) cache = [NSMapTable weakToStrongObjectsMapTable];
    NSImage *done = [cache objectForKey:img];
    if (done) return done == (id)[NSNull null] ? nil : done;
    NSImage *result = nil;
    CGImageRef cg = fsaux_cgImage(img);
    CGContextRef ctx = cg ? fsaux_rgbaContext(cg) : NULL;
    if (ctx) {
        size_t w = CGBitmapContextGetWidth(ctx), h = CGBitmapContextGetHeight(ctx), row = CGBitmapContextGetBytesPerRow(ctx);
        uint8_t *px = CGBitmapContextGetData(ctx);
        size_t sx = MAX((size_t)1, w * 6 / 100), sy = h / 2;
        uint8_t *s = px + sy * row + sx * 4;
        int a = s[3], r = a ? s[0] * 255 / a : 0, g = a ? s[1] * 255 / a : 0, b = a ? s[2] * 255 / a : 0;
        // Only the green face (body clearly green, opaque).
        if (a > 200 && g > 150 && g > r + 60 && g > b + 60) {
            // Every pixel is a mix of white (eyes, mouth) and the body colour,
            // with some alpha at the edges; keep the mix, swap the colour.
            // Premultiplied: white = a, body = k*body + (1-k)*a with
            // k = (a - red) / (255 - body red), from the red channel.
            const int V[3] = {162, 89, 255};  // violet, as saturated as the app's other faces
            double span = 255.0 - r;
            for (size_t y = 0; y < h; y++) {
                uint8_t *p = px + y * row;
                for (size_t x = 0; x < w; x++, p += 4) {
                    int al = p[3];
                    if (!al) continue;
                    double k = (al - p[0]) / span;
                    k = k < 0 ? 0 : k > 1.0 * al / 255 ? 1.0 * al / 255 : k;
                    for (int c = 0; c < 3; c++) {
                        double v = al - k * (255 - V[c]);
                        p[c] = (uint8_t)(v < 0 ? 0 : v > al ? al : v + 0.5);
                    }
                }
            }
            CGImageRef out = CGBitmapContextCreateImage(ctx);
            NSBitmapImageRep *rep = [[NSBitmapImageRep alloc] initWithCGImage:out];
            CGImageRelease(out);
            rep.size = img.size;
            result = [[NSImage alloc] initWithSize:img.size];
            [result addRepresentation:rep];
            result.template = img.template;
        }
        CGContextRelease(ctx);
    }
    [cache setObject:result ?: (id)[NSNull null] forKey:img];
    return result;
}

// The violet copy takes the original's size when it's shown: the tray-icon
// crate sets the image at its full pixel size (200x92) and shrinks it to
// menu-bar size only after setImage:, so a copy sized then was far too big.
static NSImage *fsaux_trayImageFor(NSImage *img) {
    if (!img || !trayViolet) return img;
    NSImage *v = fsaux_violetVersion(img);
    if (!v) return img;
    v.size = img.size;
    for (NSImageRep *r in v.representations) r.size = img.size;
    return v;
}

static void hookStatusSetImage(NSButton *self, SEL _cmd, NSImage *img) {
    trayButton = self;
    trayOriginal = img;
    origStatusSetImage(self, _cmd, img);
    // Swap in the violet copy once the crate has sized the original.
    if (trayViolet) dispatch_async(dispatch_get_main_queue(), ^{
        NSButton *b = trayButton;
        if (b && trayOriginal == img) origStatusSetImage(b, @selector(setImage:), fsaux_trayImageFor(img));
    });
}

static void fsaux_updateTrayColor(void) {
    double rate = currentRate ? currentRate.doubleValue : 0;
    BOOL want = monitoringRunning && currentRate && (trayViolet ? rate > HIGH_RATE_OFF : rate > HIGH_RATE);
    if (want == trayViolet) return;
    trayViolet = want;
    fsaux_log(nil, [NSString stringWithFormat:@"tray icon %@ (rate %@/min)", want ? @"violet" : @"normal", currentRate ?: @"-"]);
    NSButton *b = trayButton;
    if (b && trayOriginal) origStatusSetImage(b, @selector(setImage:), fsaux_trayImageFor(trayOriginal));
}

static void fsaux_hookTrayImage(void) {
    Class c = objc_getClass("NSStatusBarButton");
    if (!c) return;
    SEL sel = @selector(setImage:);
    // The implementation NSStatusBarButton uses now (its own or NSButton's);
    // class_replaceMethod then only affects NSStatusBarButton.
    origStatusSetImage = (void *)class_getMethodImplementation(c, sel);
    class_replaceMethod(c, sel, (IMP)hookStatusSetImage, method_getTypeEncoding(class_getInstanceMethod(c, sel)));
}

// --- 9. leaving the sandbox ---
// The patched app runs without the App Sandbox (macOS's storage cleanup kills
// sandboxed apps on a nearly full disk). Its web data (settings, statistics)
// then lives in ~/Library/WebKit/com.vinlemon.eyeREST instead of the
// sandbox container; it is copied over once, before WebKit starts. Data that
// was already there is kept aside (WebsiteData.before-migration-<time>), the
// container itself is left as it was.
static void fsaux_migrateFromContainer(void) {
    if (getenv("APP_SANDBOX_CONTAINER_ID")) return;  // still sandboxed
    NSFileManager *fm = [NSFileManager defaultManager];
    NSString *home = NSHomeDirectory();
    NSString *mark = [home stringByAppendingPathComponent:@"Library/Application Support/com.vinlemon.eyeREST/fsaux/migrated"];
    if ([fm fileExistsAtPath:mark]) return;
    NSString *src = [home stringByAppendingPathComponent:@"Library/Containers/com.vinlemon.eyeREST/Data/Library/WebKit/WebsiteData"];
    NSString *dstDir = [home stringByAppendingPathComponent:@"Library/WebKit/com.vinlemon.eyeREST"];
    NSString *dst = [dstDir stringByAppendingPathComponent:@"WebsiteData"];
    NSError *err;
    [fm createDirectoryAtPath:[mark stringByDeletingLastPathComponent] withIntermediateDirectories:YES attributes:nil error:nil];
    if ([fm fileExistsAtPath:src]) {
        [fm createDirectoryAtPath:dstDir withIntermediateDirectories:YES attributes:nil error:nil];
        if ([fm fileExistsAtPath:dst]) {
            NSString *aside = [dst stringByAppendingFormat:@".before-migration-%ld", (long)[NSDate date].timeIntervalSince1970];
            [fm moveItemAtPath:dst toPath:aside error:nil];
        }
        BOOL ok = [fm copyItemAtPath:src toPath:dst error:&err];
        fsaux_log(nil, [NSString stringWithFormat:@"migration from sandbox container: %@ %@", ok ? @"ok" : @"failed", err ?: @""]);
        if (!ok) return;  // try again next launch
    }
    [@"done" writeToFile:mark atomically:YES encoding:NSUTF8StringEncoding error:nil];
}

__attribute__((constructor)) static void fsaux_init(void) {
    fsaux_quitIfDuplicate();
    fsaux_migrateFromContainer();
    dispatch_after(dispatch_time(DISPATCH_TIME_NOW, 3 * NSEC_PER_SEC), dispatch_get_main_queue(), ^{
        fsaux_migrateOldLoginAgent();
    });
    fsaux_observeMainWindowFocus();
    fsaux_observeScreenChanges();
    fsaux_observeScreenState();
    fsaux_observeCameras();
    fsaux_hookTrayImage();  // before the app creates its tray icon
    dispatch_async(dispatch_get_main_queue(), ^{ fsaux_hookTrayWhenReady(); fsaux_hookReopenWhenReady(); });
    origWebViewInit = swizzle([WKWebView class], @selector(initWithFrame:configuration:), hookWebViewInit);
    Class w = [NSWindow class];
    origSetPolicy = swizzle([NSApplication class], @selector(setActivationPolicy:), hookSetPolicy);
    origSetLevel = swizzle(w, @selector(setLevel:), hookSetLevel);
    origSetCB = swizzle(w, @selector(setCollectionBehavior:), hookSetCB);
    origPerformClose = swizzle(w, @selector(performClose:), hookPerformClose);
    origClose = swizzle(w, @selector(close), hookClose);
    origOrderOut = swizzle(w, @selector(orderOut:), hookOrderOut);
    origMiniaturize = swizzle(w, @selector(miniaturize:), hookMiniaturize);
    origPerformMiniaturize = swizzle(w, @selector(performMiniaturize:), hookPerformMiniaturize);
    origDeminiaturize = swizzle(w, @selector(deminiaturize:), hookDeminiaturize);
    origIsMiniaturized = swizzle(w, @selector(isMiniaturized), hookIsMiniaturized);
    origOrderWindow = swizzle(w, @selector(orderWindow:relativeTo:), hookOrderWindow);
    origOrderFrontRegardless = swizzle(w, @selector(orderFrontRegardless), hookOrderFrontRegardless);
}
