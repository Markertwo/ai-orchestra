'use strict';
require('../scripts/test-sandbox').root();
const test = require('node:test');
const assert = require('node:assert/strict');
const { EventEmitter } = require('node:events');
const { RuntimeHost, trayMenuTemplate, createBeforeQuitHandler } = require('../src/runtime-host');

function windowContext(owner) {
  const win = { visible: true, minimized: false, destroyed: false, hides: 0, shows: 0, focuses: 0,
    isDestroyed() { return this.destroyed; }, isMinimized() { return this.minimized; }, restore() { this.minimized = false; },
    hide() { this.visible = false; this.hides++; }, show() { this.visible = true; this.shows++; }, focus() { this.focuses++; } };
  return { owner, win, sessions: new Map(), active: null, flushTimer: null, pending: { lead: '', worker: '' } };
}
function session(ctx, sid, { running = false, shutdown } = {}) {
  const manager = new EventEmitter(); manager.running = running; manager.launching = null; manager.shutdown = shutdown || (async () => {});
  const sess = { sid, owner: `${ctx.owner}.${sid}`, manager, detachCount: 0 };
  ctx.sessions.set(sid, sess);
  return sess;
}

test('hiding and restoring a window keeps the same registered manager and never dispatches or stops a run', async () => {
  let hidden = 0, shown = 0, stopped = 0;
  const host = new RuntimeHost({ onWindowHidden: (ctx) => { hidden++; if (ctx.flushTimer) clearTimeout(ctx.flushTimer); ctx.flushTimer = null; }, onWindowShown: () => shown++, onSessionStopped: () => stopped++ });
  host.setBackgroundAvailable(true);
  const ctx = host.registerWindow(windowContext('w1')), sess = session(ctx, 's1', { running: true });
  ctx.active = sess.sid; host.registerSession(ctx, sess);
  assert.equal(host.hideWindow(ctx), true);
  assert.equal(ctx.win.visible, false);
  assert.equal(sess.manager.running, true);
  const listenerCount = sess.manager.listenerCount('term-data');
  ctx.flushTimer = setTimeout(() => assert.fail('hidden window retained a data flush timer'), 60000);
  assert.equal(host.hideWindow(ctx), true, 'repeated close requests are idempotent and remain hidden');
  assert.equal(ctx.flushTimer, null);
  assert.equal(host.showWindow(ctx), true);
  assert.equal(ctx.win.visible, true);
  assert.equal(host.sessions.get(sess.owner).sess.manager, sess.manager);
  assert.equal(stopped, 0);
  assert.equal(hidden, 2); assert.equal(shown, 1);
  assert.equal(sess.manager.listenerCount('term-data'), listenerCount, 'visibility changes do not duplicate session listeners');
  assert.equal(host.accepting, true, 'restoring never creates a dispatch path or starts a new run');
});

test('window ownership is independent and an active session cannot be retired', async () => {
  let stopped = [];
  const host = new RuntimeHost({ onSessionStopped: (s) => stopped.push(s.owner) });
  const a = host.registerWindow(windowContext('w1')), b = host.registerWindow(windowContext('w2'));
  const active = session(a, 's1'), idle = session(a, 's2'), other = session(b, 's1');
  a.active = active.sid; b.active = other.sid;
  for (const [ctx, sess] of [[a, active], [a, idle], [b, other]]) host.registerSession(ctx, sess);
  assert.equal(host.retire(a, active), false);
  assert.equal(await host.retire(a, idle), true);
  assert.deepEqual(stopped, ['w1.s2']);
  assert.equal(host.sessions.has(active.owner), true);
  assert.equal(host.sessions.has(other.owner), true);
  assert.equal(host.sessionCount(b), 1);
});

test('explicit shutdown rejects dispatch, waits for each manager once, and remains idempotent', async () => {
  let release, shutdownCalls = 0, stopped = 0, cleaned = 0;
  const gate = new Promise((resolve) => { release = resolve; });
  const host = new RuntimeHost({ onSessionStopped: () => stopped++, onWindowCleanup: () => cleaned++ });
  const ctx = host.registerWindow(windowContext('w1'));
  const sess = session(ctx, 's1', { shutdown: async () => { shutdownCalls++; await gate; } });
  host.registerSession(ctx, sess);
  const first = host.shutdown(), second = host.shutdown();
  assert.equal(first, second);
  assert.equal(host.accepting, false);
  assert.throws(() => host.registerWindow(windowContext('late')), /exiting/);
  assert.throws(() => host.registerSession(ctx, session(ctx, 'late')), /exiting/);
  await Promise.resolve();
  assert.equal(shutdownCalls, 1);
  assert.equal(stopped, 0, 'shutdown waits for the process tree');
  release(); await first;
  assert.equal(stopped, 1); assert.equal(cleaned, 1);
  await host.shutdown();
  assert.equal(shutdownCalls, 1); assert.equal(stopped, 1); assert.equal(cleaned, 1);
});

test('when tray support is unavailable a close request keeps the recovery window visible', () => {
  const host = new RuntimeHost();
  const ctx = host.registerWindow(windowContext('w1'));
  host.setBackgroundAvailable(false);
  assert.equal(host.hideWindow(ctx), false);
  assert.equal(ctx.win.visible, true);
  assert.equal(ctx.win.hides, 0);
  assert.equal(ctx.win.focuses, 1);
});

test('retiring and final shutdown detach session listeners and window timers once', async () => {
  let detached = 0, timerCleaned = 0;
  const host = new RuntimeHost({
    onSessionStopped: (sess) => { sess.manager.removeAllListeners(); sess.detachCount++; detached++; },
    onWindowCleanup: (ctx) => { if (ctx.flushTimer) { clearTimeout(ctx.flushTimer); ctx.flushTimer = null; timerCleaned++; } ctx.pending = { lead: '', worker: '' }; },
  });
  const ctx = host.registerWindow(windowContext('w1'));
  const sess = session(ctx, 's1'); ctx.active = 'elsewhere'; host.registerSession(ctx, sess);
  sess.manager.on('term-data', () => {}); ctx.flushTimer = setTimeout(() => {}, 60000);
  const retiring = host.retire(ctx, sess), exiting = host.shutdown();
  await Promise.all([retiring, exiting]);
  await host.shutdown();
  assert.equal(detached, 1);
  assert.equal(sess.manager.listenerCount('term-data'), 0);
  assert.equal(timerCleaned, 1);
  assert.equal(ctx.flushTimer, null);
});

test('tray menu callbacks accept Electron menuItem, browserWindow, event arguments without forwarding them as window options', () => {
  const calls = [];
  const menu = trayMenuTemplate({ openWindow: (...args) => calls.push(['open', args]), newWindow: (...args) => calls.push(['new', args]), quit: (...args) => calls.push(['quit', args]) });
  const item = { label: 'New window' }, browserWindow = { getBounds() { assert.fail('menu callback must not treat this argument as the source window'); } }, event = {};
  menu[0].click(item, browserWindow, event);
  menu[1].click(item, browserWindow, event);
  menu[3].click(item, browserWindow, event);
  assert.deepEqual(calls, [['open', []], ['new', []], ['quit', []]]);
});

test('two before-quit events wait for the same slow manager shutdown before claims release and final quit', async () => {
  let release, shutdownCalls = 0, claimsReleased = 0, quitCalls = 0, failures = 0;
  const gate = new Promise((resolve) => { release = resolve; });
  const host = new RuntimeHost({ onSessionStopped: () => { claimsReleased++; } });
  const ctx = host.registerWindow(windowContext('w1'));
  const sess = session(ctx, 's1', { running: true, shutdown: async () => { shutdownCalls++; await gate; } });
  host.registerSession(ctx, sess);
  const handler = createBeforeQuitHandler({ runtimeHost: host, quit: () => { quitCalls++; }, onFailure: () => failures++ });
  const event = () => ({ prevented: false, preventDefault() { this.prevented = true; } });
  const first = event(), second = event();
  handler(first); handler(second);
  assert.equal(first.prevented, true); assert.equal(second.prevented, true);
  assert.equal(shutdownCalls, 1); assert.equal(claimsReleased, 0); assert.equal(quitCalls, 0);
  release();
  await new Promise((resolve) => setImmediate(resolve));
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(host.shutdownComplete, true);
  assert.equal(claimsReleased, 1); assert.equal(quitCalls, 1); assert.equal(failures, 0);
  const final = event();
  assert.equal(handler(final), true); assert.equal(final.prevented, false);
});

test('a failed manager shutdown keeps claims and the app alive, then a later quit retries before releasing them', async () => {
  let shutdownCalls = 0, claimsReleased = 0, quitCalls = 0, failureCalls = 0;
  const host = new RuntimeHost({ onSessionStopped: () => { claimsReleased++; } });
  const ctx = host.registerWindow(windowContext('w1'));
  const sess = session(ctx, 's1', { running: true, shutdown: async () => { if (++shutdownCalls === 1) throw new Error('process tree still alive'); } });
  host.registerSession(ctx, sess);
  let failed;
  const failedOnce = new Promise((resolve) => { failed = resolve; });
  let quit;
  const quitOnce = new Promise((resolve) => { quit = resolve; });
  const handler = createBeforeQuitHandler({
    runtimeHost: host,
    quit: () => { quitCalls++; quit(); },
    onFailure: (errors) => { failureCalls++; failed(errors); },
  });
  const event = () => ({ prevented: false, preventDefault() { this.prevented = true; } });
  const first = event(); handler(first); await failedOnce;
  assert.equal(first.prevented, true);
  assert.equal(host.shutdownComplete, false); assert.equal(host.sessions.has(sess.owner), true);
  assert.equal(claimsReleased, 0); assert.equal(quitCalls, 0); assert.equal(failureCalls, 1);
  const second = event(); handler(second); await quitOnce;
  assert.equal(second.prevented, true);
  assert.equal(shutdownCalls, 2); assert.equal(claimsReleased, 1); assert.equal(quitCalls, 1);
  assert.equal(host.sessions.has(sess.owner), false); assert.equal(host.shutdownComplete, true);
});

test('window cleanup failure is reported and retried instead of marking shutdown complete', async () => {
  let cleanupCalls = 0;
  const host = new RuntimeHost({ onWindowCleanup: () => { if (++cleanupCalls === 1) throw new Error('timer cleanup failed'); } });
  host.registerWindow(windowContext('w1'));
  const first = await host.shutdown();
  assert.equal(first.length, 1); assert.equal(host.shutdownComplete, false);
  const second = await host.shutdown();
  assert.equal(second.length, 0); assert.equal(cleanupCalls, 2); assert.equal(host.shutdownComplete, true);
});

test('an incomplete capability close keeps RuntimeHost incomplete and retries without stopping managers twice', async () => {
  let closeCalls = 0, managerStops = 0, claimReleases = 0, windowCleanups = 0;
  const host = new RuntimeHost({ onSessionStopped: () => { claimReleases++; }, onWindowCleanup: () => { windowCleanups++; } });
  const ctx = host.registerWindow(windowContext('capability-window'));
  const sess = session(ctx, 'capability-session', { running: true, shutdown: async () => { managerStops++; } });
  host.registerSession(ctx, sess);
  host.setCapabilityBroker({ close: async () => ({ closing: true, closed: ++closeCalls > 1 }) });

  const first = await host.shutdown();
  assert.equal(first.length, 1);
  assert.match(first[0].message, /capability broker shutdown is incomplete/);
  assert.equal(host.shutdownComplete, false);
  assert.equal(managerStops, 1); assert.equal(claimReleases, 1); assert.equal(windowCleanups, 1);

  const second = await host.shutdown();
  assert.deepEqual(second, []);
  assert.equal(closeCalls, 2, 'the broker is checked again on a later exit attempt');
  assert.equal(managerStops, 1, 'already stopped managers are not stopped twice');
  assert.equal(claimReleases, 1); assert.equal(windowCleanups, 1);
  assert.equal(host.shutdownComplete, true);
});

test('a throwing capability close is reported, remains retryable, and does not repeat completed manager cleanup', async () => {
  let closeCalls = 0, managerStops = 0, claimReleases = 0;
  const host = new RuntimeHost({ onSessionStopped: () => { claimReleases++; } });
  const ctx = host.registerWindow(windowContext('throwing-capability-window'));
  const sess = session(ctx, 'throwing-capability-session', { running: true, shutdown: async () => { managerStops++; } });
  host.registerSession(ctx, sess);
  host.setCapabilityBroker({ close: async () => { if (++closeCalls === 1) throw new Error('broker exit confirmation unavailable'); return { closing: true, closed: true }; } });

  const first = await host.shutdown();
  assert.equal(first.length, 1); assert.match(first[0].message, /broker exit confirmation unavailable/);
  assert.equal(host.shutdownComplete, false); assert.equal(managerStops, 1); assert.equal(claimReleases, 1);
  const second = await host.shutdown();
  assert.deepEqual(second, []); assert.equal(closeCalls, 2); assert.equal(managerStops, 1); assert.equal(claimReleases, 1);
  assert.equal(host.shutdownComplete, true);
});

test('a forced exit (app.exit skips before-quit) marks the host exiting so a destroyed window is not reopened', () => {
  // main.js reopens a window whose 'closed' handler sees `accepting`; a reopened window kept Electron from ever exiting.
  const host = new RuntimeHost();
  const ctx = host.registerWindow(windowContext('w1'));
  host.beginForcedExit();
  assert.equal(host.accepting, false);
  assert.throws(() => host.registerWindow(windowContext('w1')), /application is exiting/);
  assert.throws(() => host.registerSession(ctx, session(ctx, 's1')), /application is exiting/);
});
