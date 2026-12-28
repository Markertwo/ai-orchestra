'use strict';

const asError = (error, fallback) => error instanceof Error ? error : new Error(error == null ? fallback : String(error));

// Owns live window/session registrations independently of renderer visibility. A Session's
// TerminalManager stays registered until it is explicitly retired or the process exits.
class RuntimeHost {
  constructor({ onSessionStopped = () => {}, onWindowHidden = () => {}, onWindowShown = () => {}, onWindowCleanup = () => {}, isBusy = (manager) => manager.running || Boolean(manager.launching) } = {}) {
    this.windows = new Map();
    this.sessions = new Map();
    this.backgroundAvailable = false;
    this.quitting = false;
    this.shutdownPromise = null;
    this.shutdownComplete = false;
    this.cleanedWindows = new Set();
    this.pendingWindowCleanup = new Set();
    this.onSessionStopped = onSessionStopped;
    this.onWindowHidden = onWindowHidden;
    this.onWindowShown = onWindowShown;
    this.onWindowCleanup = onWindowCleanup;
    this.isBusy = isBusy;
    this.jobService = null;
    this.capabilityBroker = null;
  }
  setJobService(service) { this.jobService = service || null; }
  setCapabilityBroker(broker) { this.capabilityBroker = broker || null; }
  get accepting() { return !this.quitting; }
  // A forced exit (app.exit, which skips before-quit and so shutdown()) still destroys every window. Mark the host as exiting first:
  // otherwise each window's 'closed' handler takes it for an unexpected destruction and opens the window again, and Electron never
  // exits (app.exit and process.exit, which Electron maps to app.exit, both hung that way; measured 2026-11-06).
  beginForcedExit() { this.quitting = true; }
  setBackgroundAvailable(value) { this.backgroundAvailable = Boolean(value); }
  registerWindow(ctx) {
    if (!this.accepting) throw new Error('application is exiting');
    this.windows.set(ctx.owner, ctx);
    for (const rec of this.sessions.values()) if (rec.ctx.owner === ctx.owner) rec.ctx = ctx;
    return ctx;
  }
  unregisterWindow(ctx) {
    if (!this.cleanedWindows.has(ctx)) {
      try { this.onWindowCleanup(ctx); this.cleanedWindows.add(ctx); this.pendingWindowCleanup.delete(ctx); }
      catch (error) { this.pendingWindowCleanup.add(ctx); return asError(error, 'window cleanup failed'); }
    }
    if (this.windows.get(ctx.owner) === ctx) this.windows.delete(ctx.owner);
    return null;
  }
  registerSession(ctx, sess) {
    if (!this.accepting) throw new Error('application is exiting');
    if (this.sessions.has(sess.owner)) throw new Error(`session already registered: ${sess.owner}`);
    const rec = { ctx, sess, stopPromise: null };
    this.sessions.set(sess.owner, rec);
    return rec;
  }
  getWindow(owner) { return this.windows.get(owner) || null; }
  listWindows() { return [...this.windows.values()]; }
  sessionCount(ctx) { return [...this.sessions.values()].filter((r) => r.ctx === ctx).length; }
  hideWindow(ctx) {
    if (!ctx || ctx.win.isDestroyed()) return false;
    if (!this.backgroundAvailable) { ctx.hidden = false; ctx.win.show(); ctx.win.focus(); return false; }
    ctx.hidden = true;
    try { this.onWindowHidden(ctx); } catch { /* hiding should not stop the runtime */ }
    ctx.win.hide();
    return true;
  }
  showWindow(ctx) {
    if (!ctx || ctx.win.isDestroyed()) return false;
    const wasHidden = Boolean(ctx.hidden || ctx.win.isMinimized() || !ctx.win.isVisible());
    if (ctx.win.isMinimized()) ctx.win.restore();
    ctx.hidden = false;
    ctx.win.show();
    ctx.win.focus();
    if (wasHidden) { try { this.onWindowShown(ctx); } catch { /* the visible window can still recover on refresh */ } }
    return true;
  }
  stopRecord(rec) {
    if (rec.stopPromise) return rec.stopPromise;
    rec.stopPromise = (async () => {
      if (!rec.managerExited) {
        try { await rec.sess.manager.shutdown(); rec.managerExited = true; }
        catch (error) { return asError(error, 'manager shutdown failed'); }
      }
      try { await this.onSessionStopped(rec.sess, rec.ctx, null); }
      catch (error) { return asError(error, 'session resource cleanup failed'); }
      this.sessions.delete(rec.sess.owner);
      if (rec.ctx.sessions.get(rec.sess.sid) === rec.sess) rec.ctx.sessions.delete(rec.sess.sid);
      return null;
    })().finally(() => { rec.stopPromise = null; });
    return rec.stopPromise;
  }
  retire(ctx, sess) {
    const rec = this.sessions.get(sess && sess.owner);
    if (!rec || rec.ctx !== ctx || ctx.active === sess.sid || this.isBusy(sess.manager)) return false;
    return this.stopRecord(rec).then((error) => {
      if (error) throw error;
      return true;
    });
  }
  shutdown() {
    if (this.shutdownComplete) return Promise.resolve([]);
    if (this.shutdownPromise) return this.shutdownPromise;
    this.quitting = true; // reject new dispatch/session registration before waiting on any process tree
    if (this.jobService && typeof this.jobService.close === 'function') this.jobService.close();
    let capabilityClose = Promise.resolve(null);
    if (this.capabilityBroker && typeof this.capabilityBroker.close === 'function') {
      try {
        capabilityClose = Promise.resolve(this.capabilityBroker.close()).then(
          (status) => ({ status, error: null }),
          (error) => ({ status: null, error: asError(error, 'capability shutdown failed') }),
        );
      } catch (error) {
        capabilityClose = Promise.resolve({ status: null, error: asError(error, 'capability shutdown failed') });
      }
    }
    this.shutdownPromise = (async () => {
      const records = [...this.sessions.values()];
      const [results, capabilityResult] = await Promise.all([
        Promise.all(records.map((r) => this.stopRecord(r))), capabilityClose,
      ]);
      const errors = results.filter(Boolean);
      const capabilityStatus = capabilityResult && capabilityResult.status;
      if (capabilityResult && capabilityResult.error) errors.push(capabilityResult.error);
      const capabilityClosed = !this.capabilityBroker || !capabilityResult || (!capabilityResult.error && (!capabilityStatus || capabilityStatus.closed !== false));
      if (!capabilityClosed && !(capabilityResult && capabilityResult.error)) errors.push(new Error('capability broker shutdown is incomplete'));
      const contexts = new Set([...this.windows.values(), ...this.pendingWindowCleanup]);
      for (const ctx of contexts) {
        if (this.cleanedWindows.has(ctx)) continue;
        try { await this.onWindowCleanup(ctx); this.cleanedWindows.add(ctx); this.pendingWindowCleanup.delete(ctx); }
        catch (error) { this.pendingWindowCleanup.add(ctx); errors.push(asError(error, 'window cleanup failed')); }
      }
      this.shutdownComplete = capabilityClosed && this.sessions.size === 0 && this.pendingWindowCleanup.size === 0 && [...this.windows.values()].every((ctx) => this.cleanedWindows.has(ctx));
      return errors;
    })().finally(() => { this.shutdownPromise = null; });
    return this.shutdownPromise;
  }
}

function trayMenuTemplate({ openWindow, newWindow, quit }) {
  return [
    { label: '打开 AI Orchestra', click: () => openWindow() },
    { label: '新窗口', click: (_menuItem, _browserWindow, _event) => newWindow() },
    { type: 'separator' },
    { label: '退出并停止任务', click: () => quit() },
  ];
}

function createBeforeQuitHandler({ runtimeHost, quit, afterShutdown = () => {}, onFailure = () => {} }) {
  let finalQuitApproved = false;
  let inFlight = null;
  const reportFailure = (errors) => {
    try { onFailure(errors); }
    catch (error) { handler.lastFailure = asError(error, 'shutdown failure reporting failed'); }
  };
  const handler = (event) => {
    if (finalQuitApproved) return true;
    event.preventDefault();
    if (inFlight) return false;
    try { inFlight = runtimeHost.shutdown(); }
    catch (error) { reportFailure([asError(error, 'runtime shutdown could not start')]); return false; }
    Promise.resolve(inFlight).then((errors) => {
      inFlight = null;
      if (errors.length || !runtimeHost.shutdownComplete) {
        reportFailure(errors.length ? errors : [new Error('runtime shutdown is incomplete')]);
        return;
      }
      afterShutdown();
      finalQuitApproved = true;
      quit();
    }).catch((error) => {
      inFlight = null;
      finalQuitApproved = false;
      reportFailure([asError(error, 'runtime shutdown failed')]);
    });
    return false;
  };
  handler.lastFailure = null;
  return handler;
}

module.exports = { RuntimeHost, trayMenuTemplate, createBeforeQuitHandler };
