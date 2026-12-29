// Run with: node --test tests/blink-rate.test.cjs
// Exercise the shipped detector/accounting code with a fake clock and eye
// geometry, without a camera, WebKit or changes to the user's statistics.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

const source = fs.readFileSync(path.join(__dirname, '..', 'fsaux-inject.js'), 'utf8');
function section(start, end) {
  const first = source.indexOf(start), last = source.indexOf(end, first);
  assert.ok(first >= 0 && last > first, `Missing source section: ${start}`);
  return source.slice(first, last);
}

function harness(start = Date.UTC(2026, 11, 25, 12)) {
  let now = start;
  const timers = [];
  class Clock extends Date {
    constructor(...args) { super(...(args.length ? args : [now])); }
    static now() { return now; }
  }
  const context = vm.createContext({ Date: Clock, workerInterval: (f) => timers.push(f) });
  vm.runInContext(`
    const window = { __fsaux: {} };
    const localStorage = { getItem: () => '{}' };
    const days = {}, hours = {}, stats = {days,hours,hoursSince:""};
    const dayKey = (d) => [d.getFullYear(), d.getMonth() + 1, d.getDate()].join('-');
    const hourKey = (d) => dayKey(d) + ' ' + d.getHours();
    const dayEntry = (k) => days[k] || (days[k] = {track: 0});
    const hourEntry = (k) => hours[k] || (hours[k] = {track: 0});
    const today = () => dayEntry(dayKey(new Date()));
    const thisHour = () => hourEntry(hourKey(new Date()));
    const showing = false, panel = null, exportPending = false;
    const TICK_MS = 10000;
    let active = true, missing = false;
    const running = () => active, noFace = () => missing;
    const ear = (lm, eye) => eye === L_EYE ? lm.L : lm.R;
    const pitchDeg = (lm) => lm.down ? 30 : 0, irisDrop = () => 0;
    const updateUsualGaze = () => {}, noteQuality = () => {}, updateQuality = () => {};
    const updateCounters = () => {}, passBlinkToApp = () => {}, saveStats = () => {};
    const log = () => {}, median = (a) => a[Math.floor(a.length / 2)];
    const countIncomplete = () => true;
    let restarting = false, cameraLabel = '', fullOnly = false;
    const pendingRequests = new Set(), restartMonitoring = () => {};
  ` + section('  const SLOT_MS =', '  // Blinks and looking down,')
    + section('  const BLINK_CLOSED =', '  const P =') + `
    usualPitch = usualIris = 0;
    baseL = baseR = 1;
  ` + section('  const RATE_WINDOW =', '  // Every time the smile appears')
    + section('  let lastLandmarks =', '  // The app decides when the smile appears')
    + section('  let screenOn = true;', '  // Current blink rate (last RATE_WINDOW')
    + section('  window.__fsaux.smileShown =', '  const requestScreenTime =')
    + section('  function coverage(', '  const smileText =')
    + section('  const ZOOMS =', '  function setView(')
    + section('  function combineSlots(', '  function niceMax(') + `
    this.frame = (ratio = 1, down = false) => onLandmarks({L: ratio, R: ratio, down});
    this.state = () => ({total: sessionTotal, blinks: today().blinks || 0,
      seconds: today().blinkSec || 0, rate: currentRate()});
    this.setMissing = (v) => missing = v;
    this.setRunning = (v) => active = v;
    this.setScreen = window.__fsaux.screenOn;
    this.buckets = () => Array.from(rateBuckets.values(), (b) => ({...b}));
    this.days = days; this.hours = hours;
    this.screenTime = window.__fsaux.screenTime;
    this.smile = window.__fsaux.smileShown;
    this.chart = chartPoints;
    this.hour = (at) => {
      const k = hourKey(new Date(at));
      if (!stats.hoursSince) stats.hoursSince = k;
      return hourEntry(k);
    };
  `, context);
  return {
    ...context,
    at(ms, ratio = 1, down = false) { now = start + ms; context.frame(ratio, down); },
    tick(ms) { now = start + ms; timers.forEach((f) => f()); },
    advance(ms) { now = start + ms; },
  };
}
const near = (actual, expected) => assert.ok(Math.abs(actual - expected) < 1e-6,
  `${actual} should equal ${expected}`);

test('30 blinks/min stays 30 between timer ticks after warmup', () => {
  const h = harness();
  for (let frame = 0; frame <= 13 * 120 + 14; frame++) {
    const ms = frame * 1000 / 13;
    // Two-second blink spacing, aligned with the end of the resume guard.
    const phase = frame % 26;
    h.at(ms, frame >= 26 && (phase === 12 || phase === 13) ? 0.3 : 1);
    if (frame % 130 === 0) h.tick(ms);
    if (frame >= 404) assert.ok(h.state().rate <= 30, `Spike at ${ms}: ${h.state().rate}`);
  }
  assert.equal(h.state().total, 60);
  assert.equal(h.state().blinks, 60);
  near(h.state().seconds, 120);
  assert.equal(h.state().rate, 30);
});

test('an early blink cannot produce a startup rate or lilac icon', () => {
  const h = harness();
  for (let frame = 0; frame < 13 * 30; frame++) {
    h.at(frame * 1000 / 13, frame === 20 || frame === 21 ? 0.3 : 1);
    if (frame % 130 === 0) h.tick(frame * 1000 / 13);
    assert.equal(h.state().rate, null);
  }
  assert.equal(h.state().blinks, 1);
});

test('20 synthetic blinks count once each; sustained closure is rejected', () => {
  const h = harness();
  for (let frame = 0; frame < 546; frame++) {
    const phase = frame % 26;
    h.at(frame * 1000 / 13, frame >= 26 && (phase === 10 || phase === 11) ? 0.3 : 1);
  }
  assert.equal(h.state().total, 20);
  assert.equal(h.state().blinks, 20);
  for (let frame = 546; frame <= 572; frame++) h.at(frame * 1000 / 13, 0.3);
  h.at(573 * 1000 / 13);
  assert.equal(h.state().blinks, 20);
});

test('face lost before timer tick preserves both measured time and blinks', () => {
  const h = harness();
  for (let frame = 0; frame <= 65; frame++) {
    h.at(frame * 1000 / 13, frame === 40 || frame === 41 ? 0.3 : 1);
  }
  const before = h.state();
  assert.equal(before.blinks, 1);
  assert.ok(before.seconds > 3);
  h.setMissing(true);
  h.tick(10000);
  near(h.state().seconds, before.seconds);
  assert.equal(h.state().blinks, before.blinks);
  // Returning after a long gap cannot charge the unobserved interval.
  h.at(20000);
  near(h.state().seconds, before.seconds);
});

test('screen-off frames add neither measured time nor rate blinks', () => {
  const h = harness();
  h.setScreen(false);
  for (let frame = 0; frame < 130; frame++) {
    const phase = frame % 26;
    h.at(frame * 1000 / 13, phase === 10 || phase === 11 ? 0.3 : 1);
  }
  h.tick(10000);
  assert.equal(h.state().blinks, 0);
  assert.equal(h.state().seconds, 0);
  assert.equal(h.state().rate, null);
  h.setScreen(true);
  h.at(10100);
  assert.equal(h.state().seconds, 0);
  h.at(10200);
  near(h.state().seconds, 0.1);
});

test('looking away, invalid landmarks and Stop interrupt measured time', () => {
  for (const kind of ['down', 'invalid', 'stopped']) {
    const h = harness();
    for (let frame = 0; frame <= 39; frame++) h.at(frame * 1000 / 13);
    const before = h.state().seconds;
    if (kind === 'stopped') h.setRunning(false);
    for (let frame = 40; frame <= 78; frame++) {
      h.at(frame * 1000 / 13, kind === 'invalid' ? NaN : 1, kind === 'down');
    }
    near(h.state().seconds, before);
  }
});

test('measured intervals split across minute, hour and local midnight', () => {
  const start = new Date(2026, 11, 25, 23, 59, 57).getTime();
  const h = harness(start);
  for (let frame = 0; frame <= 52; frame++) h.at(frame * 1000 / 13);
  const days = Object.values(h.days);
  const hours = Object.values(h.hours);
  assert.equal(days.length, 2);
  assert.equal(hours.length, 2);
  near(days[0].blinkSec, 3 - 14 / 13);
  near(days[1].blinkSec, 1);
  near(h.buckets().reduce((s, b) => s + b.sec, 0), 4 - 14 / 13);
  near(hours[0].blinkSec, days[0].blinkSec);
  near(hours[1].blinkSec, days[1].blinkSec);
});

test('1D combines 10-minute totals by measured time for all five series', () => {
  const start = new Date(2026, 11, 25, 12).getTime(), end = start + 3600000;
  const h = harness(start);
  const hour = h.hour(start);
  Object.assign(hour, {blinkSec: 720, blinks: 120, slots: [
    {blinkSec: 60, blinks: 5, fullBlinks: 3, smileCount: 1, track: 60, screen: 60},
    {blinkSec: 180, blinks: 45, fullBlinks: 37, smileCount: 2, track: 180, screen: 240},
    {blinkSec: 120, blinks: 10, fullBlinks: 0, track: 120, screen: 180},
    {blinkSec: 120, blinks: 20, fullBlinks: 15},
    {blinkSec: 120, blinks: 20, fullBlinks: 10},
    {blinkSec: 120, blinks: 20, fullBlinks: 10},
  ]});
  const points = (step, series) => h.chart(start, end, step, series);
  assert.deepEqual(Array.from(points(20, 'blink'), p => p.v), [12.5, 7.5, 10]);
  assert.deepEqual(Array.from(points(30, 'blink'), p => p.v), [10, 10]);
  assert.equal(points(60, 'blink')[0].v, 10);
  assert.equal(points(20, 'full')[0].v, 10);
  assert.equal(points(20, 'part')[0].v, 2.5);
  assert.equal(points(20, 'smile')[0].v, 0.75);
  assert.equal(points(20, 'cov')[0].v, 80);
  assert.equal(points(30, 'cov')[0].v, 75);
  assert.equal(points(20, 'blink')[2].from, start + 40 * 60000);
  assert.equal(points(30, 'blink')[0].to, start + 30 * 60000);
});

test('older totals remain hourly, and missing or short intervals leave gaps', () => {
  const start = new Date(2026, 11, 25, 12).getTime();
  const h = harness(start);
  Object.assign(h.hour(start), {blinkSec: 600, blinks: 150});
  h.hour(start + 3600000).slots = [{blinkSec: 119, blinks: 4}, null, {blinkSec: 120}];
  const points = h.chart(start, start + 7200000, 20, 'blink');
  assert.deepEqual(Array.from(points, p => p.v), [15, null, 0, null]);
  assert.equal(points[0].to - points[0].from, 3600000);
});

test('tracking, blinks, smiles and screen time cross the 20-minute boundary', () => {
  const start = new Date(2026, 11, 25, 12, 19, 55).getTime();
  const h = harness(start);
  const hour = h.hour(start);
  for (let frame = 0; frame <= 130; ++frame) {
    h.at(frame * 1000 / 13, frame === 40 || frame === 90 ? 0.3 : 1);
  }
  h.smile();
  h.tick(10000);
  const key = Object.keys(h.hours)[0];
  const log = {days: {}, firstHour: '', hours: {[key]: 1205}, slots: {[key]: [600,600,5,0,0,0]}};
  h.screenTime(log);
  h.screenTime(log);
  assert.equal(hour.slots[0], undefined);
  const [,a,b] = hour.slots;
  near(a.track, 5); near(b.track, 5);
  near(a.blinkSec, 5 - 14 / 13); near(b.blinkSec, 5);
  assert.equal(a.blinks, 1); assert.equal(b.blinks, 1);
  assert.equal(a.fullBlinks, 1); assert.equal(b.smileCount, 1);
  assert.equal(a.screen, 600); assert.equal(b.screen, 5);
});
