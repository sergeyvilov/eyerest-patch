// Injected by libfsaux.dylib into eyeREST's WebViews (main window only).
//
// 1. "Auto" camera: adds a virtual first entry to the camera dropdown. While it
//    is selected, the app uses the first external camera that is connected and
//    falls back to the built-in one; plugging/unplugging a camera restarts
//    monitoring with the new one. The entry's label shows the camera currently in use.
//    Because it is the first entry, the app also picks it by itself whenever
//    the previously selected camera is missing.
// 2. While monitoring is running and no face is detected, the blink smile is
//    shown continuously (the window stacking itself is handled in fsaux.m).
// 3. Start/stop: monitoring starts by itself every time the app opens, also
//    after a manual Stop. The menu-bar menu (fsaux.m) calls
//    window.__fsaux.start()/stop().
// 4. Usage statistics: "See statistics" below the blink counter opens two
//    GitHub-style yearly grids, one square per day: the share of screen-on
//    time with monitoring running, and blinks per minute while
//    the face is found and not looking down, without blinks right after a
//    smile. Screen-on time comes from the macOS power log (fsaux.m).
// 5. "Run at startup" checkbox under the start/stop button. The window starts
//    hidden (fsaux.m) unless the camera permission or intro is still pending.
// 6. A "4s" choice in the pop-up timer (the app offers 3/5/10/15 s).
// 7. "Count incomplete blinks" checkbox below the eye choice; blinks detected
//    here are also passed on to the app's smile timer (section 4).
// 8. "Any" eye choice; detection quality line, and a note in the smile
//    window when it stays poor (second script below, for that window).
(() => {
  if (location.pathname !== '/' && location.pathname !== '/index.html') return;

  const AUTO_ID = 'fsaux-auto';
  const AUTO_PREFIX = 'Auto ⟳ ';
  const BUILTIN = /FaceTime|MacBook|iMac|Built-?in|Integrated|Integriert/i;
  // Cameras never picked automatically (still selectable by hand).
  const IGNORE = /Desk View|Schreibtischansicht|Virtual|OBS|Zoom|Snap Camera|Camo/i;
  const SHOW_EVERY_MS = 1500;

  const post = (o) => { try { window.webkit.messageHandlers.fsaux.postMessage(o); } catch (e) {} };
  const log = (msg) => post({ cmd: 'log', msg });
  const invoke = (cmd) => window.__TAURI_INTERNALS__.invoke(cmd).catch((e) => log(cmd + ' failed: ' + e));
  // WebKit pauses page timers while the window is hidden; timers driven by a
  // Worker keep running (the app's own face detector does the same).
  function workerInterval(fn, ms) {
    const src = 'setInterval(() => postMessage(0), ' + ms + ');';
    const w = new Worker(URL.createObjectURL(new Blob([src], { type: 'text/javascript' })));
    w.onmessage = fn;
    return w;
  }
  function workerTimeout(fn, ms) {
    const w = workerInterval(() => { w.terminate(); fn(); }, ms);
  }

  const md = navigator.mediaDevices;
  const origEnumerate = md.enumerateDevices.bind(md);
  const origGetUserMedia = md.getUserMedia.bind(md);

  // ---------- 1. automatic camera ----------

  // One-time switch of the saved camera to Auto (runs before the app reads it).
  try {
    if (!localStorage.getItem('fsaux-auto-migrated')) {
      const st = JSON.parse(localStorage.getItem('settings'));
      if (st && st.global) { st.global.deviceId = AUTO_ID; localStorage.setItem('settings', JSON.stringify(st)); }
      localStorage.setItem('fsaux-auto-migrated', '1');
    }
  } catch (e) {}

  let cams = [];          // real video inputs [{deviceId,label}]
  let videoW = 720, videoH = 576;  // size of the camera image (face points are relative to it)
  let current = null;     // deviceId the auto stream is using

  async function listCams() {
    let list = (await origEnumerate()).filter((d) => d.kind === 'videoinput');
    if (list.some((d) => !d.label)) {
      // WebKit hides labels until the page has used the camera once.
      try {
        const s = await origGetUserMedia({ video: true });
        s.getTracks().forEach((t) => t.stop());
        list = (await origEnumerate()).filter((d) => d.kind === 'videoinput');
      } catch (e) { log('label unlock failed: ' + e); }
    }
    cams = list.map((d) => ({ deviceId: d.deviceId, label: d.label }));
    return cams;
  }

  function best() {
    const usable = cams.filter((c) => !IGNORE.test(c.label));
    return usable.find((c) => !BUILTIN.test(c.label)) || usable.find((c) => BUILTIN.test(c.label)) || cams[0] || null;
  }

  const autoLabel = () => AUTO_PREFIX + (best() ? best().label : '—');

  md.enumerateDevices = async () => {
    const all = await origEnumerate();
    await listCams();
    if (!cams.length) return all;
    const virt = { deviceId: AUTO_ID, groupId: '', kind: 'videoinput', label: autoLabel(), toJSON() { return this; } };
    return [virt, ...all];
  };

  function wantsAuto(c) {
    const id = c && c.video && c.video.deviceId;
    return id === AUTO_ID || (id && (id.exact === AUTO_ID || id.ideal === AUTO_ID));
  }

  function withDevice(c, deviceId) {
    return { ...c, video: { ...c.video, deviceId: { exact: deviceId } } };
  }

  const pendingRequests = new Set();  // start times of camera requests still waiting for an answer
  const handedOut = new Map();        // streams given to the app -> when (orphans are closed, see ORPHAN_MS)
  md.getUserMedia = async (c) => {
    // WebKit only grants camera requests while the page is visible; ask the
    // native side to put the hidden window on screen invisibly meanwhile.
    const ghost = document.hidden;
    if (ghost) post({ cmd: 'ghost', on: true });
    const req = { at: Date.now() };
    pendingRequests.add(req);
    try { const s = await getUserMediaInner(c); stuckMs = STUCK_MIN_MS; stuckInARow = 0; handedOut.set(s, Date.now()); return s; }
    catch (e) { log('getUserMedia failed: ' + e); throw e; }
    finally { pendingRequests.delete(req); if (ghost) post({ cmd: 'ghost', on: false }); }
  };
  // Sometimes a camera request doesn't answer for a while (e.g. a USB camera
  // still held by a process that just quit, or one behind a display's hub
  // that is still starting up); monitoring then looks on but gets no images.
  // Such a request is given up and monitoring restarted, waiting longer each
  // time (12, 24, 48, 60 s) so restarts don't pile up camera requests; the
  // wait goes back to 12 s once a request answers.
  const STUCK_MIN_MS = 12000, STUCK_MAX_MS = 60000;
  let stuckMs = STUCK_MIN_MS, stuckInARow = 0;
  workerInterval(() => {
    if (restarting) return;
    const stuck = [...pendingRequests].filter((r) => Date.now() - r.at > stuckMs);
    if (!stuck.length) return;
    for (const r of stuck) pendingRequests.delete(r);  // given up; if one answers later, nothing waits for it
    // After a long run (seen after a night with sleep), WebKit's web process
    // can stay suspended so that no camera request gets through; restarting
    // monitoring doesn't help then, restarting the app does (fsaux.m).
    if (++stuckInARow >= 3) { stuckInARow = 0; log('camera requests keep hanging -> restarting the app'); post({ cmd: 'relaunch' }); return; }
    restartMonitoring('camera request stuck (waited ' + stuckMs / 1000 + ' s)');
    stuckMs = Math.min(2 * stuckMs, STUCK_MAX_MS);
  }, 3000);
  let cameraLabel = '';  // camera of the running stream, for the statistics
  let liveStream = null;  // the stream monitoring got last
  const noteCamera = (stream) => {
    const v = stream && stream.getVideoTracks()[0];
    if (!v) return;
    liveStream = stream;
    if (v.label) cameraLabel = v.label;
  };
  // Monitoring's camera still delivers (its track hasn't ended, e.g. by
  // unplugging the camera or detaching the display it's built into).
  const cameraAlive = () => !liveStream || liveStream.getVideoTracks().some((t) => t.readyState === 'live');
  async function getUserMediaInner(c) {
    if (!wantsAuto(c)) { const s = await origGetUserMedia(c); noteCamera(s); return s; }
    await listCams();
    const b = best();
    if (!b) throw new DOMException('No camera connected', 'NotFoundError');
    current = b.deviceId;
    const stream = await origGetUserMedia(withDevice(c, current));
    const vs = stream.getVideoTracks()[0] && stream.getVideoTracks()[0].getSettings();
    if (vs && vs.width && vs.height) { videoW = vs.width; videoH = vs.height; }
    // The camera went away (unplugged, display detached) without a devicechange.
    for (const t of stream.getVideoTracks()) t.addEventListener('ended', () => scheduleCameraCheck('camera ended'));
    noteCamera(stream);
    log('auto camera -> ' + b.label);
    refreshLabels();
    return stream;
  }

  // When a better camera appears or the one in use goes away, monitoring is
  // stopped and started again, which opens the new camera. (Swapping the track
  // under the running detector leaves it without frames.) Several devicechange
  // events in a row, e.g. on wake, are handled once.
  let checkTimer = null, restarting = false;
  function scheduleCameraCheck(why) {
    if (checkTimer) checkTimer.terminate();
    checkTimer = workerInterval(() => { checkTimer.terminate(); checkTimer = null; checkCamera(why); }, 1500);
  }
  async function checkCamera(why) {
    // WebKit may also hold back the device list while the window is hidden.
    const ghost = document.hidden;
    if (ghost) post({ cmd: 'ghost', on: true });
    try { await listCams(); } finally { if (ghost) post({ cmd: 'ghost', on: false }); }
    refreshLabels();
    const b = best();
    const ended = why === 'camera ended' || !cameraAlive();
    if (restarting || !running()) return;
    if (!b) { if (ended && !noCameraLogged) { noCameraLogged = true; log('camera gone, no other camera available; waiting'); } return; }
    noCameraLogged = false;
    if (b.deviceId === current && !ended) return;
    restartMonitoring(ended ? 'camera ended' : why, b.label);
  }
  // The camera stream can also be open but deliver no pictures (e.g. the
  // built-in camera right after opening the lid). That looks like "no face"
  // to the app, so it's checked on the video itself: the app's <video>
  // (caught when the stream is attached) must advance. If it doesn't for
  // stallLimit checks (5 s each), monitoring restarts; each further restart
  // waits longer (15, 30, 60 s) until the video advances again.
  let appVideo = null, lastVideoTime = -1, stalledChecks = 0, stallLimit = 3;
  const srcObjectDesc = Object.getOwnPropertyDescriptor(HTMLMediaElement.prototype, 'srcObject');
  const mediaEls = new Set();  // elements the page has set a srcObject on (its <video> may be detached from the DOM)
  Object.defineProperty(HTMLMediaElement.prototype, 'srcObject', {
    configurable: true,
    get() { return srcObjectDesc.get.call(this); },
    set(v) { mediaEls.add(this); if (v && v.getVideoTracks && v.getVideoTracks().length) { appVideo = this; lastVideoTime = -1; stalledChecks = 0; } srcObjectDesc.set.call(this, v); },
  });
  // The app stops only the stream attached to its <video>. A camera request
  // that answers after monitoring was stopped or restarted (two restarts in a
  // row, a slow camera) leaves a stream nobody attaches or stops: the camera
  // light stays on, even after Stop. Streams handed out that still aren't
  // attached to a media element after ORPHAN_MS are closed here.
  const ORPHAN_MS = 5000;
  const attached = (s) => [...mediaEls].some((el) => srcObjectDesc.get.call(el) === s);
  workerInterval(() => {
    const now = Date.now();
    for (const [s, at] of handedOut) {
      const live = s.getTracks().filter((t) => t.readyState === 'live');
      if (!live.length) { handedOut.delete(s); continue; }
      if (now - at < ORPHAN_MS || attached(s)) continue;
      live.forEach((t) => t.stop());
      handedOut.delete(s);
      log('closed a camera stream the app never used (' + (live[0].label || 'camera') + ')');
    }
  }, 2000);
  workerInterval(() => {
    if (!running() || !appVideo || restarting || pendingRequests.size || !cameraAlive()) { stalledChecks = 0; return; }
    const tNow = appVideo.currentTime;
    if (tNow !== lastVideoTime) { lastVideoTime = tNow; stalledChecks = 0; stallLimit = 3; return; }
    if (++stalledChecks < stallLimit) return;
    stalledChecks = 0;
    restartMonitoring('camera delivers no picture (' + stallLimit * 5 + ' s)');
    stallLimit = Math.min(2 * stallLimit, 12);
  }, 5000);

  // The camera can go away without any event the page gets in time (e.g.
  // display with the camera detached while the lid is closed, then the lid
  // opened: the built-in camera never "connects"). So the stream is checked
  // directly; while it's dead, a camera is looked for every few seconds.
  let noCameraLogged = false;
  workerInterval(() => {
    if (running() && !cameraAlive() && !restarting && !pendingRequests.size) checkCamera('camera ended');
  }, 5000);
  function restartMonitoring(why, label) {
    restarting = true;
    log(why + ' -> restarting monitoring' + (label ? ' with ' + label : ''));
    stop();
    let tries = 0;
    const retry = workerInterval(() => {
      if (running() || ++tries > 20 || start()) { retry.terminate(); restarting = false; }
    }, 1000);
  }
  md.addEventListener('devicechange', () => scheduleCameraCheck('camera change'));
  // fsaux.m reports plugs/unplugs too: WebKit holds back "devicechange"
  // while the window is hidden.
  window.__fsaux_cameraChanged = () => scheduleCameraCheck('camera change');

  // The dropdown reads labels only when it mounts; keep the Auto label current.
  function refreshLabels() {
    const want = autoLabel();
    const walker = document.createTreeWalker(document.body || document.documentElement, NodeFilter.SHOW_TEXT);
    for (let n = walker.nextNode(); n; n = walker.nextNode()) {
      if (n.nodeValue.startsWith(AUTO_PREFIX) && n.nodeValue !== want) n.nodeValue = want;
    }
  }
  new MutationObserver(() => refreshLabels()).observe(document.documentElement, { childList: true, subtree: true });

  // ---------- 2. smile while no face is detected ----------

  function popupEnabled() {
    try { return JSON.parse(localStorage.getItem('settings')).config.popupStatus !== 'disabled'; } catch (e) { return true; }
  }

  // The app hides the face-detector canvas container (after a 2 s debounce)
  // and shows a "face not found" card instead.
  function noFace() {
    const canvas = document.getElementById('canvas-face-detector');
    return !!(canvas && canvas.closest('[hidden]'));
  }

  // The note at the bottom of the smile (shown by the smile window's own
  // script, which reads localStorage['fsaux-smile-note']): why the smile is
  // up, most important first.
  const SMILE_NOTE_KEY = 'fsaux-smile-note';
  let lastNote = null, lastNoteAt = 0;
  function updateSmileNote() {
    const kind = running() && cameraAlive() && appVideo && stalledChecks > 0 ? 'nopicture'
      : showing ? 'noface' : anglePoor ? 'angle' : null;
    // Rewritten every 30 s too, so a stale note (main window gone) expires.
    if (kind === lastNote && Date.now() - lastNoteAt < 30000) return;
    lastNote = kind; lastNoteAt = Date.now();
    try { localStorage.setItem(SMILE_NOTE_KEY, JSON.stringify({ kind, at: lastNoteAt })); } catch (e) {}
  }

  let showing = false;
  workerInterval(() => {
    // No smile while monitoring's camera is gone: it wouldn't mean "no face".
    const want = noFace() && popupEnabled() && cameraAlive();
    if (want) {
      if (!showing) { log('no face -> showing smile'); window.__fsaux.faceLost(); }
      showing = true;
      invoke('show_blink_popup');
    } else if (showing) {
      showing = false;
      log('face back -> hiding smile');
      invoke('hide_blink_popup');
    }
    updateSmileNote();
  }, SHOW_EVERY_MS);

  // ---------- 3. start / stop ----------

  // The start/stop button is the page's only 2xl button; monitoring is running
  // while the face-detector canvas exists.
  const toggleButton = () => document.querySelector('button.button--size_2xl');
  const running = () => !!document.getElementById('canvas-face-detector');
  // Left over from earlier versions, which remembered a manual Stop.
  try { localStorage.removeItem('fsaux-user-stopped'); } catch (e) {}
  // The window starts hidden (fsaux.m); show it while the camera permission or
  // the app's first-run intro still needs the user.
  try {
    const g = JSON.parse(localStorage.getItem('settings') || '{}').global || {};
    if (g.permission !== 'granted' || g.presentation) { log('setup pending -> open window'); post({ cmd: 'menu', item: 'open' }); }
  } catch (e) {}

  document.addEventListener('click', (e) => {
    const b = toggleButton();
    if (b && b.contains(e.target)) log(running() ? 'user stop' : 'user start');
  }, true);

  // The app's start/stop button is very tall; a lower one leaves room for the
  // patch's additions in the fixed-size window.
  const BIG_BUTTON_HEIGHT = '46px';  // start/stop and "Show total statistics"
  function lowerToggleButton() {
    const b = toggleButton();
    if (b && b.style.height !== BIG_BUTTON_HEIGHT) { b.style.height = BIG_BUTTON_HEIGHT; b.style.minHeight = BIG_BUTTON_HEIGHT; b.style.fontSize = '20px'; }
  }
  new MutationObserver(lowerToggleButton).observe(document.documentElement, { childList: true, subtree: true });

  function start() {
    const b = toggleButton();
    if (running() || !b || b.disabled) return false;
    b.click();
    return true;
  }
  function stop() {
    const b = toggleButton();
    if (!running() || !b) return false;
    b.click();
    return true;
  }
  window.__fsaux = { start, stop, running, cameraChanged: () => window.__fsaux_cameraChanged(), openStats: () => { statsRequestedAt = Date.now(); openStats(); } };
  let statsRequestedAt = 0;  // "Statistics" from the menu: keep them open when the window shows
  // "About eyeREST" in the menu: the app's info page (its footer's robot icon).
  // The app replaces its main page with the info page, which stops
  // monitoring; after its Close, monitoring starts again if it was running.
  window.__fsaux.about = () => {
    if (panel && !panel.hidden) { panel.hidden = true; hideTip(); }
    const bot = document.querySelector('svg.lucide-bot');
    if (!bot) return;
    const resume = running();
    bot.dispatchEvent(new MouseEvent('click', { bubbles: true }));
    if (!resume) return;
    // The info page is laid over the main page; it's open while its
    // heading ("// eyeREST v0.2.0") is there. Give up after 30 min.
    const infoOpen = () => [...document.querySelectorAll('h1, h2, h3, h4')].some((e) => /eyeREST v\d/.test(e.textContent));
    let tries = 0, opened = false;
    const w = workerInterval(() => {
      if (++tries > 1800) { w.terminate(); return; }
      if (!opened) { opened = infoOpen(); if (!opened && tries > 10) w.terminate(); return; }
      if (infoOpen() || running()) { if (running()) w.terminate(); return; }
      if (start()) { log('about closed -> monitoring resumed'); w.terminate(); }
    }, 1000);
  };

  // Auto-start shortly after launch, once the camera is selected.
  let autoTries = 0;
  const autoStart = workerInterval(() => {
    if (++autoTries > 60 || running()) { autoStart.terminate(); return; }
    const b = toggleButton();
    if (b && !b.disabled) {
      log('auto start');
      b.click();
      autoStart.terminate();
    }
  }, 1000);

  // Tell the native side whether monitoring is running (menu) and the app's
  // language (exit confirmation).
  let lastState = null;
  workerInterval(() => {
    const st = { cmd: 'state', running: running(), lang: lang(), rate: currentRate() };
    const key = JSON.stringify(st);
    if (key !== lastState) { lastState = key; post(st); }
  }, 500);

  // ---------- 4. usage statistics ----------

  const STATS_KEY = 'fsaux-stats';
  const TICK_MS = 10000;
  const pad = (n) => String(n).padStart(2, '0');
  const dayKey = (d) => d.getFullYear() + '-' + pad(d.getMonth() + 1) + '-' + pad(d.getDate());

  // {since: first day recorded, days: {'YYYY-MM-DD': {track, screen, blinks, blinkSec}}}
  // track: seconds monitoring ran with the screen on; screen: screen-on seconds
  // from the power log; blinks: blinks counted in blinkSec seconds
  // of usable face time (see below). Older entries also hold face/smiles.
  function loadStats() {
    try {
      const s = JSON.parse(localStorage.getItem(STATS_KEY));
      if (s && s.days) return s;
    } catch (e) {}
    return { since: dayKey(new Date()), days: {} };
  }
  const stats = loadStats();
  // Until 2026-11, blinks after a smile were left out: the first one after it
  // (and any within 3 s, whose time was left out too). Where smiles were
  // counted (smileCount), add them back once: one blink per smile, complete
  // in the entry's usual share, and 3 s of blink/smile time per smile.
  // Earlier entries have no smile count and stay as they were.
  if (!stats.smileBlinksFixed) {
    const fix = (e) => {
      const n = e && e.smileCount;
      if (!n || !e.blinkSec) return;
      const share = e.blinks ? (e.fullBlinks || 0) / e.blinks : 0;
      e.blinks = (e.blinks || 0) + n;
      e.fullBlinks = (e.fullBlinks || 0) + Math.round(n * share);
      e.blinkSec += 3 * n;
      if (e.smileSec) e.smileSec += 3 * n;
    };
    Object.values(stats.days).forEach(fix);
    Object.values(stats.hours || {}).forEach(fix);
    stats.smileBlinksFixed = 1;
    try { localStorage.setItem(STATS_KEY, JSON.stringify(stats)); } catch (e) {}
  }
  try { localStorage.removeItem('fsaux-stats-debug'); } catch (e) {}  // left over from testing
  const saveStats = () => { try { localStorage.setItem(STATS_KEY, JSON.stringify(stats)); } catch (e) {} };
  const dayEntry = (k) => stats.days[k] || (stats.days[k] = { track: 0, screen: 0 });
  const today = () => dayEntry(dayKey(new Date()));
  // The same per local hour ('YYYY-MM-DD HH', in stats.hours) for the CSV
  // export. Monitoring and blinks are recorded per hour from stats.hoursSince
  // on; screen time per hour comes from the power log (about a week back).
  const hourKey = (d) => dayKey(d) + ' ' + pad(d.getHours());
  if (!stats.hours) stats.hours = {};
  const hourEntry = (k) => stats.hours[k] || (stats.hours[k] = { track: 0, screen: 0 });
  const thisHour = () => {
    const k = hourKey(new Date());
    if (!stats.hoursSince) stats.hoursSince = k;
    return hourEntry(k);
  };

  // Store raw totals, not averages. Ten minutes divides both chart intervals.
  // Keep the slots with their hour so older records remain readable as-is.
  const SLOT_MS = 600000;
  const slotFor = (h, i) => {
    const slots = h.slots || (h.slots = []);
    return slots[i] || (slots[i] = { track: 0, screen: 0, fullBlinks: 0 });
  };
  function detailAt(date) {
    const key = hourKey(date);
    // One digit (0–5) appended to the fixed-width local hour key.
    const i = Math.floor(date.getMinutes() / 10);
    if (!stats.detailSince || key + i < stats.detailSince) stats.detailSince = key + i;
    return slotFor(hourEntry(key), i);
  }
  function recordDetailTrack(start, end) {
    while (start < end) {
      const d = new Date(start);
      const elapsed = (d.getMinutes() % 10 * 60 + d.getSeconds()) * 1000 + d.getMilliseconds();
      const next = Math.min(end, start + SLOT_MS - elapsed);
      detailAt(d).track += (next - start) / 1000;
      start = next;
    }
  }

  // Blinks and looking down, from MediaPipe's 478 face points
  // (468 face + 10 iris), which the app's face model builds every processed
  // frame (~13/s) by pushing them one by one into an array; the array is
  // picked up when the last point arrives.
  //
  // Blink: eye aspect ratio (EAR, eyelid gap / eye width) per eye, relative
  // to its usual openness (slow average over open frames). Which eye counts
  // follows the eye choice: L or R that eye, LR both together (average, as
  // in the app), Any (added by the patch) whichever closes further, best
  // when the camera sees one eye much more obliquely. A blink: below
  // BLINK_CLOSED, open again (above BLINK_OPEN) within BLINK_MAX_MS. Full if
  // it got below BLINK_FULL, else incomplete. Shallower eyelid movements are
  // not counted: they blend into slow eyelid movements (reading, gaze).
  // Calibrated with 2 x 20 counted blinks (found 20 and 21, 2 false in 70 s
  // of reading/holding the eyes open). As in the app, L is MediaPipe's left
  // eye (points 362...), R its right eye (points 33...).
  // Looking down: head pitch (forehead vs chin in 3D) in degrees, relative to
  // the usual pitch for this camera (30th percentile of the last 5 minutes,
  // so a camera above the screen doesn't count as "down" and long writing
  // sessions don't shift it), or the irises clearly low in the eyes.
  // A frame counts (time and blinks) only while you are not looking down and
  // not just after the face was found again. Blinks after a smile count like
  // any other (smiles are counted too, so they can be told apart).
  const BLINK_CLOSED = 0.55, BLINK_OPEN = 0.8, BLINK_MAX_MS = 800;
  const EYE_ANY = 'ANY';
  const BLINK_FULL = 0.47;      // closed to under this share of usual openness = full blink, else incomplete
  const BASE_RESET_MS = 10000;  // eyes "closed" this long with the face tracked: usual openness starts over
  const PITCH_DOWN = 12;        // degrees below the usual head pitch (writing: ~25, keyboard: ~15)
  const IRIS_DOWN = 0.12;       // iris drop below usual, in eye widths
  const GAZE_WINDOW = 300;      // seconds of history for the usual pitch/iris
  const DOWN_HOLD = 1500;       // ms after looking down that still don't count
  const GAP_HOLD = 1000;        // ms after a pause in frames (face just found again)
  const R_EYE = [33, 160, 158, 133, 153, 144], L_EYE = [362, 385, 387, 263, 373, 380];
  let lastFrameAt = 0, lastDownAt = 0, resumeAt = 0;
  let sessionTotal = 0, sessionFull = 0;  // shown below the app's blink counter, since monitoring started
  let baseL = 0, baseR = 0, closedSince = 0, closedMin = 1, blinkAll = 0, blinkFull = 0, passed = 0;
  function eyeChoice() {
    try { return JSON.parse(localStorage.getItem('settings')).config.eyeStatus || 'LR'; } catch (e) { return 'LR'; }
  }
  let eyes = eyeChoice();
  let gazeHistory = [], gazeCamera = null, secStart = 0, secPitch = 0, secIris = 0, secN = 0;
  let usualPitch = null, usualIris = null;
  let frozenTicks = 0;
  let frames = 0, usableFrames = 0, tickPitch = [], tickIris = [], tickEar = [];  // per tick, for the log

  const P = (lm, i) => ({ x: lm[i].x * videoW, y: lm[i].y * videoH, z: lm[i].z * videoW });
  const dist = (a, b) => Math.hypot(a.x - b.x, a.y - b.y);
  // The eyelid gap is measured in 3D (MediaPipe's z), so a camera looking
  // from below or above (lid angle) foreshortens it less than in the image.
  const dist3 = (a, b) => Math.hypot(a.x - b.x, a.y - b.y, a.z - b.z);
  function ear(lm, idx) {
    const [p1, p2, p3, p4, p5, p6] = idx.map((i) => P(lm, i));
    return (dist3(p2, p6) + dist3(p3, p5)) / (2 * dist3(p1, p4));
  }
  function pitchDeg(lm) {
    const top = P(lm, 10), chin = P(lm, 152);  // forehead, chin
    return (Math.atan2(chin.z - top.z, chin.y - top.y) * 180) / Math.PI;  // > 0: head down
  }
  function irisDrop(lm) {
    // Iris centre below the line between the eye corners, in eye widths.
    const one = (iris, a, b) => {
      const c = P(lm, iris), p = P(lm, a), q = P(lm, b);
      return (c.y - (p.y + q.y) / 2) / dist(p, q);
    };
    return (one(468, 33, 133) + one(473, 362, 263)) / 2;
  }
  const percentile = (a, p) => { const s = a.slice().sort((x, y) => x - y); return s[Math.floor(p * s.length)]; };
  const median = (a) => percentile(a, 0.5);

  function updateUsualGaze(now, pitch, iris) {
    if (gazeCamera !== current) { gazeCamera = current; gazeHistory = []; usualPitch = usualIris = null; }
    secPitch += pitch; secIris += iris; secN++;
    if (now - secStart < 1000) return;
    gazeHistory.push([secPitch / secN, secIris / secN]);
    if (gazeHistory.length > GAZE_WINDOW) gazeHistory.shift();
    secStart = now; secPitch = secIris = 0; secN = 0;
    if (gazeHistory.length >= 10) {
      usualPitch = percentile(gazeHistory.map((g) => g[0]), 0.3);
      usualIris = percentile(gazeHistory.map((g) => g[1]), 0.3);
    }
  }

  // Detection quality, from geometry only (no per-person calibration): the
  // open eyelid gap in camera pixels (distance, camera angle and resolution
  // together; the face model places points to within ~1-2 px, so an
  // incomplete blink in a small gap barely shows) and the head angle to the
  // camera. Medians over the last minute. Shared with the smile window
  // through localStorage.
  let anglePoor = false;  // a whole minute of poor quality: the smile shows "Adjust the camera angle"
  try { localStorage.removeItem('fsaux-quality'); } catch (e) {}  // used by earlier versions
  const GAP_GOOD = 9, GAP_FAIR = 6, ANGLE_GOOD = 15, ANGLE_FAIR = 25;
  let qGap = [], qAngle = [], qHistory = [], quality = null;
  function noteQuality(lm, pitch) {
    const gap = (idx) => { const [p1, p2, p3, p4, p5, p6] = idx.map((i) => P(lm, i)); return (dist(p2, p6) + dist(p3, p5)) / 2; };
    const a = P(lm, 234), b = P(lm, 454);  // face edges, for the turn to the side
    const rawYaw = (Math.atan2(b.z - a.z, b.x - a.x) * 180) / Math.PI;
    if (calibrating) calibrating.samples.push([rawYaw, pitch]);
    // Relative to this camera's calibration (looking into the lens = 0).
    const off = angleOffset();
    const yaw = rawYaw - off.yaw;
    pitch -= off.pitch;
    const g = Math.max(gap(L_EYE), gap(R_EYE));
    qGap.push(g);
    qAngle.push(Math.max(Math.abs(yaw), Math.abs(pitch)));
    liveQ.push({ at: Date.now(), gap: g, yaw, pitch });
  }
  // Live quality for the main window, to find a good camera position: the
  // same measures over the last LIVE_MS only, updated every second while the
  // window is open. (The minute-long quality above drives the smile note.)
  const LIVE_MS = 2000;
  let liveQ = [], live = null;
  // Calibration of the head angle: the face model's depth estimate can put
  // a face looking straight into the lens at 15-20 deg up/down (seen with a
  // USB camera). "Calibrate" in the main window measures the angles for
  // CAL_MS while you look into the lens; they become zero for that camera
  // (stored per camera label). Only the quality uses them; looking down is
  // measured against the usual pitch and needs no calibration.
  const CAL_KEY = 'fsaux-angle-cal', CAL_MS = 3000, CAL_MAX = 35;
  let calibrating = null, calMessage = null;  // calMessage: {key, until} shown in place of the hint
  const loadCal = () => { try { return JSON.parse(localStorage.getItem(CAL_KEY)) || {}; } catch (e) { return {}; } };
  const angleOffset = () => loadCal()[cameraLabel] || { yaw: 0, pitch: 0 };
  function startCalibration() {
    if (calibrating || !cameraLabel) return;
    calibrating = { until: Date.now() + CAL_MS, samples: [] };
    calMessage = null;
    addQualityLine();
    workerTimeout(() => {
      const smp = calibrating.samples;
      calibrating = null;
      const yaw = smp.length >= 10 ? median(smp.map((x) => x[0])) : null, pitch = smp.length >= 10 ? median(smp.map((x) => x[1])) : null;
      if (yaw === null || Math.abs(yaw) > CAL_MAX || Math.abs(pitch) > CAL_MAX) {
        calMessage = { key: 'calFailed', until: Date.now() + 6000 };
        log('angle calibration failed (' + smp.length + ' samples' + (yaw === null ? '' : ', yaw ' + yaw.toFixed(1) + ', pitch ' + pitch.toFixed(1)) + ')');
      } else {
        const cal = loadCal();
        cal[cameraLabel] = { yaw: +yaw.toFixed(1), pitch: +pitch.toFixed(1), at: new Date().toISOString() };
        try { localStorage.setItem(CAL_KEY, JSON.stringify(cal)); } catch (e) {}
        calMessage = { key: 'calDone', until: Date.now() + 4000 };
        log('angle calibration for ' + cameraLabel + ': yaw ' + yaw.toFixed(1) + ', pitch ' + pitch.toFixed(1) + ' deg');
      }
      liveQ = [];  // measured with the old offset
      addQualityLine();
    }, CAL_MS);
  }
  const levelOf = (gap, angle) => (gap < GAP_FAIR || angle > ANGLE_FAIR ? 'poor' : gap < GAP_GOOD || angle > ANGLE_GOOD ? 'fair' : 'good');
  workerInterval(() => {
    const now = Date.now();
    liveQ = liveQ.filter((q) => now - q.at <= LIVE_MS);
    if (document.hidden) return;
    if (liveQ.length >= 5) {
      // Signed medians: the sign says which way to move the camera.
      const gap = median(liveQ.map((q) => q.gap)), yawS = median(liveQ.map((q) => q.yaw)), pitchS = median(liveQ.map((q) => q.pitch));
      const yaw = Math.abs(yawS), pitch = Math.abs(pitchS);
      live = { level: levelOf(gap, Math.max(yaw, pitch)), gap: Math.round(gap), yaw: Math.round(yaw), pitch: Math.round(pitch), yawS, pitchS };
    } else live = null;
    addQualityLine();
  }, 1000);
  // Away from the camera (or just sitting down / getting up) says nothing
  // about the camera angle: start the minute over and hide the smile note.
  window.__fsaux.faceLost = () => {
    qGap = []; qAngle = []; qHistory = [];
    if (quality) log('detection quality: face lost, measuring again');
    quality = null;
    anglePoor = false;
    const line = document.getElementById('fsaux-quality');
    if (line) line.remove();
  };
  function updateQuality() {
    if (qGap.length >= 20) qHistory.push([median(qGap), median(qAngle)]);
    qGap = []; qAngle = [];
    if (qHistory.length > 6) qHistory.shift();
    if (!qHistory.length || noFace()) return;
    const gap = median(qHistory.map((q) => q[0])), angle = median(qHistory.map((q) => q[1]));
    const level = levelOf(gap, angle);
    const changed = !quality || quality.level !== level;
    quality = { level, gap: +gap.toFixed(1), angle: Math.round(angle), at: Date.now() };
    // The smile window shows its note only after a minute of poor quality.
    // poorFor: a whole minute of poor quality since the face was last found.
    const poorFor = qHistory.length >= 6 && qHistory.every((q) => q[0] < GAP_FAIR || q[1] > ANGLE_FAIR);
    anglePoor = poorFor;
    if (changed) log('detection quality ' + level + ' (eyelid gap ' + quality.gap + ' px, head angle ' + quality.angle + ' deg)');
    addQualityLine();
  }

  let lastLandmarks = null;
  function onLandmarks(lm) {
    if (lm === lastLandmarks) return;
    lastLandmarks = lm;
    const now = Date.now();
    if (now - lastFrameAt > 1000) resumeAt = now;
    lastFrameAt = now;
    const eL = ear(lm, L_EYE), eR = ear(lm, R_EYE), pitch = pitchDeg(lm), iris = irisDrop(lm);
    frames++; tickPitch.push(pitch); tickIris.push(iris); tickEar.push((eL + eR) / 2);
    updateUsualGaze(now, pitch, iris);
    const down = usualPitch === null || pitch > usualPitch + PITCH_DOWN || iris > usualIris + IRIS_DOWN;
    if (down) lastDownAt = now;
    const usable = now - lastDownAt > DOWN_HOLD && now - resumeAt > GAP_HOLD;
    if (usable) usableFrames++;

    // Measure time alongside the frames and blinks, rather than charging a
    // whole 10-second timer interval according to its final face state.
    const validEyes = eL > 0 && eR > 0 && isFinite(eL) && isFinite(eR);
    const measured = recordMeasuredFrame(now, usable && validEyes && screenOn && running());
    // Degenerate face points (seen while the face is lost and found again)
    // can give a zero eye width; such frames say nothing about the eyelids.
    if (!validEyes) return;
    if (!baseL) { baseL = eL; baseR = eR; }
    let rL = eL / baseL, rR = eR / baseR;
    let ratio = eyes === 'L' ? rL : eyes === 'R' ? rR : eyes === EYE_ANY ? Math.min(rL, rR) : (rL + rR) / 2;
    // The usual openness only follows clearly open frames, so if it ever jumps
    // too high (garbage points while the face is found again inflated it), open
    // eyes look "closed" from then on and it can never come back down: no blink
    // was detected for over a day after that. Eyes "closed" for longer than
    // BASE_RESET_MS while the face is tracked: start the usual openness over
    // from the current frame (if they really were closed, it climbs back to
    // open within about 2 s of opening them).
    if (ratio < BLINK_CLOSED && closedSince && now - closedSince > BASE_RESET_MS) {
      log('blink baseline reset (closed ' + Math.round((now - closedSince) / 1000) + ' s; usual EAR ' + baseL.toFixed(2) + '/' + baseR.toFixed(2) + ', now ' + eL.toFixed(2) + '/' + eR.toFixed(2) + ')');
      baseL = eL; baseR = eR; rL = rR = ratio = 1;
      closedSince = 0;
    }
    const closed = ratio < BLINK_CLOSED;
    const open = ratio > BLINK_OPEN;
    if (rL > 0.85 && rR > 0.85) noteQuality(lm, pitch);
    if (closed) {
      if (!closedSince) { closedSince = now; closedMin = 1; }
      closedMin = Math.min(closedMin, ratio);
      return;
    }
    if (closedSince) closedMin = Math.min(closedMin, ratio);
    if (rL > 0.85 && rR > 0.85) {
      // Usual openness follows slowly (about 2 s), from clearly open frames only.
      baseL += (eL - baseL) * 0.05; baseR += (eR - baseR) * 0.05;
    }
    if (!closedSince || !open) return;
    const ms = now - closedSince;
    closedSince = 0;
    if (ms > BLINK_MAX_MS) return;  // eyes closed for a while, not a blink
    const full = closedMin < BLINK_FULL;
    blinkAll++;
    if (full) blinkFull++;
    if (running()) { sessionTotal++; if (full) sessionFull++; updateCounters(); }
    passBlinkToApp(now, full);
    if (!measured) return;
    for (const e of [today(), thisHour(), detailAt(new Date(now))]) {
      e.blinks = (e.blinks || 0) + 1;
      if (full) e.fullBlinks = (e.fullBlinks || 0) + 1;
    }
    rateBucket().blinks++;
  }

  // The app decides when the smile appears from its own blink rule, on
  // MediaPipe's eyeBlink blendshape scores, which it reads through
  // Array#filter (LR) / #find (L, R) once per frame, right after the face
  // points. Blinks detected here are passed on to it by handing it those
  // scores as 1 (fully closed) on the next frame, which it counts as a blink,
  // so its smile timer starts over.
  // - "Count incomplete blinks" on (default): the app's rule keeps working;
  //   it is replayed here, and blinks it missed (none counted within
  //   APP_BLINK_WINDOW) are passed on.
  // - Off: only full blinks count. Between them the app gets a neutral low
  //   score (APP_NEUTRAL; a 0 would be skipped, and with only 1s its average
  //   would be 1 and no 1 would stand out), and only full blinks detected
  //   here are passed on. The same goes for the Any eye choice, for which the
  //   app's own lookup finds no eye.
  const APP_JUMP = 0.2, APP_BLINK_WINDOW = 700, APP_NEUTRAL = 0.01;
  const INCOMPLETE_KEY = 'fsaux-count-incomplete';
  const countIncomplete = () => { try { return localStorage.getItem(INCOMPLETE_KEY) !== '0'; } catch (e) { return true; } };
  let appValues = [], appBlinkAt = 0, passPending = false, fullOnly = !countIncomplete();
  function passBlinkToApp(now, full) {
    if (fullOnly ? full : eyes === EYE_ANY || now - appBlinkAt > APP_BLINK_WINDOW) passPending = true;
  }
  const isBlendshapes = (a) => a.length > 40 && a[0] && a[0].categoryName === '_neutral';
  function appScore(cats) {
    let l = 0, r = 0;
    for (const c of cats) {
      if (c.categoryName === 'eyeBlinkLeft') l = c.score;
      else if (c.categoryName === 'eyeBlinkRight') r = c.score;
    }
    return eyes === 'L' ? l : eyes === 'R' ? r : eyes === EYE_ANY ? 0 : (l + r) / 2;
  }
  function replayAppRule(u, now) {
    if (!u) return;
    appValues.push(u);
    const mean = appValues.reduce((a, b) => a + b, 0) / appValues.length;
    if (u > mean + APP_JUMP) { appValues = []; appBlinkAt = now; }
  }
  const withScore = (score) => (c) => (c && /^eyeBlink/.test(c.categoryName) ? { ...c, score } : c);
  const handTo = (result, score) => (Array.isArray(result) ? result.map(withScore(score)) : withScore(score)(result));
  for (const name of ['filter', 'find']) {
    const orig = Array.prototype[name];
    Array.prototype[name] = function () {
      const result = orig.apply(this, arguments);
      if (!isBlendshapes(this)) return result;
      const now = Date.now();
      if (passPending && (fullOnly || eyes === EYE_ANY || now - appBlinkAt > APP_BLINK_WINDOW)) {
        passPending = false;
        passed++;
        replayAppRule(1, now);
        // With Any the app's own lookup finds no eye; hand it one.
        if (result === undefined) return { index: 9, categoryName: 'eyeBlinkLeft', displayName: '', score: 1 };
        return handTo(result, 1);
      }
      passPending = false;
      if (result === undefined && eyes === EYE_ANY) return { index: 9, categoryName: 'eyeBlinkLeft', displayName: '', score: APP_NEUTRAL };
      if (fullOnly || eyes === EYE_ANY) return handTo(result, APP_NEUTRAL);
      replayAppRule(appScore(this), now);
      return result;
    };
  }
  const origPush = Array.prototype.push;
  Array.prototype.push = function (...items) {
    const n = origPush.apply(this, items);
    if (n === 478 && items.length === 1 && typeof items[0].z === 'number' && typeof items[0].x === 'number') onLandmarks(this);
    return n;
  };

  let screenOn = true;
  let lastTick = Date.now();
  workerInterval(() => {
    const now = Date.now();
    // Timers stop while the Mac sleeps; never count more than one missed tick.
    const dt = Math.min(now - lastTick, 2 * TICK_MS) / 1000;
    lastTick = now;
    const usableShare = frames ? usableFrames / frames : 0;
    if (frames) {
      const f1 = (v) => (v == null ? '-' : v.toFixed(1)), f2 = (v) => (v == null ? '-' : v.toFixed(2));
      log('face: ' + frames + ' frames, pitch ' + f1(median(tickPitch)) + ' (max ' + f1(Math.max(...tickPitch)) + ', usual ' + f1(usualPitch) +
        '), iris ' + f2(median(tickIris)) + ' (max ' + f2(Math.max(...tickIris)) + ', usual ' + f2(usualIris) + '), EAR ' + f2(median(tickEar)) +
        ' (min ' + f2(Math.min(...tickEar)) + '), usual EAR ' + f2(baseL) + '/' + f2(baseR) + ', usable ' + Math.round(100 * usableShare) + '%, blinks ' + blinkAll + ' detected (' + blinkFull + ' full, ' + passed + ' passed to app), today ' + (today().blinks || 0) + ' counted');
    }
    // Frozen picture: monitoring on and a face found, but (almost) no new
    // frames for two ticks in a row; e.g. after several camera requests
    // answered at once on a camera switch. A restart fixes it.
    // (Not while a camera request is still waiting: that has its own watchdog.)
    if (running() && !noFace() && frames <= 2 && !restarting && !pendingRequests.size) {
      if (++frozenTicks >= 2) { frozenTicks = 0; restartMonitoring('picture frozen (' + frames + ' frames in 10 s)'); }
    } else frozenTicks = 0;
    frames = usableFrames = 0; tickPitch = []; tickIris = []; tickEar = []; blinkAll = 0; blinkFull = 0; passed = 0;
    eyes = eyeChoice();
    fullOnly = !countIncomplete();
    updateQuality();
    if (!screenOn || !running()) return;
    const d = today();
    const h = thisHour();
    d.track += dt;
    h.track += dt;
    recordDetailTrack(now - dt * 1000, now);
    if (cameraLabel) { h.cams = h.cams || {}; h.cams[cameraLabel] = (h.cams[cameraLabel] || 0) + dt; }
    // Settings in effect, in seconds per value, for the CSV export.
    let cfg = {};
    try { cfg = JSON.parse(localStorage.getItem('settings')).config || {}; } catch (e) {}
    h.cfg = h.cfg || {};
    for (const [k, v] of [['timer', cfg.timerDuration], ['popup', cfg.popupStatus], ['eyes', eyes], ['incomplete', countIncomplete() ? 'yes' : 'no']]) {
      if (v == null) continue;
      const m = h.cfg[k] || (h.cfg[k] = {});
      m[v] = (m[v] || 0) + dt;
    }
    saveStats();
  }, TICK_MS);

  // Current blink rate (last RATE_WINDOW minutes), for the menu-bar menu: per-minute buckets
  // of counted blinks and usable seconds (as for the statistics).
  const RATE_WINDOW = 10;  // minutes
  const RATE_MIN_SEC = 30; // a fraction of a second cannot establish a blink rate
  const rateBuckets = new Map();
  function rateBucket(at = Date.now()) {
    const m = Math.floor(at / 60000);
    if (!rateBuckets.has(m)) {
      rateBuckets.set(m, { blinks: 0, sec: 0 });
      for (const k of rateBuckets.keys()) if (k <= m - RATE_WINDOW) rateBuckets.delete(k);
    }
    return rateBuckets.get(m);
  }
  function currentRate() {
    const m = Math.floor(Date.now() / 60000);
    let blinks = 0, sec = 0;
    for (const [k, b] of rateBuckets) if (k > m - RATE_WINDOW) { blinks += b.blinks; sec += b.sec; }
    // Let the estimate settle before showing a rate or colouring the icon.
    return sec >= RATE_MIN_SEC ? Math.round(blinks / (sec / 60)) : null;
  }

  // Only consecutive usable frames contribute time. Missing frames, screen
  // lock, Stop and invalid geometry cannot add blinks without matching time,
  // or make a later timer tick discard time already measured. Frame gaps
  // above 1 s start a new interval, as in onLandmarks' resume guard.
  let measuredAt = null, measuredUsable = false;
  function recordMeasuredFrame(now, usable) {
    const measured = usable && measuredUsable && measuredAt !== null && now > measuredAt && now - measuredAt <= 1000;
    if (measured) {
      let at = measuredAt;
      while (at < now) {
        // Split at minute boundaries, which also splits local days/hours.
        const end = Math.min(now, (Math.floor(at / 60000) + 1) * 60000);
        const sec = (end - at) / 1000;
        const date = new Date(at), d = dayEntry(dayKey(date)), h = hourEntry(hourKey(date));
        d.blinkSec = (d.blinkSec || 0) + sec;
        h.blinkSec = (h.blinkSec || 0) + sec;
        const slot = detailAt(date);
        slot.blinkSec = (slot.blinkSec || 0) + sec;
        d.smileSec = (d.smileSec || 0) + sec;
        h.smileSec = (h.smileSec || 0) + sec;
        rateBucket(at).sec += sec;
        at = end;
      }
    }
    measuredAt = now;
    measuredUsable = usable;
    return measured;
  }

  // Every time the smile appears (fsaux.m), except the no-face smile.
  // Smiles are counted like blinks: while monitoring, with the face found
  // and not just after looking down (the no-face smile isn't counted).
  // smileCount / smileSec (usable seconds since smiles are counted) gives
  // smiles per minute; older entries have neither (the field "smiles" there
  // is from an earlier version and isn't used).
  window.__fsaux.smileShown = () => {
    if (showing) return;
    const now = Date.now();
    if (!running() || noFace() || now - lastDownAt <= DOWN_HOLD) return;
    const d = today(), h = thisHour();
    d.smileCount = (d.smileCount || 0) + 1;
    h.smileCount = (h.smileCount || 0) + 1;
    const slot = detailAt(new Date(now));
    slot.smileCount = (slot.smileCount || 0) + 1;
    saveStats();
  };
  window.__fsaux.screenOn = (on) => {
    screenOn = on; lastTick = Date.now();
    measuredAt = null; measuredUsable = false;
  };
  window.__fsaux.screenTime = ({ first, firstHour, days, hours, slots }) => {
    for (const [k, sec] of Object.entries(days)) {
      // The log only reaches back about a week; keep what older runs saw.
      const d = dayEntry(k);
      if (k > first) d.screen = sec; else d.screen = Math.max(d.screen, sec);
    }
    for (const [k, sec] of Object.entries(hours || {})) {
      const h = hourEntry(k);
      if (k > firstHour) h.screen = sec; else h.screen = Math.max(h.screen, sec);
      if (slots && slots[k] && stats.detailSince) {
        slots[k].forEach((seconds, i) => {
          // Never display zero coverage for a slot before collection started.
          if (k + i < stats.detailSince || (!seconds && !(h.slots && h.slots[i]))) return;
          const slot = slotFor(h, i);
          slot.screen = k > firstHour ? seconds : Math.max(slot.screen, seconds);
        });
      }
    }
    saveStats();
    if (panel && !panel.hidden) renderStats();
    if (exportPending) writeCsv();
  };
  const requestScreenTime = () => post({ cmd: 'screentime' });
  workerTimeout(requestScreenTime, 3000);
  workerInterval(requestScreenTime, 30 * 60 * 1000);

  // Values per day (null = no data).
  function coverage(d) {
    if (!d || !d.screen || d.screen < 60) return null;
    return Math.min(100, (100 * d.track) / d.screen);
  }
  // Share of incomplete blinks, from days that record full blinks.
  function incompleteShare(blinks, full) {
    return blinks > 0 && full != null ? Math.round((100 * (blinks - full)) / blinks) : null;
  }
  const incompleteText = (p) => (p == null ? '' : ', ' + t('incomplete').replace('{p}', p));
  const MIN_BLINK_SEC = 300;  // under 5 minutes of usable face time says nothing
  function blinkRate(d) {
    if (!d || !d.blinkSec || d.blinkSec < MIN_BLINK_SEC) return null;
    return (d.blinks || 0) / (d.blinkSec / 60);
  }
  function smileRate(d, minSec = MIN_BLINK_SEC) {
    if (!d || !d.smileSec || d.smileSec < minSec) return null;
    return (d.smileCount || 0) / (d.smileSec / 60);
  }
  const smileText = (v) => (v == null ? '' : ', ' + v.toFixed(1) + ' ' + t('smilesPerMin'));

  // Texts in the app's languages (settings.global.languageCode); English
  // for anything else.
  const lang = () => {
    try { return JSON.parse(localStorage.getItem('settings')).global.languageCode || 'en'; } catch (e) { return 'en'; }
  };
  const LOCALES = { en: 'en-US', de: 'de-DE', it: 'it-IT', es: 'es-ES', ru: 'ru-RU', ja: 'ja-JP', zh: 'zh-CN' };
  const locale = () => LOCALES[lang()] || 'en-US';
  const T = {
    totalBlinks: { en: 'Total blinks', de: 'Blinzler gesamt', it: 'Battiti totali', es: 'Parpadeos totales', ru: 'Всего морганий', ja: 'まばたき合計', zh: '眨眼总数' },
    fullBlinks: { en: 'Complete blinks', de: 'Vollständige Blinzler', it: 'Battiti completi', es: 'Parpadeos completos', ru: 'Полные моргания', ja: '完全なまばたき', zh: '完整眨眼' },
    partBlinks: { en: 'Incomplete blinks', de: 'Unvollständige Blinzler', it: 'Battiti incompleti', es: 'Parpadeos incompletos', ru: 'Неполные моргания', ja: '不完全なまばたき', zh: '不完全眨眼' },
    totalInfo: {
      en: 'All blinks since monitoring started: complete + incomplete. A blink counts when the eyelid gap drops below 55 % of its usual size and opens again within 0.8 s. Why it matters: each blink renews the tear film. At a screen people blink much less often (from about 15–20 to 5–7 per minute), so the eyes dry out and tire.',
      de: 'Alle Blinzler seit dem Start der Überwachung: vollständige + unvollständige. Ein Blinzler zählt, wenn der Lidspalt unter 55 % seiner üblichen Größe fällt und sich innerhalb von 0,8 s wieder öffnet. Warum wichtig: Jeder Blinzler erneuert den Tränenfilm. Am Bildschirm blinzelt man viel seltener (von etwa 15–20 auf 5–7 pro Minute), die Augen trocknen aus und ermüden.',
      it: "Tutti i battiti dall'avvio del monitoraggio: completi + incompleti. Un battito conta quando la fessura palpebrale scende sotto il 55 % della sua ampiezza abituale e si riapre entro 0,8 s. Perché è importante: ogni battito rinnova il film lacrimale. Davanti allo schermo si sbatte le palpebre molto meno (da circa 15–20 a 5–7 al minuto), così gli occhi si seccano e si affaticano.",
      es: 'Todos los parpadeos desde que empezó la monitorización: completos + incompletos. Un parpadeo cuenta cuando la abertura del párpado baja del 55 % de su tamaño habitual y se vuelve a abrir en menos de 0,8 s. Por qué importa: cada parpadeo renueva la película lagrimal. Frente a la pantalla se parpadea mucho menos (de unos 15–20 a 5–7 por minuto), y los ojos se secan y se cansan.',
      ru: 'Все моргания с начала отслеживания: полные + неполные. Моргание засчитывается, когда глазная щель сужается до менее чем 55 % обычной и снова открывается в течение 0,8 с. Почему это важно: каждое моргание обновляет слёзную плёнку. За экраном моргают гораздо реже (примерно с 15–20 до 5–7 раз в минуту), и глаза сохнут и устают.',
      ja: 'モニタリング開始からのすべてのまばたき（完全＋不完全）。まぶたの開きが普段の55 %未満になり、0.8秒以内に再び開くとまばたきとして数えます。重要な理由：まばたきのたびに涙の膜が新しくなります。画面を見ているとまばたきが大きく減り（1分あたり約15〜20回から5〜7回）、目が乾いて疲れます。',
      zh: '自开始监测以来的所有眨眼：完整＋不完全。当眼睑开度降到平时的55 %以下并在0.8秒内重新睁开时，计为一次眨眼。为什么重要：每次眨眼都会更新泪膜。看屏幕时眨眼次数大幅减少（从每分钟约15–20次降到5–7次），眼睛会变干、疲劳。',
    },
    fullInfo: {
      en: 'Blinks in which the eyelid closes more than halfway (the gap drops below 47 % of its usual size). A complete blink spreads the tear film over the whole eye and pumps fresh oil from the eyelid glands, which keeps tears from evaporating.',
      de: 'Blinzler, bei denen sich das Lid mehr als zur Hälfte schließt (der Lidspalt fällt unter 47 % seiner üblichen Größe). Ein vollständiger Blinzler verteilt den Tränenfilm über das ganze Auge und pumpt frisches Öl aus den Liddrüsen, das die Tränen vor dem Verdunsten schützt.',
      it: "Battiti in cui la palpebra si chiude più che a metà (la fessura scende sotto il 47 % dell'ampiezza abituale). Un battito completo distribuisce il film lacrimale su tutto l'occhio e spreme olio fresco dalle ghiandole palpebrali, che impedisce alle lacrime di evaporare.",
      es: 'Parpadeos en los que el párpado se cierra más de la mitad (la abertura baja del 47 % de su tamaño habitual). Un parpadeo completo reparte la película lagrimal por todo el ojo y saca aceite fresco de las glándulas del párpado, que evita que las lágrimas se evaporen.',
      ru: 'Моргания, при которых веко закрывается больше чем наполовину (щель сужается до менее чем 47 % обычной). Полное моргание распределяет слёзную плёнку по всему глазу и выдавливает свежий липидный секрет из желёз век, который не даёт слезе испаряться.',
      ja: 'まぶたが半分以上閉じるまばたき（開きが普段の47 %未満になる）。完全なまばたきは涙の膜を目全体に広げ、まぶたの腺から新しい油分を押し出し、涙の蒸発を防ぎます。',
      zh: '眼睑闭合超过一半的眨眼（开度降到平时的47 %以下）。完整眨眼能把泪膜铺满整个眼表，并从睑板腺挤出新鲜油脂，防止泪液蒸发。',
    },
    partInfo: {
      en: 'Blinks in which the eyelid moves down but closes less than halfway (the gap stays between 47 % and 55 % of its usual size). They leave part of the eye uncovered and spread the tears poorly; many incomplete blinks are a common cause of dry eyes at screens. Fewer is better. Unchecking "Count incomplete blinks" makes only complete blinks dismiss the smile, which trains complete blinking. Seen at an angle, blinks look shallower, so with a poor camera angle this share is too high.',
      de: 'Blinzler, bei denen das Lid zwar herabsinkt, sich aber weniger als zur Hälfte schließt (der Lidspalt bleibt zwischen 47 % und 55 % seiner üblichen Größe). Sie lassen einen Teil des Auges unbedeckt und verteilen die Tränen schlecht; viele unvollständige Blinzler sind eine häufige Ursache trockener Augen am Bildschirm. Weniger ist besser. Ohne Häkchen bei „Unvollständige Blinzler zählen“ beenden nur vollständige Blinzler den Smiley, das trainiert vollständiges Blinzeln. Von schräg gesehen wirken Blinzler flacher; bei schlechtem Kamerawinkel ist dieser Anteil daher zu hoch.',
      it: "Battiti in cui la palpebra scende ma si chiude meno che a metà (la fessura resta tra il 47 % e il 55 % dell'ampiezza abituale). Lasciano scoperta una parte dell'occhio e distribuiscono male le lacrime; molti battiti incompleti sono una causa frequente di occhi secchi davanti allo schermo. Meno è meglio. Togliendo la spunta da «Conta i battiti di ciglia incompleti» solo i battiti completi chiudono lo smile, il che allena a battere le palpebre completamente. Visti di lato i battiti sembrano meno profondi: con un angolo della fotocamera sfavorevole questa quota risulta troppo alta.",
      es: 'Parpadeos en los que el párpado baja pero se cierra menos de la mitad (la abertura se queda entre el 47 % y el 55 % de su tamaño habitual). Dejan parte del ojo descubierta y reparten mal las lágrimas; muchos parpadeos incompletos son una causa frecuente de ojo seco frente a la pantalla. Menos es mejor. Al desmarcar «Contar parpadeos incompletos», solo los parpadeos completos quitan la carita, lo que entrena a parpadear por completo. Vistos de lado, los parpadeos parecen menos profundos, así que con un mal ángulo de cámara esta proporción sale demasiado alta.',
      ru: 'Моргания, при которых веко опускается, но закрывается меньше чем наполовину (щель остаётся между 47 % и 55 % обычной). Они оставляют часть глаза открытой и плохо распределяют слезу; частые неполные моргания — распространённая причина сухости глаз за экраном. Чем меньше, тем лучше. Если снять галочку «Учитывать неполные моргания», смайлик будут убирать только полные моргания — это тренирует полное моргание. Под углом моргания выглядят менее глубокими, поэтому при плохом угле камеры эта доля завышена.',
      ja: 'まぶたは下がるものの半分未満しか閉じないまばたき（開きが普段の47〜55 %にとどまる）。目の一部が覆われず、涙がうまく広がりません。不完全なまばたきが多いことは、画面作業でのドライアイのよくある原因です。少ないほど良好です。「不完全なまばたきも数える」をオフにすると、完全なまばたきだけがスマイルを消すため、完全なまばたきの練習になります。斜めから見るとまばたきは浅く見えるため、カメラの角度が悪いとこの割合は高めに出ます。',
      zh: '眼睑下垂但闭合不足一半的眨眼（开度停留在平时的47 %到55 %之间）。它们会让部分眼表暴露在外，泪液铺展不佳；不完全眨眼过多是看屏幕时眼干的常见原因。越少越好。取消勾选“计入不完全眨眼”后，只有完整眨眼才能关闭笑脸，可以训练完整眨眼。从侧面看眨眼会显得较浅，因此摄像头角度不佳时这一比例会偏高。',
    },
    seeStats: { en: 'Show total statistics', de: 'Gesamtstatistik anzeigen', it: 'Mostra statistiche totali', es: 'Ver estadísticas totales', ru: 'Показать общую статистику', ja: '全体の統計を表示', zh: '显示总统计' },
    smiles: { en: 'Smiles', de: 'Smileys', it: 'Smile', es: 'Caritas', ru: 'Смайлики', ja: 'スマイル', zh: '笑脸' },
    smilesPerMin: { en: 'smiles/min', de: 'Smileys/min', it: 'smile/min', es: 'caritas/min', ru: 'смайл./мин', ja: 'スマイル/分', zh: '笑脸/分钟' },
    viewGrid: { en: 'Calendar', de: 'Kalender', it: 'Calendario', es: 'Calendario', ru: 'Календарь', ja: 'カレンダー', zh: '日历' },
    viewChart: { en: 'Chart', de: 'Diagramm', it: 'Grafico', es: 'Gráfico', ru: 'График', ja: 'グラフ', zh: '图表' },
    copy: { en: 'Copy', de: 'Kopieren', it: 'Copia', es: 'Copiar', ru: 'Копировать', ja: 'コピー', zh: '复制' },
    copied: { en: 'Copied', de: 'Kopiert', it: 'Copiato', es: 'Copiado', ru: 'Скопировано', ja: 'コピーしました', zh: '已复制' },
    zoom0: { en: '1Y', de: '1J', it: '1A', es: '1A', ru: '1Г', ja: '1年', zh: '1年' },
    zoom1: { en: '3M', de: '3M', it: '3M', es: '3M', ru: '3М', ja: '3か月', zh: '3月' },
    zoom2: { en: '1M', de: '1M', it: '1M', es: '1M', ru: '1М', ja: '1か月', zh: '1月' },
    zoom3: { en: '1W', de: '1W', it: '1S', es: '1S', ru: '1Н', ja: '1週', zh: '1周' },
    zoom4: { en: '1D', de: '1T', it: '1G', es: '1D', ru: '1Д', ja: '1日', zh: '1天' },
    exportCsv: { en: 'Export CSV', de: 'Als CSV exportieren', it: 'Esporta CSV', es: 'Exportar CSV', ru: 'Экспорт в CSV', ja: 'CSVで書き出す', zh: '导出 CSV' },
    close: { en: 'Close', de: 'Schließen', it: 'Chiudi', es: 'Cerrar', ru: 'Закрыть', ja: '閉じる', zh: '关闭' },
    back: { en: 'Back', de: 'Zurück', it: 'Indietro', es: 'Atrás', ru: 'Назад', ja: '戻る', zh: '返回' },
    autostart: { en: 'Run at startup', de: 'Beim Systemstart ausführen', it: "Avvia all'accensione", es: 'Abrir al iniciar sesión', ru: 'Запускать при входе в систему', ja: 'ログイン時に起動', zh: '登录时启动' },
    approval: {
      en: 'allow eyeREST in System Settings → General → Login Items',
      de: 'eyeREST unter Systemeinstellungen → Allgemein → Anmeldeobjekte erlauben',
      it: 'consenti eyeREST in Impostazioni di Sistema → Generali → Elementi login',
      es: 'permite eyeREST en Ajustes del Sistema → General → Ítems de inicio',
      ru: 'разрешите eyeREST в Системных настройках → Основные → Объекты входа',
      ja: 'システム設定 → 一般 → ログイン項目 で eyeREST を許可してください',
      zh: '请在 系统设置 → 通用 → 登录项 中允许 eyeREST',
    },
    covTitle: { en: 'Monitoring time', de: 'Überwachungszeit', it: 'Tempo di monitoraggio', es: 'Tiempo de monitorización', ru: 'Время отслеживания', ja: 'モニタリング時間', zh: '监测时间' },
    covSub: {
      en: 'share of screen time with eyeREST monitoring',
      de: 'Anteil der Bildschirmzeit mit eyeREST-Überwachung',
      it: 'quota del tempo davanti allo schermo con il monitoraggio di eyeREST',
      es: 'parte del tiempo de pantalla con eyeREST monitorizando',
      ru: 'доля экранного времени, когда eyeREST вёл отслеживание',
      ja: '画面使用時間のうち eyeREST がモニタリングしていた割合',
      zh: '屏幕使用时间中 eyeREST 监测的比例',
    },
    blinkTitle: { en: 'Blinks per minute', de: 'Blinzler pro Minute', it: 'Battiti di ciglia al minuto', es: 'Parpadeos por minuto', ru: 'Морганий в минуту', ja: '1分あたりのまばたき', zh: '每分钟眨眼次数' },
    blinkSub: {
      en: "blinks while your face is found and you look at the screen; more is better. Incomplete: the eyelid closed less than 53 %",
      de: 'Blinzler, solange Ihr Gesicht erkannt wird und Sie auf den Bildschirm schauen; mehr ist besser. Unvollständig: Lid weniger als 53 % geschlossen',
      it: 'battiti di ciglia mentre il viso è rilevato e guardi lo schermo; più è meglio. Incompleti: palpebra chiusa meno del 53 %',
      es: 'parpadeos mientras se detecta tu cara y miras la pantalla; más es mejor. Incompletos: párpado cerrado menos del 53 %',
      ru: 'моргания, пока лицо в кадре и вы смотрите на экран; чем больше, тем лучше. Неполные: веко закрылось меньше чем на 53 %',
      ja: '顔が検出され画面を見ているときのまばたき。多いほど良好です。不完全: まぶたの閉じ方が53%未満',
      zh: '检测到面部且注视屏幕时的眨眼；越多越好。不完全：眼睑闭合不足53%',
    },
    noData: { en: 'no data', de: 'keine Daten', it: 'nessun dato', es: 'sin datos', ru: 'нет данных', ja: 'データなし', zh: '无数据' },
    of: { en: 'of', de: 'von', it: 'su', es: 'de', ru: 'из', ja: '/', zh: '/' },
    perMin: { en: '/min', de: '/min', it: '/min', es: '/min', ru: '/мин', ja: '/分', zh: '/分钟' },
    last7: { en: 'Last 7 days', de: 'Letzte 7 Tage', it: 'Ultimi 7 giorni', es: 'Últimos 7 días', ru: 'Последние 7 дней', ja: '直近7日間', zh: '最近7天' },
    prev7: { en: 'previous 7 days', de: 'vorherige 7 Tage', it: '7 giorni precedenti', es: '7 días anteriores', ru: 'предыдущие 7 дней', ja: 'その前の7日間', zh: '之前7天' },
    less: { en: 'Less', de: 'Weniger', it: 'Meno', es: 'Menos', ru: 'Меньше', ja: '少', zh: '少' },
    more: { en: 'More', de: 'Mehr', it: 'Più', es: 'Más', ru: 'Больше', ja: '多', zh: '多' },
    eyeAny: { en: 'Any', de: 'Beliebig', it: 'Uno', es: 'Uno', ru: 'Любой', ja: '片方', zh: '任一' },
    eyeAnyTip: {
      en: 'A blink counts when either eye closes. Best when the camera sees you at an angle.',
      de: 'Ein Blinzler zählt, wenn eines der Augen schließt. Am besten, wenn die Kamera Sie schräg sieht.',
      it: "Un battito conta quando si chiude uno qualsiasi dei due occhi. Ideale se la fotocamera ti vede di lato.",
      es: 'Un parpadeo cuenta cuando se cierra cualquiera de los dos ojos. Ideal si la cámara te ve de lado.',
      ru: 'Моргание засчитывается, когда закрывается любой глаз. Лучше всего, если камера видит вас под углом.',
      ja: 'どちらかの目が閉じればまばたきとして数えます。カメラが斜めから見ている場合に最適です。',
      zh: '任一只眼睛闭合即计为眨眼。适合摄像头从侧面看到您的情况。',
    },
    quality: { en: 'Detection', de: 'Erkennung', it: 'Rilevamento', es: 'Detección', ru: 'Распознавание', ja: '検出', zh: '检测' },
    good: { en: 'good', de: 'gut', it: 'buono', es: 'buena', ru: 'хорошее', ja: '良好', zh: '良好' },
    fair: { en: 'fair', de: 'mittel', it: 'medio', es: 'regular', ru: 'среднее', ja: '普通', zh: '一般' },
    poor: { en: 'poor', de: 'schlecht', it: 'scarso', es: 'mala', ru: 'плохое', ja: '不良', zh: '较差' },
    camLower: { en: 'move the camera lower', de: 'Kamera tiefer setzen', it: 'abbassa la fotocamera', es: 'baja la cámara', ru: 'опустите камеру', ja: 'カメラを低くする', zh: '把摄像头放低' },
    camHigher: { en: 'move the camera higher', de: 'Kamera höher setzen', it: 'alza la fotocamera', es: 'sube la cámara', ru: 'поднимите камеру', ja: 'カメラを高くする', zh: '把摄像头放高' },
    camToLeft: { en: 'move the camera to your left', de: 'Kamera nach links rücken (von Ihnen aus)', it: 'sposta la fotocamera alla tua sinistra', es: 'mueve la cámara hacia tu izquierda', ru: 'сдвиньте камеру влево (от вас)', ja: 'カメラを自分から見て左へ動かす', zh: '把摄像头往你的左边移' },
    camToRight: { en: 'move the camera to your right', de: 'Kamera nach rechts rücken (von Ihnen aus)', it: 'sposta la fotocamera alla tua destra', es: 'mueve la cámara hacia tu derecha', ru: 'сдвиньте камеру вправо (от вас)', ja: 'カメラを自分から見て右へ動かす', zh: '把摄像头往你的右边移' },
    calibrate: { en: 'calibrate', de: 'kalibrieren', it: 'calibra', es: 'calibrar', ru: 'калибровать', ja: '補正', zh: '校准' },
    calibrateTip: { en: 'Calibrate: look straight into the camera lens for 3 seconds; that head angle then counts as 0° for this camera.', de: 'Kalibrieren: 3 Sekunden direkt in das Kameraobjektiv schauen; dieser Kopfwinkel zählt dann für diese Kamera als 0°.', it: "Calibra: guarda dritto nell'obiettivo per 3 secondi; quell'angolo della testa vale poi 0° per questa fotocamera.", es: 'Calibrar: mira directamente al objetivo de la cámara durante 3 segundos; ese ángulo de la cabeza contará como 0° para esta cámara.', ru: 'Калибровка: 3 секунды смотрите прямо в объектив; этот угол головы станет 0° для этой камеры.', ja: '補正：3秒間カメラのレンズを正面から見てください。その頭の角度がこのカメラの0°になります。', zh: '校准：直视摄像头镜头3秒；该头部角度将作为此摄像头的0°。' },
    calLook: { en: 'Look straight into the camera lens…', de: 'Direkt in das Kameraobjektiv schauen …', it: "Guarda dritto nell'obiettivo…", es: 'Mira directamente al objetivo…', ru: 'Смотрите прямо в объектив…', ja: 'カメラのレンズを正面から見てください…', zh: '请直视摄像头镜头…' },
    calDone: { en: 'Calibrated for this camera', de: 'Für diese Kamera kalibriert', it: 'Calibrato per questa fotocamera', es: 'Calibrado para esta cámara', ru: 'Откалибровано для этой камеры', ja: 'このカメラを補正しました', zh: '已为此摄像头校准' },
    calFailed: { en: 'Calibration failed: keep your face in view, eyes open, looking into the lens', de: 'Kalibrierung fehlgeschlagen: Gesicht im Bild, Augen offen, ins Objektiv schauen', it: "Calibrazione non riuscita: volto inquadrato, occhi aperti, sguardo nell'obiettivo", es: 'Calibración fallida: cara a la vista, ojos abiertos, mirando al objetivo', ru: 'Калибровка не удалась: лицо в кадре, глаза открыты, взгляд в объектив', ja: '補正に失敗しました：顔を画面に入れ、目を開けてレンズを見てください', zh: '校准失败：请保持脸部在画面中、睁眼并看向镜头' },
    camCloser: { en: 'move the camera closer', de: 'Kamera näher heranrücken', it: 'avvicina la fotocamera', es: 'acerca la cámara', ru: 'придвиньте камеру ближе', ja: 'カメラを近づける', zh: '把摄像头移近' },
    countIncomplete: { en: 'Count incomplete blinks', de: 'Unvollständige Blinzler zählen', it: 'Conta i battiti di ciglia incompleti', es: 'Contar parpadeos incompletos', ru: 'Учитывать неполные моргания', ja: '不完全なまばたきも数える', zh: '计入不完全眨眼' },
    countIncompleteOff: {
      en: 'only full blinks dismiss the smile',
      de: 'nur vollständige Blinzler beenden den Smiley',
      it: 'solo i battiti completi chiudono lo smile',
      es: 'solo los parpadeos completos quitan la carita',
      ru: 'смайлик убирают только полные моргания',
      ja: '完全なまばたきだけがスマイルを消します',
      zh: '只有完整眨眼才能关闭笑脸',
    },
    incomplete: { en: '{p}% incomplete', de: '{p} % unvollständig', it: '{p}% incompleti', es: '{p}% incompletos', ru: '{p}% неполных', ja: '不完全 {p}%', zh: '不完全 {p}%' },
    h: { en: 'h', de: 'h', it: 'h', es: 'h', ru: 'ч', ja: '時間', zh: '小时' },
    min: { en: 'min', de: 'min', it: 'min', es: 'min', ru: 'мин', ja: '分', zh: '分钟' },
  };
  const t = (k) => T[k][lang()] || T[k].en;
  const fmtDur = (sec) => {
    const m = Math.round(sec / 60);
    return m < 60 ? m + ' ' + t('min') : Math.floor(m / 60) + ' ' + t('h') + ' ' + pad(m % 60) + ' ' + t('min');
  };
  const fmtDate = (d) => d.toLocaleDateString(locale(), { weekday: 'short', day: 'numeric', month: 'short', year: 'numeric' });

  // GitHub's light-theme greens, and a blue ramp for blinks (more = better).
  const GREENS = ['#ebedf0', '#9be9a8', '#40c463', '#30a14e', '#216e39'];
  const BLUES = ['#ebedf0', '#c6dbef', '#6baed6', '#2171b5', '#08306b'];
  const WEEKS = 53;
  const CELL = 10, GAP = 3;

  // Level 1..4 for a value: fixed quarters for percentages, quartiles of the
  // non-empty days for blink rates (as GitHub does for contributions).
  function levels(values, fixedMax) {
    if (fixedMax) return (v) => (v <= 0 ? 0 : Math.min(4, Math.ceil((4 * v) / fixedMax)));
    const sorted = values.filter((v) => v > 0).sort((a, b) => a - b);
    const q = (p) => sorted[Math.min(sorted.length - 1, Math.floor(p * sorted.length))];
    const cuts = sorted.length ? [q(0.25), q(0.5), q(0.75)] : [];
    return (v) => (v <= 0 ? 0 : 1 + cuts.filter((c) => v > c).length);
  }

  function grid(valueOf, colors, fixedMax, describe) {
    const end = new Date(); end.setHours(12, 0, 0, 0);
    const start = new Date(end);
    // Columns are weeks starting on Monday; the last one holds today.
    start.setDate(end.getDate() - ((end.getDay() + 6) % 7) - 7 * (WEEKS - 1));
    // Monitoring time and blinks are only known from the first recorded day.
    const days = [];
    for (const d = new Date(start); d <= end; d.setDate(d.getDate() + 1)) {
      const k = dayKey(d);
      days.push({ date: new Date(d), v: k >= stats.since ? valueOf(stats.days[k]) : null, d: stats.days[k] });
    }
    const lvl = levels(days.map((x) => x.v || 0), fixedMax);
    const W = 30 + WEEKS * (CELL + GAP), H = 16 + 7 * (CELL + GAP);
    const ns = 'http://www.w3.org/2000/svg';
    const svg = document.createElementNS(ns, 'svg');
    svg.setAttribute('width', W); svg.setAttribute('height', H);
    svg.style.display = 'block';
    const text = (x, y, s) => {
      const e = document.createElementNS(ns, 'text');
      e.setAttribute('x', x); e.setAttribute('y', y); e.setAttribute('font-size', '9'); e.setAttribute('fill', '#57606a');
      e.textContent = s; svg.appendChild(e);
    };
    // Row labels Mon/Wed/Fri: the first column starts on a Monday.
    [0, 2, 4].forEach((r) => {
      const d = new Date(start); d.setDate(start.getDate() + r);
      text(0, 16 + r * (CELL + GAP) + 8, d.toLocaleDateString(locale(), { weekday: 'short' }));
    });
    let lastMonth = -1;
    days.forEach((x, i) => {
      const col = Math.floor(i / 7), row = i % 7;
      if (row === 0 && x.date.getMonth() !== lastMonth && col < WEEKS - 2) {
        lastMonth = x.date.getMonth();
        text(30 + col * (CELL + GAP), 9, x.date.toLocaleDateString(locale(), { month: 'short' }));
      }
      const r = document.createElementNS(ns, 'rect');
      r.setAttribute('x', 30 + col * (CELL + GAP)); r.setAttribute('y', 16 + row * (CELL + GAP));
      r.setAttribute('width', CELL); r.setAttribute('height', CELL); r.setAttribute('rx', 2);
      r.setAttribute('fill', x.v == null ? '#f6f8fa' : colors[lvl(x.v)]);
      r.setAttribute('stroke', 'rgba(27,31,36,0.06)');
      r.addEventListener('mouseenter', () => showTip(r, fmtDate(x.date) + ': ' + (x.v == null ? t('noData') : describe(x.v, x.d))));
      r.addEventListener('mouseleave', hideTip);
      svg.appendChild(r);
    });
    const legend = document.createElement('div');
    legend.style.cssText = 'display:flex;align-items:center;gap:3px;justify-content:flex-end;font-size:10px;color:#57606a;margin-top:4px';
    legend.append(t('less'));
    colors.forEach((c) => { const b = document.createElement('span'); b.style.cssText = 'width:10px;height:10px;border-radius:2px;background:' + c; legend.append(b); });
    legend.append(t('more'));
    const wrap = document.createElement('div');
    wrap.append(svg, legend);
    return wrap;
  }

  // Average over a span of days, weighted by time: a 7-day trend line.
  function span(fromDaysAgo, toDaysAgo) {
    let track = 0, screen = 0, blinkSec = 0, blinks = 0, splitBlinks = 0, full = 0;
    for (let i = fromDaysAgo; i > toDaysAgo; i--) {
      const d = new Date(); d.setDate(d.getDate() - i + 1);
      const k = dayKey(d), x = stats.days[k];
      if (!x || k < stats.since) continue;  // before recording started
      // Only days that show a value themselves (e.g. not under 5 minutes).
      if (coverage(x) != null) { track += x.track; screen += x.screen; }
      if (blinkRate(x) != null) { blinkSec += x.blinkSec; blinks += x.blinks || 0; }
      if (blinkRate(x) != null && x.fullBlinks != null) { splitBlinks += x.blinks || 0; full += x.fullBlinks; }
    }
    return { cov: screen >= 60 ? Math.min(100, (100 * track) / screen) : null, rate: blinkSec >= MIN_BLINK_SEC ? blinks / (blinkSec / 60) : null,
      incomplete: incompleteShare(splitBlinks, splitBlinks ? full : null) };
  }

  let panel = null, tip = null;
  function showTip(target, s) {
    if (!tip) {
      tip = document.createElement('div');
      tip.style.cssText = 'position:fixed;z-index:1001;pointer-events:none;background:#24292f;color:#fff;font-size:11px;padding:5px 8px;border-radius:6px;white-space:nowrap';
      document.body.appendChild(tip);
    }
    tip.textContent = s;
    tip.hidden = false;
    const r = target.getBoundingClientRect();
    const w = tip.offsetWidth;
    tip.style.left = Math.max(4, Math.min(innerWidth - w - 4, r.left + r.width / 2 - w / 2)) + 'px';
    const above = r.top - tip.offsetHeight - 6;
    tip.style.top = (above >= 4 ? above : r.bottom + 6) + 'px';
  }
  function hideTip() { if (tip) tip.hidden = true; }

  function section(title, sub, body, summary) {
    const s = document.createElement('div');
    s.style.cssText = 'margin-bottom:16px';
    const h = document.createElement('div');
    h.style.cssText = 'font-weight:600;font-size:15px;text-transform:uppercase';
    h.textContent = title;
    const p = document.createElement('div');
    p.style.cssText = 'font-size:12px;color:#57606a;margin:2px 0 10px';
    p.textContent = sub;
    const f = document.createElement('div');
    f.style.cssText = 'font-size:12px;margin-top:6px';
    f.textContent = summary;
    s.append(h, p, body, f);
    return s;
  }

  function renderStats() {
    const body = panel.querySelector('.fsaux-stats-body');
    hideTip();
    body.textContent = '';
    updateToolbar();
    if (statsView === 'chart') { renderChart(body); return; }
    const now7 = span(7, 0), prev7 = span(14, 7);
    const pct = (v) => (v == null ? '—' : Math.round(v) + ' %');
    const rate = (v) => (v == null ? '—' : Math.round(v) + t('perMin'));
    const rateSplit = (s) => rate(s.rate) + (s.rate != null && s.incomplete != null ? ' (' + t('incomplete').replace('{p}', s.incomplete) + ')' : '');
    body.append(
      section(t('covTitle'), t('covSub'),
        grid(coverage, GREENS, 100, (v, d) => Math.round(v) + ' % (' + fmtDur(d.track) + ' ' + t('of') + ' ' + fmtDur(d.screen) + ')'),
        t('last7') + ': ' + pct(now7.cov) + '  ·  ' + t('prev7') + ': ' + pct(prev7.cov)),
      section(t('blinkTitle'), t('blinkSub'),
        grid(blinkRate, BLUES, 0, (v, d) => Math.round(v) + t('perMin') + incompleteText(incompleteShare(d.blinks || 0, d.fullBlinks)) + smileText(smileRate(d))),
        t('last7') + ': ' + rateSplit(now7) + '  ·  ' + t('prev7') + ': ' + rateSplit(prev7)),
    );
  }

  // One row per hour with screen time or monitoring. Before per-hour
  // recording started (stats.hoursSince) only screen time is known per hour;
  // the other columns stay empty there. Minutes rounded to 0.1.
  // Reads the power log first, so the current hour's screen time is fresh.
  let exportPending = false;
  function exportCsv() {
    exportPending = true;
    requestScreenTime();
    workerTimeout(() => { if (exportPending) writeCsv(); }, 5000);  // in case the log can't be read
  }
  function writeCsv() {
    exportPending = false;
    const r1 = (v) => (v == null ? '' : String(Math.round(v * 10) / 10));
    // Camera: the one used longest in that hour; several joined by " + ".
    const csvText = (s) => (/[",\n]/.test(s) ? '"' + s.replace(/"/g, '""') + '"' : s);
    const longestFirst = (m) => csvText(Object.entries(m || {}).sort((a, b) => b[1] - a[1]).map((e) => e[0]).join(' + '));
    const cameraOf = (h) => longestFirst(h.cams);
    const cfgOf = (h, k) => longestFirst(h.cfg && h.cfg[k]);
    const rows = [['hour', 'camera', 'popup_timer_s', 'popup', 'eyes', 'count_incomplete', 'screen_min', 'monitoring_min', 'monitoring_pct', 'blink_measured_min', 'blinks', 'complete_blinks', 'incomplete_blinks', 'blinks_per_min', 'incomplete_pct', 'smiles', 'smiles_per_min'].join(',')];
    for (const k of Object.keys(stats.hours).sort()) {
      const h = stats.hours[k];
      if (!h.screen && !h.track) continue;
      const known = stats.hoursSince && k >= stats.hoursSince;
      const blinks = h.blinks || 0, full = known ? h.fullBlinks || 0 : null, sec = h.blinkSec || 0;
      rows.push([
        k + ':00', cameraOf(h), cfgOf(h, 'timer'), cfgOf(h, 'popup'), cfgOf(h, 'eyes'), cfgOf(h, 'incomplete'), r1(h.screen / 60),
        known ? r1(h.track / 60) : '', known && h.screen ? r1(Math.min(100, (100 * h.track) / h.screen)) : '',
        known ? r1(sec / 60) : '', known ? blinks : '', known ? full : '', known ? blinks - full : '',
        known && sec ? r1(blinks / (sec / 60)) : '', known ? r1(incompleteShare(blinks, full)) : '',
        known && h.smileSec != null ? h.smileCount || 0 : '', known && h.smileSec ? r1(Math.round(100 * (h.smileCount || 0) / (h.smileSec / 60)) / 100) : '',
      ].join(','));
    }
    post({ cmd: 'export', name: 'eyerest-statistics-' + dayKey(new Date()) + '.csv', data: rows.join('\n') + '\n' });
    log('export: ' + (rows.length - 1) + ' hours');
  }

  // ---------- statistics: calendar (GitHub grid) or line chart ----------
  // The chart zooms from a year down to 20-minute points in a day.
  // Drag or ◀ ▶ moves in time, the mouse
  // wheel zooms. "Copy" puts the shown view on the clipboard as an image
  // (fsaux.m takes a snapshot of the page).
  const VIEW_KEY = 'fsaux-stats-view';
  let statsView = (() => { try { return localStorage.getItem(VIEW_KEY) === 'chart' ? 'chart' : 'grid'; } catch (e) { return 'grid'; } })();
  const ZOOMS = [365, 91, 30, 7, 1];  // days shown
  const DAY_STEPS = [60, 30, 20];
  const STEP_KEY = 'fsaux-chart-minutes';
  let dayMinutes = 30;
  try {
    const saved = Number(localStorage.getItem(STEP_KEY));
    if (DAY_STEPS.includes(saved)) dayMinutes = saved;
  } catch (e) {}
  function setDayMinutes(value) {
    dayMinutes = value;
    try { localStorage.setItem(STEP_KEY, String(value)); } catch (e) {}
    renderStats();
  }
  let zoom = 2;                      // index into ZOOMS (1 month)
  let chartEnd = null;               // end of the shown range (ms); null = now
  const HOUR = 3600000, DAY = 24 * HOUR;

  function setView(v) {
    statsView = v;
    try { localStorage.setItem(VIEW_KEY, v); } catch (e) {}
    renderStats();
  }
  function segButton(label, active, onClick) {
    const b = document.createElement('button');
    b.type = 'button';
    b.className = 'button button--size_sm ' + (active ? 'button--variant_solid' : 'button--variant_outline');
    b.style.cssText = 'min-width:0;padding-inline:10px;height:30px;font-size:13px';
    b.textContent = label;
    b.addEventListener('click', onClick);
    return b;
  }
  function updateToolbar() {
    const bar = panel.querySelector('.fsaux-stats-toolbar');
    bar.textContent = '';
    const left = document.createElement('div'), right = document.createElement('div');
    left.style.cssText = right.style.cssText = 'display:flex;gap:4px;align-items:center';
    if (statsView === 'chart') {
      left.append(segButton('◀', false, () => panChart(-0.5)));
      ZOOMS.forEach((days, i) => left.append(segButton(t('zoom' + i), i === zoom, () => { zoom = i; renderStats(); })));
      left.append(segButton('▶', false, () => panChart(0.5)));
      if (ZOOMS[zoom] === 1) {
        const unit = t('min');
        for (const m of DAY_STEPS) {
          const b = segButton(m + ' ' + unit, dayMinutes === m, () => setDayMinutes(m));
          b.style.paddingInline = '6px';
          if (m === DAY_STEPS[0]) b.style.marginLeft = '6px';
          left.append(b);
        }
      } else {
        const range = document.createElement('span');
        range.className = 'fsaux-chart-range';
        range.style.cssText = 'margin-left:8px;font-size:12px;color:#57606a;white-space:nowrap;overflow:hidden;text-overflow:ellipsis;max-width:190px';
        left.append(range);
      }
    }
    right.append(segButton(t('viewGrid'), statsView === 'grid', () => setView('grid')), segButton(t('viewChart'), statsView === 'chart', () => setView('chart')));
    const copy = segButton(t('copy'), false, copyView);
    copy.classList.add('fsaux-copy');
    copy.style.marginLeft = '10px';
    right.append(copy);
    left.style.minWidth = '0';
    right.style.flexShrink = '0';
    bar.append(left, right);
  }
  function copyView() {
    hideTip();
    const r = panel.querySelector('.fsaux-stats-body').getBoundingClientRect();
    post({ cmd: 'copyview', x: r.left, y: r.top, w: r.width, h: r.height });
  }
  window.__fsaux.copied = (ok) => {
    const b = panel && panel.querySelector('.fsaux-copy');
    if (!b) return;
    b.textContent = ok ? '✓ ' + t('copied') : '✕';
    workerTimeout(() => { if (b.isConnected) b.textContent = t('copy'); }, 1500);
  };
  function panChart(fraction) {
    const days = ZOOMS[zoom];
    const end = (chartEnd || Date.now()) + fraction * days * DAY;
    chartEnd = end >= Date.now() ? null : end;
    renderStats();
  }

  function combineSlots(h, first, count) {
    const d = { track: 0, screen: 0, blinkSec: 0, blinks: 0, fullBlinks: 0, smileCount: 0 };
    for (let i = first; i < first + count; i++) {
      const slot = h.slots[i];
      if (slot) for (const key of Object.keys(d)) d[key] += slot[key] || 0;
    }
    d.smileSec = d.blinkSec;
    return d;
  }
  // Older hours have no detail. Keep a single hourly point for those.
  function chartPoints(start, end, minutes, which) {
    const pts = [];
    if (minutes) {
      const first = new Date(start);
      first.setMinutes(0, 0, 0);
      for (let at = first.getTime(); at < end; at += HOUR) {
        const k = hourKey(new Date(at)), h = stats.hours[k];
        const known = h && stats.hoursSince && k >= stats.hoursSince;
        const step = h && h.slots ? minutes : 60;
        for (let m = 0; m < 60; m += step) {
          const from = at + m * 60000, to = from + step * 60000;
          if (to <= start || from >= end) continue;
          const d = known && step < 60 ? combineSlots(h, m / 10, step / 10) : h;
          let v = null;
          if (known && which === 'cov') v = coverage(d);
          else if (known && which === 'smile') v = smileRate(d, 120);
          else if (known && d.blinkSec >= 120) {
            const n = blinkKind(d, which);
            if (n != null) v = n / (d.blinkSec / 60);
          }
          pts.push({ t: (Math.max(start, from) + Math.min(end, to)) / 2, from, to, v, d });
        }
      }
    } else {
      for (let s = new Date(start); s < end; s.setDate(s.getDate() + 1)) {
        s.setHours(0, 0, 0, 0);
        const k = dayKey(s), d = stats.days[k];
        const v = !d || k < stats.since ? null : which === 'cov' ? coverage(d) : which === 'smile' ? smileRate(d)
          : blinkRate(d) == null ? null : blinkKind(d, which) == null ? null : blinkKind(d, which) / (d.blinkSec / 60);
        pts.push({ t: s.getTime() + DAY / 2, v, d, hour: false });
      }
    }
    return pts;
  }
  // Blinks of one kind in an entry: all, complete or incomplete (null if the
  // entry predates the complete/incomplete split).
  function blinkKind(e, which) {
    const all = e.blinks || 0;
    if (which === 'blink') return all;
    if (e.fullBlinks == null) return null;
    return which === 'full' ? e.fullBlinks : all - e.fullBlinks;
  }
  function niceMax(v) {
    // Divisible by 4, so the 4 gridlines get whole numbers.
    for (const m of [8, 12, 16, 20, 24, 32, 40, 60, 80, 100, 120, 160, 200]) if (v <= m) return m;
    return Math.ceil(v / 100) * 100;
  }
  function xTicks(start, end, days) {
    const ticks = [], fmt = (d, o) => d.toLocaleDateString(locale(), o);
    if (days <= 1) {
      const first = new Date(start);
      first.setMinutes(0, 0, 0);
      for (let d = first; d <= end; d = new Date(d.getTime() + HOUR)) {
        if (d >= start && d.getHours() % 3 === 0) ticks.push([d.getTime(), d.toLocaleTimeString(locale(), { hour: '2-digit', minute: '2-digit' })]);
      }
    } else {
      const step = days <= 7 ? 1 : days <= 31 ? 5 : days <= 92 ? 14 : 0;
      for (let d = new Date(start); d <= end; d.setDate(d.getDate() + 1)) {
        const day = new Date(d); day.setHours(0, 0, 0, 0);
        if (day < start) continue;
        if (step === 0 ? day.getDate() === 1 : step === 14 ? day.getDay() === 1 && (Math.floor(day.getTime() / DAY / 7) % 2 === 0) : step === 5 ? (day.getDate() - 1) % 5 === 0 && day.getDate() < 30 : true)
          ticks.push([day.getTime(), step === 0 ? fmt(day, { month: 'short' }) : fmt(day, days <= 7 ? { weekday: 'short', day: 'numeric' } : { day: 'numeric', month: 'short' })]);
      }
    }
    return ticks;
  }
  // series: [{pts, color, dash, describe}]
  function lineChart(series, start, end, yMax, ticksX) {
    const ns = 'http://www.w3.org/2000/svg';
    const W = Math.max(400, panel.querySelector('.fsaux-stats-body').clientWidth), H = 175, L = 40, R = 10, T = 8, B = 22;
    const x = (ms) => L + ((ms - start) / (end - start)) * (W - L - R), y = (v) => T + (1 - v / yMax) * (H - T - B);
    const svg = document.createElementNS(ns, 'svg');
    svg.setAttribute('width', W); svg.setAttribute('height', H);
    svg.style.cssText = 'display:block;cursor:grab;user-select:none';
    const el = (name, attrs) => { const e = document.createElementNS(ns, name); for (const k in attrs) e.setAttribute(k, attrs[k]); svg.appendChild(e); return e; };
    for (let i = 0; i <= 4; i++) {
      const v = (yMax * i) / 4;
      el('line', { x1: L, x2: W - R, y1: y(v), y2: y(v), stroke: '#eaeef2' });
      el('text', { x: L - 6, y: y(v) + 3, 'text-anchor': 'end', 'font-size': 10, fill: '#57606a' }).textContent = Math.round(v);
    }
    for (const [ms, label] of ticksX) {
      el('line', { x1: x(ms), x2: x(ms), y1: T, y2: H - B, stroke: '#f3f4f6' });
      el('text', { x: Math.min(W - 30, x(ms)), y: H - 6, 'text-anchor': 'middle', 'font-size': 10, fill: '#57606a' }).textContent = label;
    }
    for (const { pts, color, dash, describe } of series) {
      // Line with gaps where there's no data.
      let dpath = '', open = false;
      for (const p of pts) {
        if (p.v == null) { open = false; continue; }
        dpath += (open ? 'L' : 'M') + x(p.t).toFixed(1) + ' ' + y(Math.min(p.v, yMax)).toFixed(1);
        open = true;
      }
      if (dpath) el('path', { d: dpath, fill: 'none', stroke: color, 'stroke-width': 2, 'stroke-linejoin': 'round', 'stroke-dasharray': dash || 'none' });
      const r = pts.length > 120 ? 1.6 : 3;
      for (const p of pts) {
        if (p.v == null) continue;
        const c = el('circle', { cx: x(p.t), cy: y(Math.min(p.v, yMax)), r, fill: color });
        const when = p.from != null ? new Date(p.from).toLocaleString(locale(), { weekday: 'short', day: 'numeric', month: 'short', hour: '2-digit', minute: '2-digit' }) + ' – ' + new Date(p.to).toLocaleTimeString(locale(), { hour: '2-digit', minute: '2-digit' }) : fmtDate(new Date(p.t));
        c.addEventListener('mouseenter', () => { c.setAttribute('r', r + 2); showTip(c, when + ': ' + describe(p)); });
        c.addEventListener('mouseleave', () => { c.setAttribute('r', r); hideTip(); });
      }
    }
    // Drag to move in time, wheel to zoom.
    svg.addEventListener('mousedown', (e) => {
      const x0 = e.clientX, end0 = chartEnd || Date.now(), msPerPx = (end - start) / (W - L - R);
      svg.style.cursor = 'grabbing';
      const move = (ev) => { const e2 = end0 - (ev.clientX - x0) * msPerPx; chartEnd = e2 >= Date.now() ? null : e2; };
      const up = () => { document.removeEventListener('mousemove', move); document.removeEventListener('mouseup', up); renderStats(); };
      document.addEventListener('mousemove', move);
      document.addEventListener('mouseup', up);
    });
    svg.addEventListener('wheel', (e) => {
      e.preventDefault();
      if (wheelLock) return;
      wheelLock = true;
      workerTimeout(() => { wheelLock = false; }, 250);
      const direction = e.deltaY < 0 ? 1 : -1;
      if (ZOOMS[zoom] === 1) {
        const step = DAY_STEPS[DAY_STEPS.indexOf(dayMinutes) + direction];
        if (step) return setDayMinutes(step);
      }
      const next = Math.max(0, Math.min(ZOOMS.length - 1, zoom + direction));
      if (next !== zoom) { zoom = next; renderStats(); }
    }, { passive: false });
    return svg;
  }
  let wheelLock = false;
  function renderChart(body) {
    const days = ZOOMS[zoom], minutes = days === 1 ? dayMinutes : days === 7 ? 60 : 0;
    const end = new Date(chartEnd || Date.now());
    const start = new Date(end.getTime() - days * DAY);
    const ticks = xTicks(start, end, days);
    const cov = chartPoints(start.getTime(), end.getTime(), minutes, 'cov');
    const bl = chartPoints(start.getTime(), end.getTime(), minutes, 'blink');
    const full = chartPoints(start.getTime(), end.getTime(), minutes, 'full');
    const part = chartPoints(start.getTime(), end.getTime(), minutes, 'part');
    const smiles = chartPoints(start.getTime(), end.getTime(), minutes, 'smile');
    const maxRate = Math.max(0, ...bl.filter((p) => p.v != null).map((p) => p.v));
    const dateFormat = days === 1 ? { day: 'numeric', month: 'short', hour: '2-digit', minute: '2-digit' } : { day: 'numeric', month: 'short', year: 'numeric' };
    const range = days === 1 ? document.createElement('span') : panel.querySelector('.fsaux-chart-range');
    if (days === 1) range.style.cssText = 'margin-left:auto;font-size:12px;color:#57606a';
    range.textContent = start.toLocaleString(locale(), dateFormat) + ' – ' + end.toLocaleString(locale(), dateFormat);
    const head = (title, legend) => {
      const h = document.createElement('div');
      h.style.cssText = 'display:flex;align-items:baseline;gap:14px;margin:6px 0 4px';
      const tt = document.createElement('span');
      tt.style.cssText = 'font-weight:600;font-size:15px;text-transform:uppercase';
      tt.textContent = title;
      h.appendChild(tt);
      for (const [color, dash, label] of legend || []) {
        const l = document.createElement('span');
        l.style.cssText = 'display:inline-flex;align-items:center;gap:5px;font-size:12px;color:#57606a';
        l.innerHTML = '<svg width="18" height="6"><line x1="0" y1="3" x2="18" y2="3" stroke="' + color + '" stroke-width="2"' + (dash ? ' stroke-dasharray="' + dash + '"' : '') + '/></svg>';
        l.append(label);
        h.appendChild(l);
      }
      return h;
    };
    const perMin = (p) => Math.round(p.v) + t('perMin');
    const BLUE = '#08306b', LIGHT = '#4f9bd9', ORANGE = '#f0782b', PURPLE = '#8250df', DASH = '5 4', DOTS = '1 4';
    const coverageHead = head(t('covTitle'));
    if (days === 1) coverageHead.append(range);
    body.append(
      coverageHead,
      lineChart([{ pts: cov, color: '#30a14e', describe: (p) => Math.round(p.v) + ' %' + (p.d ? ' (' + fmtDur(p.d.track) + ' ' + t('of') + ' ' + fmtDur(p.d.screen) + ')' : '') }],
        start.getTime(), end.getTime(), 100, ticks),
      head(t('blinkTitle'), [[BLUE, '', t('totalBlinks')], [LIGHT, '', t('fullBlinks')], [ORANGE, DASH, t('partBlinks')], [PURPLE, DOTS, t('smiles')]]),
      lineChart([
        { pts: smiles, color: PURPLE, dash: DOTS, describe: (p) => t('smiles') + ': ' + p.v.toFixed(1) + t('perMin') },
        { pts: part, color: ORANGE, dash: DASH, describe: (p) => t('partBlinks') + ': ' + perMin(p) },
        { pts: full, color: LIGHT, describe: (p) => t('fullBlinks') + ': ' + perMin(p) },
        { pts: bl, color: BLUE, describe: (p) => t('totalBlinks') + ': ' + perMin(p) + incompleteText(incompleteShare(p.d.blinks || 0, p.d.fullBlinks)) },
      ], start.getTime(), end.getTime(), niceMax(maxRate * 1.1), ticks),
    );
  }

  function openStats() {
    if (!panel) {
      panel = document.createElement('div');
      // Covers the content between the title bar and the footer.
      panel.style.cssText = 'position:fixed;left:16px;right:16px;top:57px;bottom:44px;z-index:1000;overflow:auto;' +
        'padding:16px 18px;border:1px dashed #000;background:' + (getComputedStyle(document.body).backgroundColor || '#fff');
      // A "Back" button in the app's own button style, lower right.
      const back = document.createElement('button');
      back.id = 'fsaux-stats-back';
      back.className = 'button button--variant_solid button--size_md';
      back.style.cssText = 'position:absolute;right:18px;bottom:16px';
      back.addEventListener('click', () => { panel.hidden = true; hideTip(); });
      const exp = document.createElement('button');
      exp.id = 'fsaux-stats-export';
      exp.className = 'button button--variant_solid button--size_md';
      exp.style.cssText = 'position:absolute;bottom:16px';
      exp.addEventListener('click', exportCsv);
      const bar = document.createElement('div');
      bar.className = 'fsaux-stats-toolbar';
      bar.style.cssText = 'display:flex;justify-content:space-between;align-items:center;margin-bottom:8px;min-height:30px';
      const body = document.createElement('div');
      body.className = 'fsaux-stats-body';
      body.style.cssText = 'padding-bottom:4px';
      panel.append(bar, body, exp, back);
      document.body.appendChild(panel);
    }
    panel.hidden = false;
    panel.querySelector('#fsaux-stats-back').textContent = t('back');
    const exp = panel.querySelector('#fsaux-stats-export'), back = panel.querySelector('#fsaux-stats-back');
    exp.textContent = t('exportCsv');
    exp.style.right = (18 + back.offsetWidth + 10) + 'px';
    renderStats();
    requestScreenTime();
  }

  // Reopening the window shows the main view, not the statistics.
  document.addEventListener('visibilitychange', () => {
    if (Date.now() - statsRequestedAt < 3000) return;
    if (!document.hidden && panel && !panel.hidden) { panel.hidden = true; hideTip(); }
  });

  // Three counters instead of the app's "Blinks: N": total, complete and
  // incomplete blinks as detected here, since monitoring started (the app's
  // own count also includes its own rule's detections, so it wouldn't add
  // up). The app's row (counter + Reset) is hidden; this block's Reset clicks
  // the app's Reset and zeroes these counters. An "i" in the card's corner
  // opens an explanation, like the app's own "i" buttons.
  function updateCounters() {
    const box = document.getElementById('fsaux-counters');
    if (!box) return;
    const vals = [sessionTotal, sessionFull, sessionTotal - sessionFull];
    box.querySelectorAll('code').forEach((c, i) => { const v = String(vals[i]); if (c.textContent !== v) c.textContent = v; });
    // Share of the total next to complete and incomplete blinks.
    box.querySelectorAll('.fsaux-share').forEach((s) => {
      const v = sessionTotal ? Math.round((100 * vals[+s.dataset.i]) / sessionTotal) + ' %' : '';
      if (s.textContent !== v) s.textContent = v;
    });
  }
  let wasRunning = false;
  workerInterval(() => {
    const r = running();
    if (r !== wasRunning) { measuredAt = null; measuredUsable = false; }
    if (r && !wasRunning) { sessionTotal = 0; sessionFull = 0; updateCounters(); }
    wasRunning = r;
  }, 500);
  function addCounters() {
    const counter = document.querySelector('.alert__description code:not(.fsaux-count)');
    const row = counter && counter.parentElement;
    if (!row || !row.parentElement) return;
    const appReset = row.querySelector('button');
    if (row.style.display !== 'none') row.style.display = 'none';
    let box = document.getElementById('fsaux-counters');
    if (!box) {
      box = document.createElement('div');
      box.id = 'fsaux-counters';
      box.style.cssText = 'display:grid;grid-template-columns:auto auto auto;justify-content:start;align-items:center;column-gap:6px;row-gap:2px';
      // Space is tight in the fixed-size window: less gap above the block.
      if (row.parentElement.style.gap !== '6px') row.parentElement.style.gap = '6px';
      for (const k of ['total', 'full', 'part']) {
        const label = document.createElement('span');
        label.className = 'text textStyle_sm';
        label.dataset.k = k;
        const value = document.createElement('code');
        value.className = counter.className + ' fsaux-count';
        value.style.cssText = 'justify-self:end;min-width:3.2em;text-align:right;padding-block:0;height:22px;line-height:20px;font-size:14px';
        const share = document.createElement('span');
        share.className = 'fsaux-share';
        share.dataset.i = k === 'full' ? 1 : k === 'part' ? 2 : '';
        share.style.cssText = 'color:#57606a;font-size:13px;min-width:3em;text-align:right';
        if (k === 'total') share.className = '';
        box.append(label, value, share);
        // Reset goes in the Total row's free third column.
        if (k === 'total' && appReset) {
          const reset = document.createElement('button');
          reset.id = 'fsaux-counters-reset';
          reset.className = appReset.className;
          reset.style.cssText = 'justify-self:end;padding-inline:0;height:auto';
          reset.addEventListener('click', () => { appReset.click(); sessionTotal = 0; sessionFull = 0; updateCounters(); });
          share.replaceWith(reset);
        }
      }
      row.before(box);
      updateCounters();
      addCountersInfo(box);
    }
    const names = { total: 'totalBlinks', full: 'fullBlinks', part: 'partBlinks' };
    box.querySelectorAll('span.text').forEach((l) => { const s = t(names[l.dataset.k]) + ':'; if (l.textContent !== s) l.textContent = s; });
    const reset = document.getElementById('fsaux-counters-reset');
    if (reset && appReset && reset.textContent !== appReset.textContent) reset.textContent = appReset.textContent;
  }
  new MutationObserver(addCounters).observe(document.documentElement, { childList: true, subtree: true, characterData: true });

  // The "i" (a copy of the app's info button) at the top right of the
  // counter card, and the explanation dialog, built from the app's own dialog
  // classes so it looks and behaves like the app's info dialogs.
  function addCountersInfo(box) {
    const content = box.closest('.alert__content');
    const card = content && content.parentElement;
    const icon = document.querySelector('button[data-part="trigger"] svg.lucide-badge-info');
    const appInfo = icon && icon.closest('button');
    if (!card || !appInfo || document.getElementById('fsaux-counters-info')) return;
    const btn = document.createElement('button');
    btn.id = 'fsaux-counters-info';
    btn.type = 'button';
    btn.className = appInfo.className;
    btn.innerHTML = appInfo.innerHTML;
    btn.style.cssText = 'position:absolute;top:8px;right:8px';
    if (getComputedStyle(card).position === 'static') card.style.position = 'relative';
    content.style.paddingRight = '28px';  // keep the card's text clear of the "i"
    btn.addEventListener('click', openCountersInfo);
    card.appendChild(btn);
  }
  let infoDialog = null;
  function openCountersInfo() {
    if (!infoDialog) {
      const x = document.querySelector('button[data-part="close-trigger"][aria-label] svg');
      infoDialog = document.createElement('div');
      infoDialog.innerHTML =
        '<div data-scope="dialog" data-part="backdrop" data-state="open" class="bdr_8 dialog__backdrop"></div>' +
        '<div data-scope="dialog" data-part="positioner" data-state="open" class="dialog__positioner">' +
        '<div data-scope="dialog" data-part="content" role="dialog" aria-modal="true" data-state="open" class="dialog__content" style="pointer-events:auto;position:relative">' +
        // Only the text scrolls (it's longer than the app's), Close stays visible.
        '<div class="d_flex flex-d_column gap_8 max-w_500 p_6"><div class="d_flex flex-d_column gap_10px fsaux-info-text" style="max-height:440px;overflow:auto;padding-right:6px"></div>' +
        '<div class="d_flex flex-d_row gap_3 w_full"><button type="button" class="button button--variant_solid button--size_md w_full fsaux-info-close"></button></div></div>' +
        '<button type="button" aria-label="Close" class="button button--variant_ghost button--size_sm px_0 pos_absolute top_2 right_2 fsaux-info-close">' + (x ? x.outerHTML : '✕') + '</button>' +
        '</div></div>';
      for (const el of infoDialog.querySelectorAll('.fsaux-info-close, [data-part="backdrop"]')) el.addEventListener('click', closeCountersInfo);
      document.addEventListener('keydown', (e) => { if (e.key === 'Escape' && infoDialog && infoDialog.isConnected) closeCountersInfo(); });
    }
    const text = infoDialog.querySelector('.fsaux-info-text');
    text.textContent = '';
    for (const [icon, k, info] of [['🔢', 'totalBlinks', 'totalInfo'], ['👁️', 'fullBlinks', 'fullInfo'], ['😑', 'partBlinks', 'partInfo']]) {
      const h = document.createElement('h4');
      h.className = 'text text--variant_heading textStyle_xl';
      h.textContent = icon + ' ' + t(k);
      const p = document.createElement('p');
      p.textContent = t(info);
      text.append(h, p);
    }
    infoDialog.querySelector('button.w_full').textContent = t('close');
    document.body.appendChild(infoDialog);
    text.scrollTop = 0;
  }
  function closeCountersInfo() { if (infoDialog) infoDialog.remove(); }

  // The right column: the Popup section only as tall as its content, a
  // fixed-height strip below it with "Show total statistics" centered (it
  // lines up with the start/stop button on the left), and the Camera section
  // taking the rest.
  function addStatsButton() {
    const old = document.getElementById('fsaux-stats-btn');
    if (old) { if (old.textContent !== t('seeStats')) old.textContent = t('seeStats'); return; }
    const selects = document.querySelectorAll('[data-scope="select"][data-part="root"]');
    const popup = selects.length && selects[selects.length - 1].closest('[class*="bd_1px_dashed"]');
    const col = popup && popup.parentElement;
    if (!col) return;
    for (const c of col.children) {
      if (c === popup || !/bd_1px_dashed/.test(c.className)) continue;
      c.style.height = 'auto';
      c.style.flex = '1 1 0';
      c.style.minHeight = '0';
    }
    popup.style.height = 'auto';
    popup.style.flex = 'none';
    const wrap = document.createElement('div');
    wrap.style.cssText = 'flex:none;height:56px;display:flex;align-items:center;justify-content:center';
    const b = document.createElement('button');
    b.id = 'fsaux-stats-btn';
    b.className = 'button button--variant_solid button--size_md';
    b.style.height = b.style.minHeight = BIG_BUTTON_HEIGHT;
    b.style.paddingInline = '24px';
    b.style.fontSize = '16px';
    b.textContent = t('seeStats');
    b.addEventListener('click', () => openStats());
    wrap.appendChild(b);
    col.appendChild(wrap);
  }
  new MutationObserver(addStatsButton).observe(document.documentElement, { childList: true, subtree: true });

  // ---------- 5. run at startup ----------

  let autostart = null;  // 'on' | 'off' | 'approval' | 'unsupported', from fsaux.m
  window.__fsaux.autostartState = (st) => { autostart = st; addAutostartBox(true); };

  function addAutostartBox(update) {
    // At the bottom of the Popup section (the dashed box around the page's
    // last select, "Popup Active Selector").
    const selects = document.querySelectorAll('[data-scope="select"][data-part="root"]');
    const section = selects.length && selects[selects.length - 1].closest('[class*="bd_1px_dashed"]');
    if (!section || autostart === null || autostart === 'unsupported') return;
    let box = document.getElementById('fsaux-autostart');
    if (box && !update && box.querySelector('span span').textContent === t('autostart')) return;
    if (!box) {
      box = document.createElement('label');
      box.id = 'fsaux-autostart';
      box.className = 'text textStyle_sm';
      box.style.cssText = 'display:flex;flex-direction:column;align-items:flex-start;gap:2px;margin-top:10px;padding:0 8px 6px;cursor:pointer';
      box.innerHTML = '<span style="display:flex;align-items:center;gap:6px"><input type="checkbox" style="width:14px;height:14px;cursor:pointer"><span></span></span><span style="color:#57606a"></span>';
      box.querySelector('input').addEventListener('change', (e) => post({ cmd: 'autostart', on: e.target.checked }));
      section.style.display = 'flex';
      section.style.flexDirection = 'column';
      section.appendChild(box);
    }
    box.querySelector('input').checked = autostart === 'on' || autostart === 'approval';
    box.querySelector('span span').textContent = t('autostart');
    box.lastChild.textContent = autostart === 'approval' ? t('approval') : '';
  }
  new MutationObserver(() => addAutostartBox(false)).observe(document.documentElement, { childList: true, subtree: true });
  post({ cmd: 'autostart' });

  // ---------- 8. "Any" eye choice and detection quality ----------
  // A copy of the LR button; choosing it saves eyeStatus = 'ANY' and reloads
  // (the app reads its settings at start). The app's own blink rule finds no
  // eye for it, so only blinks detected here reach it (see passBlinkToApp).
  function addAnyButton() {
    const lr = document.querySelector('[data-scope="radio-group"][data-part="item"] input[type="radio"][value="LR"]');
    const itemLR = lr && lr.closest('[data-part="item"]');
    if (!itemLR) return;
    let item = document.getElementById('fsaux-eye-any');
    if (!item) {
      item = itemLR.cloneNode(true);
      item.id = 'fsaux-eye-any';
      item.removeAttribute('for');
      item.querySelector('input').remove();
      for (const el of item.querySelectorAll('[id]')) el.removeAttribute('id');
      item.style.cursor = 'pointer';
      // The app's buttons have a fixed width; this label can be longer.
      item.style.width = 'auto';
      item.style.minWidth = getComputedStyle(itemLR).width;
      item.style.paddingInline = '12px';
      item.addEventListener('click', (e) => {
        e.preventDefault();
        if (eyeChoice() === EYE_ANY) return;
        try {
          const st = JSON.parse(localStorage.getItem('settings'));
          st.config.eyeStatus = EYE_ANY;
          localStorage.setItem('settings', JSON.stringify(st));
        } catch (err) { log('Any eye choice failed: ' + err); return; }
        log('eye choice -> Any, reloading');
        location.reload();
      });
      itemLR.after(item);
    }
    const text = item.querySelector('[data-part="item-text"]');
    if (text && text.textContent !== t('eyeAny')) text.textContent = t('eyeAny');
    if (item.title !== t('eyeAnyTip')) item.title = t('eyeAnyTip');
    const state = eyeChoice() === EYE_ANY ? 'checked' : 'unchecked';
    for (const el of [item, ...item.querySelectorAll('[data-state]')]) {
      if (el.getAttribute('data-state') !== state) el.setAttribute('data-state', state);
    }
  }
  new MutationObserver(addAnyButton).observe(document.documentElement, { childList: true, subtree: true, characterData: true, attributes: true, attributeFilter: ['data-state'] });

  // "Detection: ● good" below the "count incomplete blinks" checkbox.
  const QUALITY_COLORS = { good: '#2da44e', fair: '#d4a72c', poor: '#cf222e' };
  // What to do about each measure outside its "good" limit, worst first.
  // The head angle to the camera depends on where the camera is, not where it
  // points: pitch > 0 (forehead nearer the camera than the chin) means the
  // camera looks down from above, so it should go lower; yaw > 0 (the face's
  // left edge, point 454, further away) means the camera is off to your right.
  function cameraMoves(q) {
    const moves = [];
    if (q.pitch > ANGLE_GOOD) moves.push([q.pitch / ANGLE_GOOD, q.pitchS > 0 ? 'camLower' : 'camHigher']);
    if (q.yaw > ANGLE_GOOD) moves.push([q.yaw / ANGLE_GOOD, q.yawS > 0 ? 'camToLeft' : 'camToRight']);
    if (q.gap < GAP_GOOD) moves.push([GAP_GOOD / Math.max(q.gap, 1), 'camCloser']);
    return moves.sort((a, b) => b[0] - a[0]).map((m) => m[1]);
  }
  function addQualityLine() {
    const box = document.getElementById('fsaux-incomplete');
    if (!box || !running()) { const old = document.getElementById('fsaux-quality'); if (old && !running()) old.remove(); return; }
    let line = document.getElementById('fsaux-quality');
    if (!line) {
      line = document.createElement('div');
      line.id = 'fsaux-quality';
      line.className = 'text textStyle_sm';
      line.style.cssText = 'margin-top:4px;font-size:13px;line-height:1.3';
      // The line is rewritten every second; one listener for its link.
      line.addEventListener('click', (e) => { if (e.target.closest('[data-fsaux-cal]')) { e.preventDefault(); startCalibration(); } });
      box.after(line);
    }
    // Live while the window is open (last 2 s): level, eyelid gap in camera
    // pixels and the head angle to the camera, sideways (↔) and up/down (↕),
    // so the camera can be moved until it says good. Each measure is coloured
    // by its own limit, so it shows which one to fix. Without fresh measures
    // (no face, eyes closed, window just opened) a grey dash. The hint stays on one line (the Camera section
    // has no room for two), cut off with "…" if needed; the full text shows on hover.
    const q = noFace() ? null : live;
    const col = (bad, poor) => (poor ? QUALITY_COLORS.poor : bad ? QUALITY_COLORS.fair : QUALITY_COLORS.good);
    let want, hint = '';
    const calLink = ' <a href="#" data-fsaux-cal style="color:#57606a;font-size:12px;text-decoration:underline">' + t('calibrate') + '</a>';
    const msg = calibrating ? t('calLook') + ' ' + Math.max(1, Math.ceil((calibrating.until - Date.now()) / 1000)) + ' s'
      : calMessage && Date.now() < calMessage.until ? t(calMessage.key) : null;
    if (!q) want = '<span style="color:#8c959f">●</span> ' + t('quality') + ': —' + (msg ? '' : calLink);
    else {
      const parts = [
        '<span style="color:' + col(q.gap < GAP_GOOD, q.gap < GAP_FAIR) + '">' + q.gap + ' px</span>',
        '<span style="color:' + col(q.yaw > ANGLE_GOOD, q.yaw > ANGLE_FAIR) + '">↔ ' + q.yaw + '°</span>',
        '<span style="color:' + col(q.pitch > ANGLE_GOOD, q.pitch > ANGLE_FAIR) + '">↕ ' + q.pitch + '°</span>',
      ];
      hint = cameraMoves(q).map(t).join(', ');
      want = '<span style="color:' + QUALITY_COLORS[q.level] + '">●</span> ' + t('quality') + ': ' + t(q.level) +
        ' <span style="color:#57606a;font-size:12px">· ' + parts.join(' · ') + '</span>' + (msg ? '' : calLink) +
        (hint && !msg ? '<div style="color:#57606a;font-size:12px;white-space:nowrap;overflow:hidden;text-overflow:ellipsis">' + hint + '</div>' : '');
    }
    if (msg) want += '<div style="color:#0969da;font-size:12px">' + msg + '</div>';
    if (line.innerHTML !== want) line.innerHTML = want;
    line.title = msg ? '' : hint || t('calibrateTip');
  }
  new MutationObserver(() => { if (running() && !document.getElementById('fsaux-quality')) addQualityLine(); }).observe(document.documentElement, { childList: true, subtree: true });

  // ---------- 7. "count incomplete blinks" checkbox ----------
  // Below the eye choice (L / R / LR). See passBlinkToApp() above.
  function addIncompleteBox() {
    const lr = document.querySelector('[data-scope="radio-group"][data-part="item"] input[type="radio"][value="LR"]');
    const group = lr && lr.closest('[data-part="root"]');
    if (!group || !group.parentElement) return;
    let box = document.getElementById('fsaux-incomplete');
    if (!box) {
      box = document.createElement('label');
      box.id = 'fsaux-incomplete';
      box.className = 'text textStyle_sm';
      box.style.cssText = 'display:flex;flex-direction:column;gap:2px;margin-top:6px;cursor:pointer';
      box.innerHTML = '<span style="display:flex;align-items:center;gap:6px"><input type="checkbox" style="width:14px;height:14px;cursor:pointer"><span></span></span><span style="color:#57606a;font-size:12px"></span>';
      box.querySelector('input').addEventListener('change', (e) => {
        try { localStorage.setItem(INCOMPLETE_KEY, e.target.checked ? '1' : '0'); } catch (err) {}
        fullOnly = !e.target.checked;
        log('count incomplete blinks: ' + e.target.checked);
        addIncompleteBox();
      });
      group.after(box);
    }
    const on = countIncomplete();
    const input = box.querySelector('input');
    if (input.checked !== on) input.checked = on;
    const label = box.querySelector('span span'), hint = box.lastChild;
    if (label.textContent !== t('countIncomplete')) label.textContent = t('countIncomplete');
    const h = on ? '' : t('countIncompleteOff');
    if (hint.textContent !== h) hint.textContent = h;
  }
  new MutationObserver(addIncompleteBox).observe(document.documentElement, { childList: true, subtree: true });

  // ---------- 6. 4 s pop-up timer ----------
  // The app's timer buttons come from a fixed list that can't be extended,
  // but the setting takes any number of seconds. The 4s button is a copy of
  // the 3s one; choosing it saves timerDuration = 4 and reloads the page, as
  // the app only reads its settings at start (monitoring restarts by itself).
  const EXTRA_TIMER = 4;
  function timerSetting() {
    try { return JSON.parse(localStorage.getItem('settings')).config.timerDuration; } catch (e) { return null; }
  }
  function addTimerButton() {
    const three = document.querySelector('[data-scope="radio-group"][data-part="item"] input[type="radio"][value="3"]');
    const item3 = three && three.closest('[data-part="item"]');
    if (!item3) return;
    let item = document.getElementById('fsaux-timer-4');
    if (!item) {
      item = item3.cloneNode(true);
      item.id = 'fsaux-timer-4';
      item.removeAttribute('for');
      item.querySelector('input').remove();
      for (const el of item.querySelectorAll('[id]')) el.removeAttribute('id');
      item.style.cursor = 'pointer';
      item.addEventListener('click', (e) => {
        e.preventDefault();
        if (timerSetting() === EXTRA_TIMER) return;
        try {
          const st = JSON.parse(localStorage.getItem('settings'));
          st.config.timerDuration = EXTRA_TIMER;
          localStorage.setItem('settings', JSON.stringify(st));
        } catch (err) { log('4s timer failed: ' + err); return; }
        log('timer -> 4 s, reloading');
        location.reload();
      });
      item3.after(item);
    }
    // Same wording as the app's own button in the current language (3s, 3с, 3秒…).
    const text3 = item3.querySelector('[data-part="item-text"]'), text = item.querySelector('[data-part="item-text"]');
    const label = text3 ? text3.textContent.replace('3', String(EXTRA_TIMER)) : EXTRA_TIMER + 's';
    if (text && text.textContent !== label) text.textContent = label;
    const state = timerSetting() === EXTRA_TIMER ? 'checked' : 'unchecked';
    for (const el of [item, ...item.querySelectorAll('[data-state]')]) {
      if (el.getAttribute('data-state') !== state) el.setAttribute('data-state', state);
    }
  }
  new MutationObserver(addTimerButton).observe(document.documentElement, { childList: true, subtree: true, characterData: true, attributes: true, attributeFilter: ['data-state'] });

  log('inject ready');
})();

// Smile window (/src/windows/blink/index.html): a short note at the bottom
// saying why the smile is up, when there's a special reason: the camera shows
// no picture, no face is detected, or the camera angle has been poor for a
// minute. The main window writes localStorage['fsaux-smile-note'] (the
// 'storage' event fires here when it changes); notes older than 2 minutes
// (main window gone) are ignored.
(() => {
  if (!/\/windows\/blink\//.test(location.pathname)) return;
  const NOTES = {
    nopicture: {
      en: 'Camera shows no picture', de: 'Kamera liefert kein Bild', it: 'La fotocamera non mostra immagini', es: 'La cámara no muestra imagen',
      ru: 'Камера не передаёт изображение', ja: 'カメラの映像がありません', zh: '摄像头没有画面',
    },
    noface: {
      en: 'No face detected', de: 'Kein Gesicht erkannt', it: 'Nessun volto rilevato', es: 'No se detecta ninguna cara',
      ru: 'Лицо не обнаружено', ja: '顔が検出されません', zh: '未检测到面部',
    },
    angle: {
      en: 'Adjust the camera angle', de: 'Kamerawinkel anpassen', it: "Regola l'angolo della fotocamera", es: 'Ajusta el ángulo de la cámara',
      ru: 'Поправьте угол камеры', ja: 'カメラの角度を調整してください', zh: '请调整摄像头角度',
    },
  };
  const STALE_MS = 2 * 60 * 1000;
  function update() {
    let n = null, lang = 'en';
    try { n = JSON.parse(localStorage.getItem('fsaux-smile-note')); } catch (e) {}
    try { lang = JSON.parse(localStorage.getItem('settings')).global.languageCode || 'en'; } catch (e) {}
    const texts = n && n.kind && Date.now() - n.at < STALE_MS && NOTES[n.kind];
    let note = document.getElementById('fsaux-note');
    if (!texts) { if (note) note.remove(); return; }
    if (!document.body) return;
    if (!note) {
      note = document.createElement('div');
      note.id = 'fsaux-note';
      note.style.cssText = 'position:fixed;left:8px;right:8px;bottom:8px;z-index:10;text-align:center;font:500 10px/1.3 -apple-system,sans-serif;' +
        'color:rgba(60,60,60,0.75);background:transparent;border:1px solid rgba(0,0,0,0.18);border-radius:6px;padding:2px 6px;pointer-events:none';
      document.body.appendChild(note);
    }
    note.textContent = texts[lang] || texts.en;
  }
  window.addEventListener('storage', (e) => { if (!e.key || e.key === 'fsaux-smile-note' || e.key === 'settings') update(); });
  document.addEventListener('visibilitychange', update);
  document.addEventListener('DOMContentLoaded', update);
})();
