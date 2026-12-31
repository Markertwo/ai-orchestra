'use strict';
const { app, BrowserWindow, ipcMain, dialog, Notification, session, shell, Tray, Menu, nativeImage } = require('electron');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { pathToFileURL } = require('node:url');
const { queueTerminalOutput } = require('./terminal-output');
const { TerminalManager } = require('./terminal-manager');
const { listRuns, listThreads, runsForThread, costSummary, runSettings, loadRun, readEvidenceSource } = require('./history');
const { trashRuns } = require('./run-trash');
const { scanLanes, cleanLanes } = require('./lane-cleanup');
const { listCatalog } = require('./catalog');
const { nodeBinary, selfCheck } = require('./engines');
const { notificationFor } = require('./notify');
const { createLogger, describeEvent } = require('./log');
const { armWatchdog } = require('./shutdown');
const { Claims, threadKey, runKey, realFolder } = require('./claims');
const { createDiagnostics, exportDiagnostics } = require('./diagnostics');
const { LessonStore } = require('./lessons');
const { RuntimeHost, trayMenuTemplate, createBeforeQuitHandler } = require('./runtime-host');
const { JobService } = require('./jobs');
const { CapabilityBroker, CAPABILITY } = require('./capabilities');
const { normalizeRunOptions } = require('./run-config');
const { ObservationStore } = require('./observation-store');
const { observationAction } = require('./observation-actions');
const { SelfDevelopmentService } = require('./self-dev-service');
const { runsLocation } = require('./runs-location');

// The app's folder as the filesystem spells it: started from a lower-cased path (a shortcut, a `cd c:\users\...`), __dirname is lower-cased too.
const HERE = (() => { try { return fs.realpathSync.native(__dirname); } catch { return __dirname; } })();
const REPO_ROOT = path.resolve(HERE, '..', '..');
const INDEX = path.join(HERE, 'renderer', 'index.html');
const INDEX_URL = pathToFileURL(INDEX).href;
// Windows paths ignore letter case, so a file URL to our page may differ from INDEX_URL in case only; anything else must match exactly.
const isIndexUrl = (url) => url === INDEX_URL || (process.platform === 'win32' && typeof url === 'string' && url.toLowerCase() === INDEX_URL.toLowerCase());
const FEEDBACK_URL = 'https://github.com/Markertwo/ai-orchestra/issues/new/choose';
const SMOKE = process.env.ORCH_SMOKE_CONFIG || '';        // test hook, see scripts/smoke.js
// Smoke tests get a fresh profile, so saved form values / history from earlier launches cannot leak in.
if (SMOKE) app.setPath('userData', process.env.ORCH_SMOKE_PROFILE || fs.mkdtempSync(path.join(os.tmpdir(), 'orch-smoke-profile-')));
else if (process.env.ORCH_PROFILE_DIR) {
  const profile = path.resolve(process.env.ORCH_PROFILE_DIR);
  fs.mkdirSync(profile, { recursive: true });
  app.setPath('userData', profile);
}
// Run records: an explicit folder wins; from source they stay beside the code (runs/, git-ignored); a packaged app keeps them
// in the profile, never inside its own installation folder. The profile is chosen above, before any store is opened.
const RUNS_DIR = runsLocation({ env: process.env, packaged: app.isPackaged, repoRoot: REPO_ROOT, userData: app.getPath('userData') });
let selfDevelopmentService;
const observationStore = new ObservationStore({ runsDir: RUNS_DIR,
  verifyImplementation: (proof, group, target) => selfDevelopmentService?.implementationProof(proof, group, target),
  implementationCandidates: group => selfDevelopmentService?.implementationCandidates(group) || [] });
let lessonStore = null;
let lessonStoreInitError = null;
try { lessonStore = new LessonStore({ runsDir: RUNS_DIR }); } catch (e) { lessonStoreInitError = e.message || String(e); }
const lessons = () => { if (!lessonStore) throw new Error(lessonStoreInitError || 'experience storage is unavailable'); return lessonStore; };
selfDevelopmentService = new SelfDevelopmentService({ appRoot: REPO_ROOT, runsDir: RUNS_DIR,
  root: app.getPath('userData') + '-self-development', profileDir: app.getPath('userData'),
  resolveObservation: input => {
    const group = observationStore.current(input.fingerprint, input.basisHash, input.revision);
    return { fingerprint: group.fingerprint, basisHash: group.basisHash, revision: group.revision, sources: group.sources };
  } });

const log = createLogger(path.join(app.getPath('userData'), 'logs'));
// An error nobody catches must at least leave a trace.
process.on('uncaughtException', (e) => log.error('uncaughtException', { message: e && e.message, stack: e && e.stack }));
process.on('unhandledRejection', (e) => log.error('unhandledRejection', { message: String((e && e.message) || e), stack: e && e.stack }));

// Smoke tests replace the two programs with scripted stand-ins; the page can never choose a program.
const FAKE = path.join(__dirname, '..', 'test', 'fake-agent.js');
// ORCH_SMOKE_REAL=1 (scripts/real-ui.js only): the same driven window with the real Claude Code / Codex, to check the real start path.
const OVERRIDES = SMOKE && process.env.ORCH_SMOKE_REAL !== '1' ? Object.fromEntries(['claude', 'codex'].map((e) => [e, { file: nodeBinary(), prefix: [FAKE, '--fake-engine', e] }])) : null;

// ---- windows and the conversations in them ---------------------------------------------------------
// A window holds any number of conversations going at once, like the chat list of the Claude / Codex desktop apps: each one is a
// SESSION with its own two terminals and its own run (a TerminalManager). The window shows one of them (the active one); the others
// go on in the background, and the list on the left says which of them are running or waiting for you. "New conversation" while one
// is running starts another next to it instead of waiting. Windows are still there for side-by-side work.
// What two sessions must never share (in one window or in two) is claimed in `claims`: one run per workspace at a time, one session
// per conversation (see claims.js). A session's owner id is "<window>.<session>" ("w1.s2").
const claims = new Claims();
const contexts = new Map();                 // webContents id -> window context
let windowCount = 0;
let lastFocused = null;
let tray = null;
const runtimeHost = new RuntimeHost({
  onSessionStopped: (sess, ctx, error) => {
    if (typeof sess.detachEvents === 'function') { sess.detachEvents(); sess.detachEvents = null; }
    claims.releaseAll(sess.owner);
    if (error) log.error('session shutdown failed', { owner: sess.owner, message: error.message || String(error) });
    broadcast('app:changed', {});
  },
  onWindowHidden: (ctx) => {
    if (ctx.flushTimer) clearTimeout(ctx.flushTimer);
    ctx.flushTimer = null;
    for (const sess of ctx.sessions.values()) sess.pending = { lead: '', worker: '' };
  },
  onWindowShown: (ctx) => resyncWindow(ctx),
  onWindowCleanup: (ctx) => {
    if (ctx.flushTimer) clearTimeout(ctx.flushTimer);
    ctx.flushTimer = null;
    if (ctx.resyncTimer) clearTimeout(ctx.resyncTimer);
    ctx.resyncTimer = null;
    for (const sess of ctx.sessions.values()) sess.pending = { lead: '', worker: '' };
  },
});
// Ephemeral ownership only: durable Jobs store logical identity and launch keys, while these
// records name the exact manager/run currently executing each attempt.
const queueSessions = new Map();
const queueLaunches = new Map();
const jobs = new JobService({
  runsDir: RUNS_DIR,
  claims,
    dispatch: async (job, beforeRunMapping) => {
    if (!runtimeHost.accepting) throw Object.assign(new Error('application is exiting'), { code: 'NO_MANAGER' });
    let sess = queueSessions.get(job.jobId);
    if (!sess || !runtimeHost.sessions.has(sess.owner)) {
      const ctx = runtimeHost.listWindows().find((x) => !x.win.isDestroyed());
      if (!ctx) throw Object.assign(new Error('no window is available for a dedicated queue session'), { code: 'NO_MANAGER' });
      sess = createQueueSession(ctx, job);
      queueSessions.set(job.jobId, sess);
    }
    const manager = sess.manager;
    if (manager.running || manager.launching) throw Object.assign(new Error('dedicated queue session is busy'), { code: 'NO_MANAGER' });
    const live = { jobId: job.jobId, launchKey: job.launchKey, runId: null, manager, sess };
    queueLaunches.set(job.jobId, live);
    return manager.startRun(job.config, {
      jobId: job.jobId, requestId: job.requestId, attempt: job.attempt, launchKey: job.launchKey,
      beforeRunMapping: async ({ runId }) => {
        if (!runtimeHost.accepting || jobs.get(job.jobId).cancelRequested || jobs.get(job.jobId).launchKey !== job.launchKey) throw Object.assign(new Error('cancelled before Run mapping'), { cancelled: true });
        live.runId = runId;
        await beforeRunMapping({ runId });
        const latest = jobs.get(job.jobId);
        if (!runtimeHost.accepting || latest.cancelRequested || latest.launchKey !== job.launchKey) throw Object.assign(new Error('cancelled before agent launch'), { cancelled: true });
      },
    }).catch((error) => {
      if (queueLaunches.get(job.jobId) === live && !manager.running && !manager.launching && (!live.runId || manager.conductor?.runId !== live.runId)) queueLaunches.delete(job.jobId);
      throw error;
    });
  },
  cancel: (job) => {
    const live = queueLaunches.get(job.jobId);
    if (!live || live.launchKey !== job.launchKey || !live.runId || live.runId !== job.runId) return false;
    const mappedRun = live.manager.conductor?.runId || null;
    if (mappedRun && mappedRun !== live.runId) return false;
    if (!mappedRun && !live.manager.launching) return false;
    return live.manager.stopGraceful();
  },
});
runtimeHost.setJobService(jobs);
jobs.onChanged(() => broadcast('app:changed', { jobs: true }));
let capabilities = null, capabilityInitError = null;
try { capabilities = new CapabilityBroker({ runsDir: RUNS_DIR, jobs }); } catch (e) { capabilityInitError = e.message || String(e); log.warn('run-analysis capability storage unavailable', { message: capabilityInitError }); }
runtimeHost.setCapabilityBroker(capabilities);
const capabilityStore = () => { if (!capabilities) throw new Error(`run-analysis capability unavailable: ${capabilityInitError || 'not initialized'}`); return capabilities; };
const workspaceFiles = require('./workspace-files');
const diagnostics = createDiagnostics({ runsDir: RUNS_DIR, version: app.getVersion(), managers: () => liveContexts().flatMap((c) => [...c.sessions.values()].map((s) => s.manager)) });
app.once('will-quit', () => diagnostics.dispose());

function liveContexts() { return runtimeHost.listWindows().filter((c) => !c.win.isDestroyed()); }
const activeSession = (ctx) => ctx.sessions.get(ctx.active);
const busy = (m) => m.running || Boolean(m.launching);
// the window and session an owner id names: { ctx, sess } (either may be missing)
function ownerParts(owner) {
  const [w, s] = String(owner || '').split('.');
  const ctx = runtimeHost.getWindow(w);
  return { ctx, sess: ctx && s ? ctx.sessions.get(s) || null : null };
}

function newSession(ctx, Manager = TerminalManager) {
  if (!runtimeHost.accepting) throw new Error('application is exiting; new sessions are unavailable');
  const sid = `s${++ctx.sessionCount}`;
  const owner = `${ctx.owner}.${sid}`;
  const manager = new Manager({ runsDir: RUNS_DIR, sessionsDir: path.join(app.getPath('userData'), 'sessions'),
    overrides: OVERRIDES, claims, owner, lessonStore, protectedAppRoots: [REPO_ROOT] });
  const sess = { sid, owner, manager, pending: { lead: '', worker: '' }, attention: { lead: false, worker: false } };
  ctx.sessions.set(sid, sess);
  runtimeHost.registerSession(ctx, sess);
  sess.detachEvents = wireSession(ctx, sess);
  jobs.pump();
  return sess;
}

function createQueueSession(ctx, job) {
  const sid = `q${++ctx.sessionCount}`;
  const owner = `${ctx.owner}.${sid}`;
  const manager = new TerminalManager({ runsDir: RUNS_DIR, sessionsDir: path.join(app.getPath('userData'), 'sessions'), overrides: OVERRIDES, claims, owner, lessonStore });
  const sess = { sid, owner, manager, queueJobId: job.jobId, queueSession: true, pending: { lead: '', worker: '' }, attention: { lead: false, worker: false } };
  ctx.sessions.set(sid, sess);
  runtimeHost.registerSession(ctx, sess);
  sess.detachEvents = wireSession(ctx, sess);
  return sess;
}

// What the page needs to show a session: the manager's state, which session and window it is, and (when it is being switched to)
// what its terminals show right now, taken in the same moment as the switch so no output is drawn twice or lost.
function sessionInfo(ctx, sess, { snapshots = false } = {}) {
  const out = { ...sess.manager.info(), session: sess.sid, owner: sess.owner, window: ctx.owner, windows: liveContexts().length, ...(sess.queueSession ? { sessionKind: 'job-queue', jobId: sess.queueJobId } : {}) };
  if (snapshots) {
    out.snapshots = Object.fromEntries(Object.keys(out.terminals).map(role => [role, sess.manager.snapshot(role)]));
  }
  return out;
}

// A session the window no longer shows and that has nothing going on is closed (its terminals with it). Its conversation is still in
// the list and opens again with the agents' own resume, like any other.
function retire(ctx, sess) {
  if (!sess || ctx.active === sess.sid || busy(sess.manager) || (sess.queueSession && (() => { try { return ['queued', 'dispatching', 'running', 'reconciling'].includes(jobs.get(sess.queueJobId).status); } catch { return false; } })())) return;
  runtimeHost.retire(ctx, sess).catch((e) => log.error('idle session retirement failed', { owner: sess.owner, message: e.message || String(e) }));
}

function showSession(ctx, sess) {
  const from = activeSession(ctx);
  ctx.active = sess.sid;
  sess.pending = { lead: '', worker: '' };          // what it printed so far is in the snapshot
  if (from && from !== sess) retire(ctx, from);
  broadcast('app:changed', {});
  return sessionInfo(ctx, sess, { snapshots: true });
}

function createWindow({ from = null, owner = null, sessions = null, sessionCount = 0, active = null } = {}) {
  owner ||= `w${++windowCount}`;
  const bounds = from && !from.isDestroyed() ? from.getBounds() : null;
  const win = new BrowserWindow({
    width: 1440, height: 900, minWidth: 1000, minHeight: 640,
    ...(bounds ? { x: bounds.x + 32, y: bounds.y + 32, width: bounds.width, height: bounds.height } : {}),
    title: 'AI Orchestra', backgroundColor: '#14171c',
    icon: path.join(__dirname, '..', 'assets', 'icon.png'),
    webPreferences: {
      preload: path.join(__dirname, 'preload.js'),
      contextIsolation: true, nodeIntegration: false, sandbox: true,
      backgroundThrottling: !SMOKE,           // a smoke test's window may be covered: it must still paint what its screenshot shows
    },
  });
  const ctx = { owner, win, sessions: sessions || new Map(), sessionCount, active, flushTimer: null, resyncTimer: null, hidden: false, closing: false };
  // (the manager of the session on screen; what every request of the page is about)
  Object.defineProperty(ctx, 'manager', { get: () => activeSession(ctx).manager });
  runtimeHost.registerWindow(ctx);
  contexts.set(win.webContents.id, ctx);
  if (!ctx.sessions.size) ctx.active = newSession(ctx).sid;
  else {
    if (!ctx.active || !ctx.sessions.has(ctx.active)) ctx.active = ctx.sessions.keys().next().value;
    for (const sess of ctx.sessions.values()) {
      if (typeof sess.detachEvents === 'function') sess.detachEvents();
      sess.detachEvents = wireSession(ctx, sess);
    }
  }
  win.setMenuBarVisibility(false);
  win.webContents.setWindowOpenHandler(() => ({ action: 'deny' }));
  win.webContents.on('will-navigate', (e) => e.preventDefault());
  win.on('focus', () => { lastFocused = ctx; win.flashFrame(false); });
  win.on('restore', () => resyncWindow(ctx));            // un-minimized from the taskbar: the terminals missed their output
  win.on('close', (e) => onClose(ctx, e));
  win.on('closed', () => {
    contexts.delete(ctx.webContentsId);
    const cleanupError = runtimeHost.unregisterWindow(ctx);
    if (cleanupError) log.error('closed window cleanup failed', { owner, message: cleanupError.message || String(cleanupError) });
    if (lastFocused === ctx) lastFocused = null;
    if (!runtimeHost.quitting) {
      // An unexpected destruction must not orphan live managers. Recreate only the display
      // layer, retaining the owner/session ids and reattaching the same listeners/managers.
      createWindow({ owner, sessions: ctx.sessions, sessionCount: ctx.sessionCount, active: ctx.active });
    }
  });
  ctx.webContentsId = win.webContents.id;
  win.loadFile(INDEX);
  lastFocused = ctx;
  log.info('window opened', { window: owner, windows: contexts.size });
  return ctx;
}

// Closing a window hides its display layer. RuntimeHost continues to own its managers until
// an explicit session retirement or the user chooses "退出并停止任务".
function onClose(ctx, e) {
  if (runtimeHost.quitting || ctx.closing) return;
  e.preventDefault();
  if (runtimeHost.hideWindow(ctx)) return;
  if (!ctx.trayFailureNotified) {
    ctx.trayFailureNotified = true;
    dialog.showMessageBox(ctx.win, { type: 'warning', buttons: ['好的'], title: '无法隐藏到托盘', message: '系统托盘不可用，窗口保持打开以便找回运行。请保持此窗口可见，或使用菜单退出并停止任务。' }).catch(() => {});
  }
}

// The window is seen again (restored from the taskbar, shown from the tray): its page redraws the terminals from a snapshot and
// checks the run against the app (a run that ended meanwhile is caught up from its log). Several triggers at once ask once.
function resyncWindow(ctx) {
  if (ctx.resyncTimer || ctx.win.isDestroyed()) return;
  ctx.resyncTimer = setTimeout(() => {
    ctx.resyncTimer = null;
    const sess = activeSession(ctx);
    if (sess && !ctx.win.isDestroyed() && !ctx.win.webContents.isLoadingMainFrame()) send(ctx, 'session:show', { sid: sess.sid, restored: true });
  }, 100);
}

function focusWindow(ctx) {
  if (!ctx || !runtimeHost.showWindow(ctx)) return false;
  lastFocused = ctx;
  return true;
}

function openLastWindow() {
  const ctx = lastFocused && !lastFocused.win.isDestroyed() ? lastFocused : liveContexts()[0];
  if (ctx) return focusWindow(ctx);
  createWindow();
  return true;
}

function openNewWindow(from = lastFocused && !lastFocused.win.isDestroyed() ? lastFocused.win : null) {
  if (!runtimeHost.accepting) return false;
  createWindow({ from });
  return true;
}

function setupTray() {
  if (SMOKE) {
    // The lifecycle smoke uses the same hide/show wiring without leaving a tray icon/process.
    runtimeHost.setBackgroundAvailable(process.env.ORCH_SMOKE_LIFECYCLE === '1');
    return;
  }
  try {
    const icon = nativeImage.createFromPath(path.join(__dirname, '..', 'assets', 'icon.png'));
    if (icon.isEmpty()) throw new Error('tray icon is missing or unreadable');
    tray = new Tray(icon);
    tray.setToolTip('AI Orchestra');
    tray.setContextMenu(Menu.buildFromTemplate(trayMenuTemplate({ openWindow: openLastWindow, newWindow: openNewWindow, quit: () => app.quit() })));
    tray.on('click', openLastWindow);
    runtimeHost.setBackgroundAvailable(true);
  } catch (e) {
    tray = null;
    runtimeHost.setBackgroundAvailable(false);
    log.error('system tray unavailable; windows will remain visible on close', { message: e.message || String(e) });
  }
}

function send(ctx, channel, payload) { if (ctx && !ctx.win.isDestroyed()) ctx.win.webContents.send(channel, payload); }
// Something every window's lists depend on changed (a run started or ended, a conversation was opened or let go somewhere).
function broadcast(channel, payload, except = null) { for (const c of liveContexts()) if (c !== except) send(c, channel, payload); }

// The project a session works on, as a short name for notifications ("[todo-cli] 任务完成") when more than one could be meant.
function sessionLabel(sess) {
  const ws = sess.manager.roles && sess.manager.roles.workspace;
  return ws ? path.basename(ws) : '';
}

// What a session on screen shows is sent to the page with its session id (a page that has just switched drops the old one's);
// a session in the background only tells the lists when something changes that they show (running, waiting for you, finished).
const LIST_EVENTS = new Set(['run_started', 'run_resumed', 'run_finished', 'awaiting_confirmation', 'awaiting_answer', 'person_answered', 'executor_started', 'task_rejected', 'resume_refused', 'run_held']);
LIST_EVENTS.add('strategy_proposals');
LIST_EVENTS.add('strategy_selected');
function wireSession(ctx, sess) {
  const { manager, sid } = sess;
  // The page keeps the state of the conversation it shows even while its window is minimized or in the tray (a minimized window is
  // not "visible"): what the run does reaches it all the time. Only the terminals' raw output waits for the window to be seen again,
  // and is then redrawn from a snapshot (resyncWindow).
  const current = () => ctx.active === sid;
  const shown = () => current() && !ctx.hidden && ctx.win.isVisible();
  const handlers = [];
  const on = (name, fn) => {
    const handler = (...args) => {
      const result = fn(...args);
      if (name === 'event' && args[0]?.type === 'run_finished' && manager.trackRunHandoff) manager.trackRunHandoff(result);
      return result;
    };
    manager.on(name, handler); handlers.push([name, handler]);
  };
  // Terminal output arrives in many tiny chunks; hand them to the page a frame at a time.
  on('term-data', ({ role, data }) => {
    if (!shown()) return;
    queueTerminalOutput(ctx, sess, role, data, send);
  });
  on('worker-state', workers => {
    if (current()) send(ctx, 'term:workers', { workers, sid });
  });
  on('term-state', (s) => {
    if (current()) send(ctx, 'term:state', { ...s, sid });
    if (Object.hasOwn(manager.info().terminals, s.role) && Boolean(s.attention) !== Boolean(sess.attention[s.role])) {
      sess.attention[s.role] = Boolean(s.attention);
      notify(ctx, sess, { kind: 'attention', role: s.role, on: sess.attention[s.role] });
      broadcast('app:changed', {}, shown() ? ctx : null);                  // the list marks a conversation that waits for you
    }
  });
  on('event', (ev) => {
    let receiptHandoff = null;
    if (current()) send(ctx, 'run:event', { ...ev, sid });
    if (ev.type === 'run_finished') receiptHandoff = jobs.receipt(ev.run_id || ev.runId || (manager.conductor && manager.conductor.runId) || manager.lastRunId, ev).catch((e) => log.error('job receipt could not be saved', { message: e.message || String(e) }));
    if (ev.live) return;                                                 // running figures: for the screen only
    notify(ctx, sess, { kind: 'event', ev });
    const d = describeEvent(ev);
    if (d) log[d[0]](d[1], { ...d[2], window: ctx.owner, session: sid });
    if (LIST_EVENTS.has(ev.type)) broadcast('app:changed', {}, shown() ? ctx : null);
    return receiptHandoff;
  });
  // (the screen itself is in the run log and the session's exit.json; this line says only that it happened)
  on('terminal-exit', (x) => log.warn('terminal exited unexpectedly', { ...x, window: ctx.owner, session: sid }));
  on('terminal-trust-failed', (x) => log.warn('could not answer the folder-trust question', { role: x.role, engine: x.engine, message: x.message, interrupted: x.interrupted, window: ctx.owner, session: sid }));
  on('run-exit', (info) => {
      const endedRunId = info && info.runId || manager.lastRunId;
      if (runtimeHost.accepting && endedRunId && capabilities) capabilities.autoAnalyse(endedRunId).then(() => broadcast('app:changed', { capabilities: true })).catch((e) => {
        const message = e.message || String(e); log.warn('automatic run analysis could not be saved', { runId: endedRunId, message });
        broadcast('capability:notice', { runId: endedRunId, message: `运行分析未完成：${message}` });
      });
      else if (runtimeHost.accepting && endedRunId && capabilityInitError) broadcast('capability:notice', { runId: endedRunId, message: `运行分析不可用：${capabilityInitError}` });
      if (runtimeHost.accepting) jobs.pump();
      if (sess.queueSession) {
        const live = queueLaunches.get(sess.queueJobId);
        if (live && live.manager === manager) queueLaunches.delete(sess.queueJobId);
        let state = null; try { state = jobs.get(sess.queueJobId).status; } catch { /* storage failure keeps the session */ }
        if (['succeeded', 'failed', 'cancelled', 'waiting_quota', 'waiting_auth'].includes(state) && ctx.active !== sid) {
          runtimeHost.retire(ctx, sess).then((retired) => { if (retired && queueSessions.get(sess.queueJobId) === sess) queueSessions.delete(sess.queueJobId); }).catch((e) => log.error('queue session cleanup failed', { owner: sess.owner, message: e.message || String(e) }));
        }
      }
    if (current()) send(ctx, 'run:exit', { ...(info || {}), sid }); broadcast('app:changed', {}, current() ? ctx : null);
  });
  return () => { for (const [name, fn] of handlers.splice(0)) manager.off(name, fn); };
}

// A run can take a long time: say when something needs a person or a run ends, if you are not looking at it (the window is in the
// background, or the conversation is not the one on screen). Clicking the notification shows that conversation.
function notify(ctx, sess, item) {
  const several = contexts.size > 1 || ctx.sessions.size > 1;
  const n = notificationFor(item, { where: several ? sessionLabel(sess) : '' });
  const win = ctx.win;
  if (!n || SMOKE || win.isDestroyed()) return;
  if (win.isFocused() && ctx.active === sess.sid) return;
  if (!win.isFocused()) win.flashFrame(true);
  if (Notification.isSupported()) {
    const toast = new Notification({ title: n.title, body: n.body, silent: false });
    toast.on('click', () => { focusWindow(ctx); if (ctx.active !== sess.sid && ctx.sessions.has(sess.sid)) send(ctx, 'session:show', { sid: sess.sid }); });
    toast.show();
  }
}

// ---- requests from the pages ---------------------------------------------------------------------
// Only our own page may drive the app, and each page drives only its own window's terminals and run.
function contextOf(event) {
  const url = event.senderFrame && event.senderFrame.url;
  if (!isIndexUrl(url)) throw new Error('untrusted sender');
  const ctx = contexts.get(event.sender.id);
  if (!ctx) throw new Error('unknown window');
  return ctx;
}

function handle(channel, fn) {
  ipcMain.handle(channel, (event, ...args) => fn(contextOf(event), ...args));
}

// { ok, value } | { ok: false, error, code?, owner? }: a refusal because another window has the thing says which window, so the
// page can offer to switch to it.
const guard = (fn) => async (...args) => {
  try { return { ok: true, value: await fn(...args) }; } catch (e) {
    log.warn('request refused or failed', { error: e && e.message });
    return { ok: false, error: e && e.message, ...(e && e.code === 'elsewhere' ? { code: 'elsewhere', owner: e.owner } : {}), ...(e && e.code === 'env_pipes' ? { code: 'env_pipes', elevatedSetup: e.elevatedSetup || 'missing' } : {}) };
  }
};
// the terminals and runs of other windows changed what this window's lists show
const changed = (ctx) => (value) => { broadcast('app:changed', {}, ctx); return value; };

handle('terminals:start', guard((ctx, cfg) => { if (!runtimeHost.accepting) throw new Error('application is exiting'); return ctx.manager.startTerminals(cfg).then(changed(ctx)); }));
handle('terminals:close', (ctx) => { ctx.manager.closeTerminals(); broadcast('app:changed', {}, ctx); return true; });
handle('terminals:ready', (ctx, role) => { ctx.manager.forceReady(String(role)); return true; });
handle('run:start', guard((ctx, cfg) => { if (!runtimeHost.accepting) throw new Error('application is exiting'); if (activeSession(ctx).queueSession) throw new Error('this is a queue-owned session; add a Job through the queue instead'); return ctx.manager.startRun(cfg); }));
handle('jobs:list', guard((ctx) => jobs.list().map((job) => {
  const sess = queueSessions.get(job.jobId);
  const liveSession = sess && runtimeHost.sessions.has(sess.owner) ? sess : null;
  return { ...job, session: liveSession ? liveSession.sid : null, sessionOwner: liveSession ? liveSession.owner : null, sessionKind: liveSession ? 'job-queue' : null };
})));
// The run settings a queued Job keeps (the same ones a run started from the window uses).
const JOB_FIELDS = ['goal', 'verify', 'verifyChecks', 'verifyTimeoutSec', 'hideVerify', 'maxRounds', 'maxFailures', 'confirm', 'maxTokensK', 'maxStagnation', 'leadTimeoutSec', 'workerTimeoutSec', 'autonomy', 'mode', 'scope', 'autoChecks', 'multiWorkerEnabled', 'maxWorkers', 'strategyEnabled'];
handle('jobs:enqueue', guard((ctx, cfg, requestId) => {
  if (!runtimeHost.accepting) throw new Error('application is exiting');
  if (!cfg || typeof cfg !== 'object' || Array.isArray(cfg)) throw new Error('job config must be an object');
  const sess = activeSession(ctx);
  const terminals = sess.manager.validateTerminals(cfg);
  normalizeRunOptions(cfg);
  const clean = { workspace: terminals.workspace, lead: terminals.lead, worker: terminals.worker };
  for (const key of JOB_FIELDS) if (Object.prototype.hasOwnProperty.call(cfg, key)) clean[key] = cfg[key];
  return jobs.enqueue(clean, String(requestId || ''));
}));
handle('jobs:pause', guard((ctx, id) => jobs.pause(String(id))));
handle('jobs:cancel', guard((ctx, id) => jobs.cancel(String(id))));
handle('jobs:reconcile', guard((ctx, id) => jobs.reconcile(String(id))));
handle('jobs:retry', guard((ctx, id) => jobs.retry(String(id))));
handle('jobs:dismiss', guard((ctx, id) => jobs.dismiss(String(id))));
handle('capabilities:list', guard(() => ({ manifests: capabilityStore().registry.list(), autoAnalysis: capabilityStore().autoEnabled() })));
handle('capabilities:runs', guard(() => capabilityStore().listRuns()));
handle('capabilities:analyse', guard((ctx, runId, requestId) => capabilityStore().analyse({ runId: String(runId) }, String(requestId || ''), { id: CAPABILITY.id, version: 1 })));
handle('capabilities:get', guard((ctx, requestId) => capabilityStore().get(String(requestId || ''))));
handle('capabilities:auto', guard((ctx, enabled) => { const value = capabilityStore().setAutoAnalysis(enabled); broadcast('app:changed', { capabilities: true }); return value; }));
handle('capabilities:enqueue-finding', guard((ctx, payload) => {
  if (!runtimeHost.accepting) throw new Error('application is exiting');
  if (!payload || typeof payload !== 'object' || Array.isArray(payload)) throw new Error('invalid finding task request');
  if (Object.keys(payload).some((key) => !['requestId', 'capabilityRequestId', 'runId', 'findingId', 'config'].includes(key))) throw new Error('unknown finding task field');
  const cfg = payload.config, sess = activeSession(ctx);
  if (!cfg || typeof cfg !== 'object' || Array.isArray(cfg)) throw new Error('job config must be an object');
  const terminals = sess.manager.validateTerminals(cfg); normalizeRunOptions(cfg);
  const clean = { workspace: terminals.workspace, lead: terminals.lead, worker: terminals.worker };
  for (const key of JOB_FIELDS) if (Object.prototype.hasOwnProperty.call(cfg, key)) clean[key] = cfg[key];
  return capabilityStore().enqueueFinding({ requestId: String(payload.requestId || ''), capabilityRequestId: String(payload.capabilityRequestId || ''), runId: String(payload.runId || ''), findingId: String(payload.findingId || ''), config: clean });
}));
handle('run:stop', (ctx) => activeSession(ctx).queueSession ? jobs.cancel(activeSession(ctx).queueJobId) : ctx.manager.stopGraceful());
handle('run:kill', (ctx) => { if (activeSession(ctx).queueSession) throw new Error('cancel this queued Job from the queue list'); return ctx.manager.kill(); });
handle('run:diff', guard((ctx, id) => ctx.manager.runDiff(String(id))));
handle('run:undo', guard((ctx, id) => ctx.manager.undoRun(String(id))));
handle('run:interrupted', (ctx) => ctx.manager.interruptedRuns());
handle('run:resumeCheck', guard((ctx, id) => ctx.manager.resumeCheck(String(id))));
handle('run:manual', guard((ctx, id, role, action, requestId) => ctx.manager.manualControl(String(id), String(role), String(action), String(requestId || ''))));
handle('run:strategy', guard((ctx, input) => ctx.manager.selectStrategy(input)));
handle('run:extend-rounds', guard((ctx, id, extra) => ctx.manager.extendRounds(String(id), extra)));
handle('run:orchestration', guard((ctx, id, action, pauseId, revision) =>
  ctx.manager.orchestrationControl(String(id), String(action), String(pauseId || ''), revision)));
handle('run:resume', guard((ctx, id, opts) => { if (!runtimeHost.accepting) throw new Error('application is exiting'); if (activeSession(ctx).queueSession) throw new Error('a queue-owned session cannot resume an unrelated Run'); return ctx.manager.resumeRun(String(id), { extraRounds: Number(opts && opts.extraRounds) || 0, roles: resumeRoles(opts && opts.roles) }); }));
handle('run:hold-quota-wait', guard((ctx) => ctx.manager.holdQuotaWait()));
// the roles a held run continues with (validated again in TerminalManager.resumeRun): only plain strings pass the window boundary
function resumeRoles(roles) {
  if (!roles || typeof roles !== 'object') return null;
  const out = {};
  for (const role of ['lead', 'worker']) {
    const r = roles[role];
    if (r && typeof r === 'object') out[role] = Object.fromEntries(['engine', 'model', 'effort', 'speed'].map((k) => [k, typeof r[k] === 'string' ? r[k].slice(0, 200) : '']));
  }
  return Object.keys(out).length ? out : null;
}
handle('run:discard', guard((ctx, id) => ctx.manager.discardRun(String(id))));
// the whole run's patch, uncut, into a file you choose
handle('run:exportDiff', guard(async (ctx, id) => {
  const runId = String(id);
  const text = await ctx.manager.fullDiff(runId);
  if (!text) throw new Error('这次运行没有改动任何文件');
  const r = await dialog.showSaveDialog(ctx.win, { title: '导出整次运行的改动', defaultPath: path.join(app.getPath('downloads'), `orchestra-${runId}.patch`), filters: [{ name: 'Patch', extensions: ['patch', 'diff'] }] });
  if (r.canceled || !r.filePath) return null;
  fs.writeFileSync(r.filePath, text, 'utf8');
  return r.filePath;
}));
// a changed file, shown in the file manager. Never opened with its program: a file an agent wrote could be a script.
handle('run:revealFile', guard(async (ctx, id, rel) => {
  shell.showItemInFolder(await ctx.manager.changedFilePath(String(id), String(rel)));
  return true;
}));
handle('report:get', guard((ctx, id) => ctx.manager.report(String(id))));
handle('report:exportFacts', guard(async (ctx, id) => {
  const runId = String(id), body = ctx.manager.exportReportFacts(runId);
  const result = await dialog.showSaveDialog(ctx.win, { title: '导出双报告与公开事实', defaultPath: `orchestra-${runId}-reports.json`, filters: [{ name: 'JSON', extensions: ['json'] }] });
  if (result.canceled || !result.filePath) return null;
  fs.writeFileSync(result.filePath, body, 'utf8');
  return result.filePath;
}));
// opens the report, a verify output, or the run's folder with the program Windows uses for it; only files of that run (see runFile)
handle('report:open', guard(async (ctx, id, what) => {
  const target = ctx.manager.runFile(String(id), what === 'file' ? 'report.md' : String(what));
  const err = await shell.openPath(target);
  if (err) throw new Error(err);
  return true;
}));
// the person chose Codex's elevated sandbox for the worker in this folder (one administrator prompt when not set up yet)
handle('env:elevated-sandbox', guard((ctx, workspace) => ctx.manager.enableElevatedSandbox(workspace)));
handle('env:check', guard(() => (SMOKE ? { items: [], ok: true, checkedAt: new Date().toISOString() } : selfCheck())));
handle('diagnostics:get', guard(() => diagnostics.collect()));
handle('diagnostics:export', guard(async (ctx) => {
  const snapshot = diagnostics.collect();
  const r = await dialog.showSaveDialog(ctx.win, { title: '导出系统诊断', defaultPath: path.join(app.getPath('downloads'), `orchestra-diagnostics-${Date.now()}.json`), filters: [{ name: 'JSON', extensions: ['json'] }] });
  if (r.canceled || !r.filePath) return null;
  return exportDiagnostics(r.filePath, snapshot);
}));
// Opens the project's public feedback page in the browser. Nothing about this computer is added to the address.
handle('feedback:open', guard(async () => { await shell.openExternal(FEEDBACK_URL); return true; }));
handle('workspace:status', (ctx, ws) => ctx.manager.workspaceStatus(typeof ws === 'string' ? ws : ''));
// the files and folders of a workspace for the input's @ picker and folder list (read-only, see workspace-files.js)
handle('workspace:entries', (ctx, ws, query, dirsOnly) => workspaceFiles.search(typeof ws === 'string' ? ws : '', typeof query === 'string' ? query : '', { dirsOnly: dirsOnly === true }));
handle('run:respond', (ctx, approve, feedback) => ctx.manager.respond(Boolean(approve), typeof feedback === 'string' ? feedback.slice(0, 4000) : ''));
handle('run:workspaceChange', (ctx, id, changeId, choice) => ctx.manager.resolveWorkspaceChange(String(id), String(changeId), choice));
handle('run:answer', (ctx, text) => ctx.manager.answer(typeof text === 'string' ? text.slice(0, 4000) : ''));
// a note for the lead of the run going on screen; the answer to a dialog in one of its terminals, picked in the window
handle('run:note', guard((ctx, text) => ctx.manager.addNote(typeof text === 'string' ? text : '')));
handle('run:scope', guard((ctx, folders) => ctx.manager.changeScope(Array.isArray(folders) ? folders.filter((f) => typeof f === 'string').slice(0, 40) : [])));
handle('side:ask', guard((ctx, text) => ctx.manager.askSide(typeof text === 'string' ? text : '')));
handle('term:answer', guard((ctx, role, choice) => ctx.manager.answerDialog(String(role), choice)));
// another conversation next to the one(s) going, and switching between the conversations of this window
handle('session:new', (ctx) => { if (!runtimeHost.accepting) throw new Error('application is exiting'); return showSession(ctx, newSession(ctx)); });
handle('session:switch', guard((ctx, sid) => {
  const sess = ctx.sessions.get(String(sid));
  if (!sess) throw new Error('这个对话已经关闭了');
  return showSession(ctx, sess);
}));
handle('term:input', (ctx, role, data, origin) => ctx.manager.write(String(role), data, origin === 'terminal' ? 'terminal' : 'person'));
handle('term:resize', (ctx, role, cols, rows) => ctx.manager.resize(String(role), cols, rows));
handle('term:snapshot', (ctx, role) => ctx.manager.snapshot(String(role)));
handle('app:info', (ctx) => ({ runsDir: RUNS_DIR, ...sessionInfo(ctx, activeSession(ctx)) }));
handle('app:newWindow', (ctx) => openNewWindow(ctx.win));
handle('app:quit', () => { app.quit(); return true; });
// show the conversation that has something (a conversation open, a run going in a workspace): its window comes forward and shows it
handle('app:focusWindow', (ctx, owner) => {
  const { ctx: target, sess } = ownerParts(owner);
  if (!target) return false;
  if (target !== ctx && !focusWindow(target)) return false;
  if (sess && target.active !== sess.sid) send(target, 'session:show', { sid: sess.sid });
  return true;
});
handle('catalog:list', () => (SMOKE ? { claude: [], codex: [] } : listCatalog()));
handle('history:list', () => listRuns(RUNS_DIR));
// what each project folder and each conversation has cost at API prices (the settings show it)
handle('cost:summary', guard(() => costSummary(RUNS_DIR)));
// multi-Worker copies, worktrees and orchestra/<run>/* branches of ended runs (lane-cleanup.js); only on the person's click
const laneBusy = (id) => claims.holder(runKey(id)) !== null;
const laneSummary = ({ runs, kept, bytes, files, branches }) => ({ runs: runs.length, kept: kept.length, bytes, files, branches });
handle('lanes:scan', guard(async () => laneSummary(await scanLanes(RUNS_DIR, { busy: laneBusy }))));
handle('lanes:clean', guard(async () => {
  const result = await cleanLanes(RUNS_DIR, { busy: laneBusy });
  log.info('lane data cleaned', { runs: result.cleaned.length, failed: result.failed.length, bytes: result.bytes, branches: result.branches });
  return result;
}));
handle('lessons:list', guard((_ctx, workspace) => lessons().list({ workspace: typeof workspace === 'string' ? workspace.slice(0, 4096) : undefined })));
handle('lessons:validation-runs', guard((_ctx, id) => lessons().validationRuns(String(id))));
handle('lessons:validate', guard((_ctx, id, runId) => lessons().validateCandidate(String(id), String(runId))));
handle('lessons:activate', guard((_ctx, id) => lessons().activate(String(id))));
handle('lessons:revoke', guard((_ctx, id) => lessons().revoke(String(id))));
handle('lessons:source', guard((_ctx, id, which, offset) => lessons().readSource(String(id), which === 'validation' ? 'validation' : 'source', { offset: Number(offset) || 0, limit: 20000 })));
handle('lessons:event-source', guard((_ctx, runId, seq, offset) => lessons().readEventSource(String(runId), Number(seq), { offset: Number(offset) || 0, limit: 20000 })));
// A folder as the filesystem spells it (older runs recorded it lower-cased); a folder that is gone keeps its recorded spelling.
const spelled = (p) => { if (typeof p !== 'string' || !p) return p; try { return realFolder(p); } catch { return p; } };
// opts: { limit, offset, query }. Each conversation says whether it is open in this window, in another one, or running somewhere.
handle('threads:list', (ctx, opts) => {
  const o = opts && typeof opts === 'object' ? opts : {};
  const limit = Math.min(500, Math.max(1, Math.round(Number(o.limit) || 60)));
  const offset = Math.max(0, Math.round(Number(o.offset) || 0));
  const query = typeof o.query === 'string' ? o.query.slice(0, 200) : '';
  const workspace = typeof o.workspace === 'string' ? o.workspace.slice(0, 4096) : typeof o.project === 'string' ? o.project.slice(0, 4096) : undefined;
  const live = { runs: new Set(claims.list('run:').map((x) => x.id)) };
  const here = activeSession(ctx).owner;
  // here: the conversation on screen; background: another conversation of this window; elsewhere: another window
  const where = (h) => (h === null ? null : h === here ? 'here' : ownerParts(h).ctx === ctx ? 'background' : 'elsewhere');
  const items = listThreads(RUNS_DIR, { limit: limit + 1, offset, query, live, ...(workspace ? { workspace } : {}) }).map((t) => {
    const holder = claims.holder(threadKey(t.id));
    const runner = claims.holder(runKey(t.latestRunId));
    const at = runner !== null ? runner : holder;
    const parts = ownerParts(at);
    return {
      ...t, workspace: spelled(t.workspace), openIn: where(holder), runningIn: where(runner), owner: at !== null && at !== here ? at : null,
      session: parts.sess && parts.ctx === ctx ? parts.sess.sid : null, needsYou: Boolean(parts.sess && parts.sess.manager.needsYou()),
    };
  });
  return { items: items.slice(0, limit), more: items.length > limit };
});
// the settings a past run had (workspace, roles, limits), so a conversation can be carried on with the same team
handle('threads:settings', guard((ctx, id) => runSettings(RUNS_DIR, id)));
// Deleting a conversation moves its runs to runs/.trash/ (run-trash.js). Refused while one of its runs goes on or while another
// window holds it; an idle conversation kept in the background of a window is closed first. The page lets go of the one on screen.
handle('threads:delete', guard(async (ctx, id) => {
  const threadId = String(id || '').slice(0, 200);
  const runs = threadId ? runsForThread(RUNS_DIR, threadId) : [];
  if (!runs.length) throw new Error('找不到这个对话（可能已经删除）');
  if (runs.some((r) => claims.holder(runKey(r.id)) !== null)) throw new Error('这个对话正在运行：先停止它，再删除');
  const holder = claims.holder(threadKey(threadId));
  if (holder !== null) {
    const { ctx: at, sess } = ownerParts(holder);
    if (!sess || at !== ctx) throw new Error('这个对话在另一个窗口里打开着：先在那里关掉它，再删除');
    if (busy(sess.manager)) throw new Error('这个对话正在运行：先停止它，再删除');
    if (ctx.active === sess.sid) throw new Error('先离开这个对话，再删除它');
    if (!(await runtimeHost.retire(ctx, sess))) throw new Error('没能关闭这个对话的终端，稍后再试');
  }
  const result = trashRuns(RUNS_DIR, runs.map((r) => r.id));
  log.info('conversation moved to trash', { thread: threadId, moved: result.moved.length, failed: result.failed.length });
  broadcast('app:changed', {});
  if (result.failed.length) throw new Error(`有 ${result.failed.length} 条运行记录没能移走（文件可能正被占用）：${result.failed.map((f) => `${f.id} ${f.error}`).join('；')}`);
  return { moved: result.moved.length };
}));
// the run's requirement ledger changed by the person (a trusted UI operation; the lead is told with its next message)
handle('requirements:edit', guard((ctx, op) => ctx.manager.editRequirement(op)));
handle('run:stop-worker', guard((ctx, input) => ctx.manager.stopWorker(input)));
handle('history:load', (ctx, id) => loadRun(RUNS_DIR, id));
handle('history:source', guard((_ctx, id, sourceId, offset, hash) => readEvidenceSource(RUNS_DIR, id, sourceId, offset, hash)));
handle('observations:list', guard(() => observationStore.list()));
handle('observations:action', guard((_ctx, input) => observationAction(observationStore, input)));
handle('selfdev:prepare', guard((ctx, input) => {
  if (!runtimeHost.accepting || claims.list('run:').length) throw new Error('请先结束现有运行，再准备完整自开发备份');
  const sourceObservation = input?.sourceObservation;
  if (sourceObservation) {
    observationStore.current(sourceObservation.fingerprint, sourceObservation.basisHash, sourceObservation.revision);
  }
  return selfDevelopmentService.prepare(input, ctx.owner);
}));
handle('selfdev:start', guard((ctx, input) => {
  if (!runtimeHost.accepting || claims.list('run:').length) throw new Error('请先结束现有运行');
  return selfDevelopmentService.approve(input?.authorizationId, ctx.owner, input?.manifestHash, Manager => {
    const sess = newSession(ctx, Manager);
    showSession(ctx, sess);
    send(ctx, 'session:show', { sid: sess.sid });
    return sess.manager;
  }, input?.config);
}));
handle('selfdev:verify', guard((ctx, id) => {
  if (claims.list('run:').length) throw new Error('请先结束现有运行，再核验候选与回退');
  return selfDevelopmentService.verify(String(id), ctx.owner);
}));
handle('dialog:folder', async (ctx) => {
  const r = await dialog.showOpenDialog(ctx.win, { properties: ['openDirectory', 'createDirectory'] });
  return r.canceled ? null : spelled(r.filePaths[0]);
});

// One process only (it owns every terminal and the claims between windows). Launching again (double click, hotkey) brings the
// last window forward; `--new-window` (the taskbar's jump list, or Ctrl+Shift+N inside the app) opens another one. Smoke tests
// skip the lock.
if (!SMOKE && !app.requestSingleInstanceLock()) {
  app.quit();
} else {
  app.on('second-instance', (_e, argv) => {
    if (!runtimeHost.accepting) return;
    if (Array.isArray(argv) && argv.includes('--new-window')) { openNewWindow(); return; }
    openLastWindow();
  });
  app.on('activate', openLastWindow);
  app.whenReady().then(() => {
    // The page needs the clipboard (copy / paste in the terminals) and nothing else: no camera, microphone, location, ...
    const allowed = (permission) => permission === 'clipboard-read' || permission === 'clipboard-sanitized-write';
    session.defaultSession.setPermissionRequestHandler((_wc, permission, callback) => callback(allowed(permission)));
    session.defaultSession.setPermissionCheckHandler((_wc, permission) => allowed(permission));
    log.info('app started', { version: app.getVersion(), electron: process.versions.electron });
    setupTray();
    if (process.platform === 'win32' && !SMOKE) {
      try {
        const args = (app.isPackaged ? '' : `"${app.getAppPath()}" `) + '--new-window';
        app.setUserTasks([{ program: process.execPath, arguments: args, iconPath: process.execPath, iconIndex: 0, title: '新窗口', description: '再打开一个 AI Orchestra 窗口' }]);
      } catch { /* the jump list is a convenience */ }
    }
    const first = createWindow();
    if (SMOKE) require('./smoke').run({ win: first.win, manager: first.manager, RUNS_DIR, runtimeHost, capabilities, ctx: first });
  });
}
// The tray remains available even with no visible windows. Smoke mode remains self-terminating.
app.on('window-all-closed', () => { if (SMOKE) app.quit(); });
// Quit in order: stop accepting new work, close every process tree, clean claims/listeners/timers,
// then quit once so Electron releases its single-instance lock.
app.on('before-quit', createBeforeQuitHandler({
  runtimeHost,
  quit: () => app.quit(),
  afterShutdown: () => { if (!SMOKE) armWatchdog(); },
  onFailure: (errors) => {
    for (const error of errors) log.error('runtime shutdown incomplete; keeping app open', { message: error.message || String(error) });
    const ctx = liveContexts()[0] || (openLastWindow(), liveContexts()[0]);
    if (ctx) focusWindow(ctx);
    const options = {
      type: 'error', buttons: ['好的'], title: '无法安全退出',
      message: '部分终端尚未确认退出，AI Orchestra 会继续运行以保留任务占用状态。请稍后重试退出。',
    };
    const notice = ctx && !ctx.win.isDestroyed() ? dialog.showMessageBox(ctx.win, options) : dialog.showMessageBox(options);
    Promise.resolve(notice).catch((error) => log.error('could not display shutdown failure', { message: error.message || String(error) }));
  },
}));
