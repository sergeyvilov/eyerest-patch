# eyeREST patch: technical notes

How the patch works, for anyone who wants to understand, debug or extend it. For what it does and how to install it, see the [README](README.md).

eyeREST is a **Tauri 2** app: Rust using `tao` windows plus a WebKit UI. The patch has two parts: an Objective-C library (`libfsaux.dylib`, source `fsaux.m`), loaded into the app at startup through an added `LC_LOAD_DYLIB` command, and JavaScript (`fsaux-inject.js`) that the library injects into the app's web pages. The Rust binary is otherwise unchanged.

## Feature details

### App, window and menu

- **Menu-bar only.** No Dock icon; the app lives in the menu bar (its face icon: grey, green, red or orange, set by the app).
- **Menu-bar blink-rate palette.** `blink-palette.h` interpolates RGB colours for the rounded rate shown in the menu. The scale goes from red at 0 through orange at 6 and amber at 10 to green at 15–20, then teal at 26, blue at 33 and violet at 40 or higher. The green band follows the adult reference range in [TFOS DEWS II](https://tfosdewsreport.org/report-pathophysiology/106_36/en/) under standard indoor conditions. The other stops are visual guides without diagnostic significance. `fsaux.m` hooks `-[NSStatusBarButton setImage:]` and recolours only the active green face, preserving white details and transparency. Grey, red and orange status icons stay unchanged. With monitoring stopped or no rate available, the original icon is shown. The cached copies are replaced when the rate changes and sized after the tray-icon crate finishes resizing the original.
- **Starts hidden, monitoring on.** At launch the main window stays hidden and monitoring starts by itself, even if it was stopped before quitting. The window does show at launch while the camera permission or the app's first-run intro is still pending.
- **Run at startup** checkbox at the bottom of the Popup section, which is only as tall as its content. eyeREST then starts at login, and it appears in System Settings → General → Login Items like any other app.
- **Menu-bar icon menu** (left or right click):
  - a non-clickable line with the **current rate**: blinks per minute over the last 10 minutes (a sliding window over usable time), shown after 30 seconds of usable time and updated live while the menu is open;
  - **Open**, **Statistics** (opens the window showing the statistics), **Start** and **Stop** (greyed out when they don't apply);
  - **About eyeREST** (the app's info page; monitoring resumes after Close);
  - **Exit**.

  The menu follows the system appearance, not the menu bar's.
- **Window buttons.** The yellow button hides the window (bring it back with **Open**, or by opening eyeREST again while it runs). The red button quits.
- **Exit asks for confirmation**, from the menu and from the red button. Return quits and Esc cancels. Logging out or shutting down isn't held up.
- Reopening the window always shows the main view, even if the statistics were open before.

### Camera and monitoring

- **Automatic camera.** The camera dropdown gets a first entry, **"Auto ⟳ <camera in use>"**. While it's selected, eyeREST uses a connected external camera, or the built-in one if there isn't one. Plugging a camera in or out (also detaching a display with a camera and opening the lid) restarts monitoring with the new camera. On the first launch of the patched app, the saved camera is switched to Auto once.
- **Eye selection "Any"** next to L / R / LR: a blink counts when either eye closes. Best when the camera sees you at an angle and one eye looks much smaller.
- **Live detection quality** below the eye selection, updated every second from the last 2 s while the window is open: good, fair or poor, then the eyelid gap in camera pixels and the head angle to the camera sideways (↔) and up/down (↕), each coloured green, yellow or red by its own limits (good: gap ≥ 9 px and both angles ≤ 15°; poor: gap < 6 px or an angle > 25°), so you can move the camera until it says good. When it isn't good, a second line says what to do, worst first: move the camera lower/higher (up/down angle; the camera's position counts, not where it points), to your left/right (sideways angle) or closer (eyelid gap); a grey dash while there is no face.
  - **calibrate** (link at the end of the line): the face model's depth estimate can put a face looking straight into the lens at 15-20° up/down (seen with a USB camera). Clicking it measures both angles for 3 s while you look straight into the lens; they become 0° for that camera from then on (stored per camera label in `localStorage['fsaux-angle-cal']`; rejected if over 35° or without enough open-eye frames). Only the quality and its hints use them; looking down is measured against the usual pitch and needs no calibration. Log: `angle calibration for <camera>: yaw …, pitch … deg`.

### The smile

- **Shows over full-screen apps** (VSCode, browsers, …).
- **Always centered** on the screen you're working on, also after switching displays.
- **Stays up while no face is detected** (while monitoring), so you notice you've drifted off-camera. It floats above other apps but below eyeREST's own window while you use it.
- **A note at its bottom** (small grey text) says why it's up when there's a special reason, most important first: "Camera shows no picture" (the stream is open but the video doesn't advance; a restart is underway), "No face detected" (the no-face smile), "Adjust the camera angle" (after a full minute of poor detection quality with your face in view).
- **4-second timer** between 3s and 5s. Choosing it reloads the app's page (about 2 s), since the app reads its settings only at start; monitoring restarts by itself.
- **"Count incomplete blinks"** checkbox below the eye selection, checked by default. Checked: every blink dismisses or postpones the smile, and blinks the patch sees but the app's own detector misses are passed on to the app. Unchecked: only complete blinks count, which trains complete blinking.

### Blink counters

In the card below the camera view, instead of the app's single counter, there are three aligned counters: **Total blinks**, **Complete blinks** and **Incomplete blinks**. An **i** in the card's corner, like the app's own info buttons, opens a dialog explaining what each counts, how it's defined and why it matters.

- Total = complete + incomplete. All three come from the patch's own detection and count since monitoring started.
- Complete and incomplete blinks show their share of the total next to them.
- **Reset** (in the Total blinks row) zeroes them and the app's own counter. The statistics aren't affected.
- The start/stop button is lower, so everything fits in the fixed-size window.

### Statistics

**Show total statistics** (the button below the Popup section, the same height as start/stop and level with it) opens two GitHub-style grids covering the past year, one square per day. Hovering a square shows that day's value:

- **Monitoring time:** the share of the day's screen-on time with monitoring running, e.g. "63 % (4 h 12 min of 6 h 40 min)". Screen-on time comes from the macOS power log (`pmset -g log`), so time when eyeREST wasn't running counts too. Time with the screen asleep or locked isn't counted as monitoring.
- **Blinks per minute:** all blinks, with the share of incomplete ones, e.g. "14/min, 38% incomplete". Blink rate can fall during concentrated screen work. Only time while your face is found and you look at the screen counts. Blinks right after a smile count too; since smiles are counted separately (smiles per minute), they can be subtracted. (Until 2026-11 they were left out: the first blink after a smile and any within 3 s. On its first run the new version adds them back where smiles were counted, from late October 2026 on: one blink per smile, complete in that day's or hour's usual share, plus 3 s of measured time per smile. Earlier days have no smile count and stay as they were.) A day needs 5 minutes of such time to get a value.

A toggle at the top switches between this **Calendar** view and a **Chart** view: two line charts (monitoring time; blinks per minute as total, complete and incomplete lines, plus a dotted line for smiles per minute) over a shared time axis, zoomable in steps of 1 year, 3 months, 1 month, 1 week and 1 day (buttons or mouse wheel), movable with ◀ ▶ or by dragging. Above a week the chart shows daily points. A week shows hourly points. In **1D**, choose 60, 30 (default) or 20 minutes per point with the interval buttons or scroll wheel. The choice is saved in `fsaux-chart-minutes`. Ten-minute totals in each local hour’s `slots` array combine into clock-aligned intervals by summing counts and durations before calculating rates. Each interval needs at least 1 minute of screen time for coverage or 2 minutes of usable tracking for blink and smile rates. Hours without detailed records retain one hourly point. Hover over a point to see its time range. The chosen view is remembered. **Copy** puts the shown view on the clipboard as an image: the JS sends the content area's rectangle (`{cmd: 'copyview', x, y, w, h}`), and `fsaux.m` takes a `WKWebView` snapshot of it and writes the image to the general pasteboard.

Below each grid are the averages for the last 7 days and the 7 days before. They're weighted by time and use only days that show a value themselves. **Export CSV** saves one row per hour to a file you choose: hour, camera (the one used longest that hour; several joined by " + "), the settings in effect (pop-up timer in seconds, pop-up active/disabled, eye selection L/R/LR/ANY, "Count incomplete blinks" yes/no; likewise longest first, recorded from the version that added them on), screen and monitoring minutes, monitoring share, measured blink minutes, total / complete / incomplete blinks, blinks per minute, incomplete share, smiles and smiles per minute. Smiles are counted like blinks: while monitoring with the face found and not just after looking down (not the no-face smile), over the same kind of usable time, recorded from the version that added them on; the calendar tooltip for blinks shows the day's smiles per minute too. Screen time per hour goes back as far as the power log (about a week). Monitoring and blinks are recorded per hour from the version that added it on, so earlier hours have only screen time. **Back** returns to the main view. Recording starts when the patched app first runs; earlier days show as "no data".

## Files

| File | Purpose |
|---|---|
| `fsaux.m` | Source of the injected library (`libfsaux.dylib`): window, Dock and button changes, plus injecting the JS below |
| `fsaux-inject.js` | JavaScript injected into the app's WebViews: Auto camera, no-face smile, start/stop, blink detection, counters, statistics and the added controls (main window), and the camera-angle note (smile window). Copied to `Contents/Resources/`, so you can edit it and re-run `patch.sh` without touching the C code |
| `insert_dylib.py` | Adds an `LC_LOAD_DYLIB` load command for the library to every slice of the `eyerest` binary |
| `ents.plist` | Entitlements for the ad-hoc re-signature: only the camera. The app runs **without the App Sandbox** (see *Leaving the sandbox*) |
| `patch.sh` | Full pipeline: back up, compile, inject, edit Info.plist, re-sign |
| `com.vinlemon.eyeREST.fsaux-autostart.plist` | Login agent of earlier versions, copied to `Contents/Library/LaunchAgents/` only so that an existing registration of it can be removed. launchd refuses to start ad-hoc-signed programs as an agent ("Launch Constraint Violation", no Team ID), so "Run at startup" now registers the app itself |
| `screenshots/` | Screenshots shown in the README |
| `README.md`, `TECHNICAL.md` | User guide and these technical notes |
| `install.sh` | Copies the patched app (or `restore`: the original) into `/Applications` |
| `eyeREST.app.orig` | Untouched backup of the original app (made by `patch.sh`, not in the repository) |
| `frontend/` | Local dump of the app's web frontend (minified JS/CSS), used to find the hooks described here. Not in the repository, because it is the app's own code |

## How it works

eyeREST is a **Tauri 2** app: Rust using `tao` windows plus a WebKit UI. All of its window handling goes through standard AppKit `NSWindow`/`NSApplication` methods, so the patch is a small Objective-C library loaded into the process at startup. It replaces a few methods with `method_setImplementation`, and the Rust binary is otherwise unchanged.

### Why the smile was hidden over full-screen apps

The smile is a borderless 250×200 `TaoWindow` that the app marks as always-on-top, which in AppKit is `setLevel:` at floating level. A full-screen app runs in its own Space, and macOS only shows another app's window there if all of these are true:

- the window's `collectionBehavior` includes `CanJoinAllSpaces` + `FullScreenAuxiliary` (and not `FullScreenPrimary`),
- its window level is high enough,
- the app is an **agent/accessory app** (no Dock icon). Fixing the window alone was not enough in practice.

### What `libfsaux.dylib` hooks

| Method | Change |
|---|---|
| `-[NSWindow setLevel:]` | For Tao windows set above normal level (the smile): raise to `NSStatusWindowLevel` and set `CanJoinAllSpaces \| FullScreenAuxiliary \| Stationary \| IgnoresCycle`, clearing `FullScreenPrimary/None/MoveToActiveSpace/Managed` |
| `-[NSWindow setCollectionBehavior:]` | Keeps those flags on that window if the app resets them later |
| `-[NSApplication setActivationPolicy:]` | Always forces `NSApplicationActivationPolicyAccessory`, so the app's own "show in Dock" setting can't bring the Dock icon back |
| `-[NSWindow orderOut:]` | For the main window: quit the app (see below) |
| `-[NSWindow performClose:]`, `-[NSWindow close]` | For the main window: quit. Not used by 0.2.0; kept in case a later version switches to a real close |
| `-[NSWindow miniaturize:]`, `-[NSWindow performMiniaturize:]` | For the main window: hide it (`orderOut:` without going through the hook above) instead of minimizing it |
| `-[NSWindow isMiniaturized]` | Returns YES for the window hidden by minimize |
| `-[NSWindow deminiaturize:]` | For that hidden window: activate the app and `makeKeyAndOrderFront:` it |
| `-[WKWebView initWithFrame:configuration:]` | Adds `fsaux-inject.js` as a user script plus a `fsaux` script-message handler (see below) |
| `TaoTrayTarget` `mouseDown:` / `rightMouseDown:` (`mouseUp:` variants ignored) | Shows the patch's menu instead of the app's own click handling. Installed with `class_replaceMethod` once the class exists, because the app creates it at runtime |
| `-[NSWindow orderWindow:relativeTo:]`, `-[NSWindow orderFrontRegardless]` + `NSApplicationDidChangeScreenParametersNotification` | Every time the overlay is shown, and whenever the display setup changes, it is re-centered on `NSScreen.mainScreen` (the screen with the active app's focused window). The app itself centers it only once, at launch |
| `NSWorkspaceScreensDidSleep/Wake`, `com.apple.screenIsLocked/Unlocked` | Tell the JS when the screen is off or locked; monitoring time isn't counted then |
| `{cmd: 'screentime'}` message | Runs `/usr/bin/pmset -g log` and adds up "Display is turned on" → "off"/sleep intervals per local day, hour and ten-minute slot. Then it calls `window.__fsaux.screenTime({first, firstHour, days, hours, slots})`. macOS keeps only about a week of this log, so the JS stores each day it receives in `localStorage['fsaux-stats']`, together with monitoring time and blink counts |
| Overlay hidden → visible (in the `orderWindow:` hooks above) | Calls `window.__fsaux.smileShown()`, which counts the smile for the statistics |
| `{cmd: 'export', name, data}` message | Shows a save panel and writes the CSV to the chosen file |
| `{cmd: 'autostart', on}` message | Registers/unregisters the app itself as a login item with `SMAppService mainAppService` (macOS opens it at login like a double-click) and reports the state back via `window.__fsaux.autostartState()`. An old agent registration from earlier versions is removed on the first launch of the copy in /Applications |
| Every launch | `-orderWindow:relativeTo:` / `-orderFrontRegardless` don't show the main window until **Open**. It counts as minimized, and ghosting it for the camera still works. The JS sends `{cmd: 'menu', item: 'open'}` if `settings.global.permission` isn't `granted` or the intro (`presentation`) is pending |
| App delegate `applicationShouldHandleReopen:hasVisibleWindows:` (added or replaced once the delegate exists) | Opening the running app again runs **Open** |
| Library constructor | If eyeREST is already running, the new copy quits right away. Moves the web data out of the sandbox container once (see *Leaving the sandbox*) |
| Notifications: window became/resigned key, app became/resigned active | While eyeREST is active and its main window is key, that window's level is `NSStatusWindowLevel + 1`, just above the smile. Otherwise it goes back to normal level, so it doesn't float over other apps |

**Overlay** = the first Tao window the app itself makes always-on-top (the 250×200 smile window). **Main window** = any other Tao window (the 800×700 settings/stats window). The menu-bar icon window is an `NSStatusBarWindow`, so none of the window hooks touch it.

#### How the main window's buttons work (found by tracing)

The main window has **no native title bar**. Its red/yellow/green buttons are HTML calling Tauri's JS window API:

- **Yellow → `minimize()`** → `miniaturize:`. The hook hides the window instead.
- **Red → `hide()`** → `orderOut:`. The hook quits instead. Neither launching the app nor clicking STARTEN calls `orderOut:` on the main window, so this only fires from the red button.
- **The menu-bar icon** (the app's original handling, now replaced by the menu) asks `isMiniaturized`. If the answer is YES it calls `deminiaturize:`; otherwise it does nothing. That's why the hidden window is reported as minimized, and why `deminiaturize:` shows it. The menu's **Open** handles that hidden window directly.

Quitting: `orderOut:` runs inside tao's event handler, which holds a lock that `-[NSApplication terminate:]` also needs. Calling terminate there deadlocks, so the hook hides the window, schedules `terminate:` with `dispatch_async` on the main queue, and calls `exit(0)` after 2 s as a fallback.

### The injected JavaScript (`fsaux-inject.js`)

The frontend is a SolidJS app. These details come from the dump in `frontend/main-*.js`:

- Settings are in `localStorage["settings"]` as `{global: {deviceId, …}, config: {popupStatus, timerDuration, eyeStatus}}`.
- The camera dropdown lists `navigator.mediaDevices.enumerateDevices()` once, when it loads. If the saved `deviceId` isn't in the list, it selects the **first** entry.
- Monitoring opens the camera with `getUserMedia({video: {deviceId: {exact: id}, …}})` and keeps that stream until STOPP.
- While no face is found, the app hides the container of `<canvas id="canvas-face-detector">` (with a 2 s debounce), shows a "face not found" card, and hides the popup.
- The smile window is shown or hidden with the Rust commands `show_blink_popup` / `hide_blink_popup` (no arguments), via `window.__TAURI_INTERNALS__.invoke`.

What the script does in the main page (in the smile window it only shows the camera-angle note):

- **Auto camera:** `enumerateDevices` is wrapped to add a virtual first device `fsaux-auto`, and `getUserMedia` maps that ID to the best real camera. "Best" means the first camera whose label isn't built-in (`BUILTIN` regex: FaceTime/MacBook/iMac/…) and isn't in `IGNORE` (Desk View, virtual cameras, …), otherwise the built-in camera. On `devicechange` (debounced, since several arrive at once on wake), on a camera plug/unplug reported by `fsaux.m` (AVFoundation `AVCaptureDeviceWasConnected/Disconnected`; WebKit holds back `devicechange` while the window is hidden), or when the camera's track ends, monitoring is stopped and started again if the best camera changed, which makes the app open the new camera. Swapping the track under the running detector left it without frames. If a camera request gets no answer (for example a USB camera still held by a process that just quit, or one behind a display's hub that is still starting up), monitoring is restarted too, after 12 s, then 24, 48 and at most 60 s, so restarts don't pile up camera requests; the wait resets once a request answers. If requests still hang after the third such restart, the whole app restarts (`{cmd: 'relaunch'}`: a shell reopens it with `open -b` once the process has ended; at most every 10 minutes). After a long run with sleep in between, WebKit's web process was seen to stay suspended so that no camera request got through, and only an app restart helped. The camera can also go away without any event the page gets in time (for example, the display with the camera is detached while the lid is closed, and then the lid is opened: the built-in camera never "connects"). So the script also checks every 5 s whether monitoring's stream still has a live track. While it doesn't, it looks for a usable camera and restarts with it as soon as there is one; meanwhile the no-face smile stays off, since it wouldn't mean "no face". A stream can also be open yet deliver no pictures (seen with the built-in camera right after opening the lid); to the app that looks like "no face". So the app's `<video>` (caught through a `srcObject` setter wrapper) must advance: if its `currentTime` doesn't change for 15 s, monitoring restarts, and further restarts wait 30 and then 60 s until it advances again. Waking the screens and display changes (`NSWorkspaceScreensDidWake`, `NSApplicationDidChangeScreenParameters`) trigger a camera check too. And if monitoring is on with a face found but almost no new frames arrive for two 10-second ticks (a frozen picture, seen after several camera requests answered at once), monitoring is restarted as well. A `MutationObserver` keeps the "Auto ⟳ …" label current. If no labels are available yet (WebKit hides them until the camera has been used once), the script opens and immediately stops the camera once to unlock them.
- **One-time migration:** sets `settings.global.deviceId = "fsaux-auto"` once and records `localStorage["fsaux-auto-migrated"]`. Delete that key to run the migration again.
- **No-face smile:** every 1.5 s, if the detector canvas exists inside a `[hidden]` element (monitoring on, no face) and the pop-up setting isn't Disabled, it calls `show_blink_popup`. When the face comes back, it calls `hide_blink_popup` once; after that the app's normal blink timer is in charge again. Showing the popup doesn't take focus from the app you're working in.
- **Start/stop:** the start/stop control is the page's only `button.button--size_2xl`, and monitoring is running while `#canvas-face-detector` exists. After every launch the script clicks Start once the button is enabled, even after a manual Stop. It exposes `window.__fsaux.start()/stop()/running()/about()` for the menu, and reports `{cmd: 'state', running, lang, rate}` to native code: running state (greys out Start or Stop), the app's language and the current blink rate (last 10 minutes) for the menu.
- **Camera requests while the window is hidden:** WebKit only grants `getUserMedia` while the page's window is on screen; otherwise the request just waits, with no error. So Start from the menu with the window minimized used to leave the camera off. Turning off WebKit's private `getUserMediaRequiresFocus` preference didn't help. Instead, the JS sends `{cmd: 'ghost', on: true/false}` around every camera request made while `document.hidden`. Meanwhile `fsaux.m` puts the main window on screen with alpha 0, click-through, using `orderFrontRegardless` (no app activation), then hides it again. It clears the "hidden by minimize" marker during that time; otherwise AppKit would treat ordering it front as un-minimizing, and the `deminiaturize:` hook would activate the app. A 10 s safety net hides the window again if a request never finishes. Camera switching on plug/unplug uses the same mechanism.
- **Orphaned camera streams:** the app stops only the stream attached to its `<video>`. A camera request that answers after monitoring was stopped or restarted (two restarts in a row, a slow camera) used to leave a stream nobody stopped, so the camera light stayed on even after Stop. The `getUserMedia` wrapper remembers every stream it hands out and closes any that isn't attached to a media element 5 s later (log: `closed a camera stream the app never used`).
- **Timers run in a Web Worker.** WebKit pauses page timers while the window is hidden, but Worker timers keep running. The app's own face detector uses the same trick.

The `fsaux` message handler accepts `{cmd: 'log', msg}` (written to the log as `JS …`), `{cmd: 'state', running, lang, rate}`, `{cmd: 'ghost', on}`, `{cmd: 'screentime'}`, `{cmd: 'autostart', on}`, `{cmd: 'export', name, data}`, `{cmd: 'menu', item: 'open'|'start'|'stop'|'about'|'exit'}` (runs a menu action without clicking, handy for scripted tests), `{cmd: 'windows'}` (logs every window and its view tree with frames), and `{cmd: 'write', name, data}` (writes a file to `$TMPDIR/fsaux-dump/`). To re-dump the frontend after an update, temporarily put this in `fsaux-inject.js`:

```js
window.addEventListener('load', async () => {
  const post = (o) => window.webkit.messageHandlers.fsaux.postMessage(o);
  for (const el of document.querySelectorAll('script[src], link[rel=stylesheet], link[rel=modulepreload]')) {
    const url = el.src || el.href;
    post({cmd: 'write', name: url.split('/').pop(), data: await (await fetch(url)).text()});
  }
});
```

### Bundle changes made by `patch.sh`

1. `codesign --remove-signature` on `Contents/MacOS/eyerest`.
2. `insert_dylib.py` writes `LC_LOAD_DYLIB @executable_path/libfsaux.dylib` into the free space after the Mach-O load commands of both slices (x86_64 + arm64) and updates `ncmds`/`sizeofcmds`. It checks that there is room, and there is several KB.
3. Copies `libfsaux.dylib` (universal) to `Contents/MacOS/` and `fsaux-inject.js` to `Contents/Resources/`.
4. Sets `LSUIElement = true` in `Contents/Info.plist`, so the app starts with no Dock icon.
5. Removes `Contents/_MASReceipt`, because the receipt is tied to the original signature.
6. Re-signs everything **ad hoc** (`codesign -s -`) with `ents.plist`.

### Why this re-signing works

- The original binary has **no hardened runtime** (`flags=0x0`), so library validation doesn't apply and an ad-hoc-signed injected library loads fine.
- The original entitlements include `com.apple.application-identifier`, `com.apple.developer.team-identifier` and `keychain-access-groups`. These are restricted: an ad-hoc-signed app that claims them is killed at launch. `ents.plist` keeps only `app-sandbox`, `device.camera` and `network.client`, and adds two that ad-hoc apps may use: read-only access to the power log (temporary exception) and access to files picked in a save panel.
- The app runs **without the App Sandbox**: macOS's storage cleanup (`cache_delete`, "CacheDeleteAppContainerCaches") kills sandboxed apps when the disk is nearly full. Without the sandbox the exceptions for the power log and the CSV save panel aren't needed either.
- `/Applications/eyeREST.app` is owned by root (installed by the App Store), so the patched app is built in this folder and copied over, with `sudo` only while the installed app isn't owned by you (the first install). After that it's yours, so `install.sh` works without a password, also from scripts.

## Blink and gaze detection

The app's face model (MediaPipe Face Landmarker, about 13 frames per second) builds 478 face points (468 face + 10 iris) per frame by pushing them one by one into an array. A wrapper around `Array.prototype.push` picks up the array when its 478th point arrives.

Blink-rate time is accumulated between consecutive usable landmark frames, together with the blink count. Both ends must have valid eye geometry, monitoring running, the screen on and usable gaze; gaps above 1 second start a new interval. Intervals are split at minute boundaries for the live rate and at day/hour boundaries for statistics. The 10-second persistence/log timer no longer estimates this time from its final face state, so losing the face before a tick cannot discard the denominator while retaining its blinks. Screen-state and monitoring changes reset the timing interval. The live rate and colour scale need at least 30 seconds of usable time in the current window, so a single early blink cannot trigger a high-rate warning during startup. Run `node --test tests/blink-rate.test.cjs` for the accounting and detector regression checks.

- **Blink:** the eye aspect ratio (EAR = eyelid gap / eye width, in 3D with MediaPipe's z; points 33/160/158/133/153/144 and 362/385/387/263/373/380), relative to its usual value, which follows open-eye frames over about 2 s.
  - Which eye counts follows the eye selection: **L** or **R** only that eye (MediaPipe's left eye, points 362…, or its right eye, points 33…, the same mapping the app uses); **LR** both together (average, as in the app); **Any** whichever eye closes further.
  - A blink means the eye drops below 55 % and opens again (above 80 %) within 800 ms. Below 47 % it's **complete**, otherwise **incomplete**. Shallower eyelid movements aren't counted: they blend into slow eyelid movements while reading and looking around.
  - The usual openness only follows clearly open frames. If it jumps too high (garbage face points while the face is found again), open eyes look closed and it can't come back down; this once stopped all detection for over a day. So if the eyes count as closed for more than 10 s with the face tracked, it starts over from the current frame (log: `blink baseline reset`). Frames with a zero or invalid eye width are skipped. The `face:` log line shows the usual openness as `usual EAR L/R`.
  - The thresholds come from 2 × 20 counted blinks: found 20 and 21, with 2 false detections in 70 s of reading or holding the eyes open. A threshold derived automatically (Otsu) was tried and dropped. Depending on the recording it landed at 54 % or 61 %, which changed the rate by about a third.
- **Looking down:** head pitch in degrees from the forehead (10) and chin (152) points in 3D, compared with the usual pitch for the camera in use (the 30th percentile of the last 5 minutes). A camera above the screen sees you looking down all the time, so a fixed threshold doesn't work. 12° above the usual pitch counts as looking down; in a test, writing on paper was about +25° and the keyboard about +15°. Irises clearly lower in the eyes (0.12 eye widths) count too. Frames up to 1.5 s after looking down don't count either.
- **Passing blinks to the app:** the app shows the smile when its own rule (an eyeBlink blendshape score 0.2 above the average since its last blink) sees no blink for the timer duration. It reads those scores through `Array#filter` (LR) / `#find` (L, R) once per frame, and the patch wraps both.
  - **Count incomplete blinks** checked: the app's rule is replayed, and a blink detected here that the app didn't count within 700 ms is handed to it as scores of 1 on the next frame.
  - Unchecked, or with **Any** (for which the app's own lookup finds no eye): the app gets a neutral score of 0.01 between blinks, and only blinks detected here are handed to it (only complete ones when unchecked). A 0 would be skipped by the app, and with only 1s its average would be 1, so no blink would stand out.
- **Detection quality,** from geometry only; the only per-person step is the optional angle calibration (see *Camera and monitoring*), which shifts both angles so that looking into the lens is 0°. It uses the open eyelid gap in camera pixels (which covers distance, camera angle and resolution) and the head angle to the camera (sideways from face edges 234/454, up/down from forehead/chin), both as medians over the last minute (for the log and the smile note; the main window shows the same measures over the last 2 s).
  - **Good:** at least 9 px and under 15°. **Fair:** 6 to 9 px or 15 to 25°. **Poor:** under 6 px or over 25°.
  - The face model places points to within about 1 to 2 px, so in a small gap an incomplete blink barely shows.
  - The smile window's note reads `localStorage['fsaux-smile-note']` (`{kind: 'nopicture'|'noface'|'angle'|null, at}`), written by the main window, through the `storage` event; notes older than 2 minutes are ignored. When the face is lost, the measurement starts over and the note disappears, so being away, sitting down or getting up never triggers it.
- The log shows a `face:` line every 10 s while monitoring, with frames, pitch, iris, EAR, and detected/counted blinks.

## Leaving the sandbox

Without the App Sandbox, WebKit keeps the app's web data (settings, statistics) in `~/Library/WebKit/com.vinlemon.eyeREST/WebsiteData` instead of `~/Library/Containers/com.vinlemon.eyeREST/Data/Library/WebKit/WebsiteData`. On the first launch without the sandbox, the library constructor copies it over, before any web view exists. macOS asks once whether eyeREST may access data from other apps, since the old container counts as another app's data. Data that was already at the new place is kept aside as `WebsiteData.before-migration-<time>`. The container is left as it was, and a marker (`~/Library/Application Support/com.vinlemon.eyeREST/fsaux/migrated`) keeps the copy from running again.

## Debugging

The library writes a line every time it acts to

```
~/Library/Logs/eyeREST-patch.log
```

(capped: at 2 MB it becomes `eyeREST-patch.log.old`, replacing the previous one, and a new log starts)

for example `setLevel(top) TaoWindow … level=25 cb=0x151`, `miniaturize->hide`, `deminiaturize->show`, `orderOut->quit`, `JS auto camera -> FaceTime HD-Kamera`, `JS no face -> showing smile`, `tray menu installed`, `JS auto start`, `JS user stop`, `state running`, `menu exit->quit`, `ghost show (camera request while hidden)` / `ghost hide`, `overlay centered`, `launch: main window kept hidden`, `reopen -> open main window`, `autostart on/off: ok`, `already running (pid N), quitting`, `screen time: N bytes of log, N days from <date>`, `JS face: …`, `JS detection quality …`, `JS camera change -> restarting monitoring with …`, `camera connected/disconnected: <name>`, `JS camera request stuck (waited N s) -> restarting monitoring`, `JS picture frozen (N frames in 10 s) -> restarting monitoring`, `JS camera requests keep hanging -> restarting the app`, `relaunch`, `JS camera gone, no other camera available; waiting`, `JS camera delivers no picture (N s) -> restarting monitoring`, `JS camera ended -> restarting monitoring with …`, `JS about closed -> monitoring resumed`, `export <path>: ok`, `JS blink baseline reset (closed N s; …)`, `JS closed a camera stream the app never used (<camera>)`, `JS angle calibration for <camera>: yaw …, pitch … deg` / `JS angle calibration failed (…)`, `tray icon rate N/min`. Each line ends with the window's current level, which is useful for checking the stacking.

- **Nothing is logged at all:** the library didn't load. Check `otool -L eyeREST.app/Contents/MacOS/eyerest | grep fsaux` and `codesign -vv eyeREST.app`.
- **The app crashes at launch after an update:** run `log show --last 2m --predicate 'process == "eyerest"' | grep -iE "dyld|amfi|sandbox"`. Usual causes: a new version needs an entitlement that `ents.plist` doesn't have (compare it with `codesign -d --entitlements - eyeREST.app.orig`), or not enough header space for the load command (`insert_dylib.py` stops with an error in that case). The hardened runtime is not a problem: re-signing without `--options runtime` turns it off.
- **The close/minimize buttons don't behave as described:** if clicking them adds no `miniaturize->hide` / `orderOut->quit` line to the log, a new version calls something else. To find out what, temporarily add logging hooks for more `NSWindow` methods (`makeKeyAndOrderFront:`, `orderFront:`, `isVisible`, …) in the same style as the existing ones, rebuild, and click again.
- **Testing the menu-bar icon from a script:** an Accessibility "click" on the menu-bar item does *not* trigger the app's handler; only a real mouse event does (for example a `CGEvent` posted to `.cghidEventTap`).
- **The Auto camera picks the wrong device:** adjust the `BUILTIN` / `IGNORE` regexes at the top of `fsaux-inject.js`. The labels are the names shown in the dropdown.
- **No "Auto ⟳" entry, or the smile doesn't stay up after an update:** the frontend changed. Re-dump it (see above) and check the facts listed under *The injected JavaScript*. Missing `JS inject ready` in the log means the script wasn't injected at all.
- **The page can't call some Tauri commands:** the app's permission rules (ACL) allow only some commands from the page. For example `plugin:window|unminimize` is rejected, while `minimize`, `hide`, `show_blink_popup` and `hide_blink_popup` are allowed.
- **The menu-bar icon no longer opens the menu:** check the log for `tray menu installed`. If it's missing, the tray view class was renamed; log the view tree with `{cmd: 'windows'}` and look under `NSStatusBarButton`.
- **The camera stays off after Start while the window is hidden:** look for a `ghost show` / `ghost hide` pair around `JS auto camera -> …`. If `ghost show` appears but no camera line follows, WebKit's capture rules changed.
- **Auto-start doesn't happen:** the log should show `JS auto start` a few seconds after launch. If it doesn't, the app's start button probably changed; adjust `toggleButton()` in `fsaux-inject.js`.
- **Window class names change** (the hooks match class names starting with `Tao`): look at the log and adjust `fsaux_isTao` in `fsaux.m`.

To test a build without installing it, run `open ./eyeREST.app` (quit the installed one first).
