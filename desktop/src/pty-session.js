'use strict';
// One interactive agent (a real `claude` or `codex` TUI) running in a pseudo-terminal.
// You can type into it like any terminal; the app can also send it a message and wait for the turn to finish.
//
// State: starting -> ready (-> busy -> idle)* -> exited
// Events: 'data' (raw terminal output) | 'state' | 'observed' (settings the agent reports it is really using)
//         | 'audit' | 'exit'
const { EventEmitter } = require('node:events');
const { spawn } = require('node:child_process');
const fs = require('node:fs');
const path = require('node:path');
const pty = require('@lydell/node-pty');
const { Terminal } = require('@xterm/headless');
const { ClaudeWatcher, CodexWatcher, AgyWatcher, TranscriptStats, AgyTranscriptStats } = require('./watchers');
const { codexIdOfFile, codexTotalsInFile } = require('./agent-sessions');
const { restrictAssignment } = require('./assignment-policy');
const { emptyUsage, asUsage, subUsage } = require('./usage');
const { CodexRpc, transportError } = require('./codex-rpc');
const { modelMatches } = require('./hooks/agy-hook');
const { ProcessTreeMonitor } = require('./process-tree');
const { pinProcessAsync: pinProcess, terminateOwned, terminateTurnChildren } = require('./owned-process');

// What a reopened Codex conversation had already used (its watcher prices only what comes after, so the cost part is zero).
function codexBase(file) {
  const t = codexTotalsInFile(file);
  if (!t) return { fresh: 0, cost: 0, detail: emptyUsage() };
  const input = Math.max(0, t.input - t.cached);
  return { fresh: input + t.output, cost: 0, detail: { ...emptyUsage(), input, cacheRead: t.cached, output: t.output, reasoning: t.reasoning } };
}

const BUFFER_LIMIT = 256 * 1024;
const CONNECT_RETRIES = 2;                                        // new ConPTY connections when one failed before the CLI started
const HARD_FACTOR = 4;               // a busy turn may run this many times its idle limit before it is cut off (see armTurnTimer)
const ENGINE_NAME = { claude: 'Claude Code', codex: 'Codex', agy: 'Antigravity CLI' };
// Engines whose hooks report that a message arrived (and whether it carries the app's marker): Claude's UserPromptSubmit, agy's
// SessionStart / PreInvocation (each carries the person's last input).
const PROMPT_HOOK = new Set(['claude', 'agy']);
const INBOX = '.orchestra';          // app-owned folder in the workspace; kept out of git, off limits to the worker
const NOT_TYPED_RETRY_MS = 1500;     // after a line that never showed up was taken back, wait this long before typing it again
const ESC = '\x1b';
const DA1_QUERY = /\x1b\[0?c/g;                                 // "what terminal are you?" (primary device attributes)
const DA1_REPLIES = /^(?:\x1b\[\?[\d;]*c)+$/;                     // only answers to it, nothing typed
// What a dialog (trust, permission, update...) puts on the screen. While one is showing, nothing may be typed: Enter there
// would answer it. A false alarm only waits; a miss would answer a dialog by accident, so the patterns are broad, but they
// must show up together at the bottom of the screen (see dialogOnScreen).
const DIALOG_LINES = 22;
const CLEAR_LOOKS = 3;                                           // looks 300 ms apart without a dialog before anything is typed
const TRUST = /Trust this folder|Do you trust the|Yes, I trust this folder|Trust and continue/i;
const ENTER_TO_CONTINUE = /Press enter to continue/i;
const HINT_LINES = 2;                                            // the hint is the last line (allowing for one footer line below it)
const MENU_OPTION = /^\s*[›❯>]\s*\d+\.\s+\S/m;                  // the SELECTED option of a numbered menu carries the cursor glyph
const CONFIRM_HINT = /(?:enter|esc)\s+(?:to\s+)?(?:confirm|continue|quit|cancel|select|submit)|Esc to cancel|tab to amend/i;
const cancelled = () => Object.assign(new Error('turn aborted: cancelled before the message was sent'), { code: 'aborted', why: 'aborted' });
// a wait that ends early (with the "cancelled" error) when the signal fires
const sleep = (ms, signal) => new Promise((resolve, reject) => {
  if (signal && signal.aborted) { reject(cancelled()); return; }
  const timer = setTimeout(() => { if (signal) signal.removeEventListener('abort', onAbort); resolve(); }, ms);
  const onAbort = () => { clearTimeout(timer); reject(cancelled()); };
  if (signal) signal.addEventListener('abort', onAbort, { once: true });
});

const dialogOnScreen = (text) => {
  // Only the bottom of the screen counts: that is where dialogs are drawn. What an agent wrote earlier in the conversation stays
  // on screen above, and must never be mistaken for a dialog ("1. Yes ..." in a numbered list, "Do you want to proceed?" in a reply).
  const lines = String(text).split('\n').filter((l) => l.trim());
  const tail = lines.slice(-DIALOG_LINES).join('\n');
  const bottom = lines.slice(-HINT_LINES).join('\n');           // a dialog's "enter / esc" hint is its last line
  if (ENTER_TO_CONTINUE.test(bottom)) return true;
  // every real dialog has BOTH a question or choice and its hint line; words alone (an agent talking) are not enough
  return (TRUST.test(tail) || MENU_OPTION.test(tail)) && CONFIRM_HINT.test(bottom);
};

// What the dialog on the screen asks, so the window can offer its choices as buttons: { question, options: [{ n, label }], selected,
// hint, canEsc } or null when no dialog is showing. `selected` is the option carrying the cursor glyph (null when none can be seen).
// The menu is the LAST run of numbered lines 1..n at the bottom; a box frame around it (Claude Code draws one) is ignored.
const FRAME = /^[\s│┃|╭╮╰╯─━┌┐└┘]+|[\s│┃|╭╮╰╯─━┌┐└┘]+$/g;
const OPTION_LINE = /^([›❯>]\s*)?(\d{1,2})\.\s+(\S.*)$/;
// Recent Claude versions omit the numbers and put the negative answer first. Do not fall back to a bare Enter there.
const TRUST_OPTION = /^([›❯>]\s*)?(No,?\s+exit|Yes,?\s+I trust this folder\.?|Trust and continue|Quit)$/i;
const TRUST_YES = /^(?:Yes,?\s+I trust this folder\.?|Trust and continue)$/i;
function parseDialog(text) {
  if (!dialogOnScreen(text)) return null;
  const lines = String(text).split('\n').map((l) => l.replace(FRAME, '')).filter((l) => l.trim()).slice(-DIALOG_LINES);
  const found = [];
  lines.forEach((l, i) => { const m = OPTION_LINE.exec(l.trim()); if (m) found.push({ i, n: Number(m[2]), label: m[3].trim(), sel: Boolean(m[1]) }); });
  // from the last numbered line upwards: n, n-1 ... 1, with at most two wrapped lines between two options
  let options = [];
  for (let k = found.length - 1; k >= 0; k--) {
    const o = found[k];
    const next = options[0];
    if (next && (o.n !== next.n - 1 || next.i - o.i > 3)) break;
    if (!next && k !== found.length - 1) break;
    options.unshift(o);
    if (o.n === 1) break;
  }
  if (!options.length || options[0].n !== 1) options = [];
  if (!options.length && TRUST.test(lines.join('\n'))) {
    const trust = [];
    lines.forEach((l, i) => { const m = TRUST_OPTION.exec(l.trim()); if (m) trust.push({ i, n: trust.length + 1, label: m[2], sel: Boolean(m[1]) }); });
    if (trust.length === 2 && trust[1].i - trust[0].i === 1 && trust[1].i >= lines.length - 4) options = trust;
  }
  const hint = lines[lines.length - 1].trim();
  const top = options.length ? options[0].i : lines.length - 1;
  // the question: the few lines above the menu, from the dialog's top rule on (what the agent wrote before it is not part of it)
  let from = Math.max(0, top - 6);
  for (let i = top - 1; i >= from; i--) if (/^[─━═-]{3,}$/.test(lines[i].trim())) { from = i + 1; break; }
  // Claude's recorded "Calling … (ctrl+o to expand)" activity dot blinks above the real tool menu.
  // Normalize only that decoration; the complete server/tool/arguments and every option still bind approval.
  const question = lines.slice(from, top).map((l) => l.trim().replace(/^● (?=Calling .+… \(ctrl\+o to expand\)$)/, '')).filter((l) => l &&
    !/^(?:OpenAI Codex|Claude Code)(?:\s*\([^)]*\)|\s+v[\d.]+)?$|^[›❯>]?\s*Ask Codex\b/i.test(l)).join('\n');
  const sel = options.find((o) => o.sel);
  return {
    question, hint, canEsc: /\besc\b/i.test(hint),
    kind: options.some((o) => /^Yes,?\s+I trust this folder\.?$/i.test(o.label)) ? 'trust' : 'menu',
    canEnter: !options.length && ENTER_TO_CONTINUE.test(hint) && !TRUST.test(lines.join('\n')),
    options: options.map((o) => ({ n: o.n, label: o.label })), selected: sel ? sel.n : null,
  };
}
const stripAnsi = (s) => s.replace(/\x1b\[[0-9;?]*[ -/]*[@-~]/g, '').replace(/\x1b\][^\x07\x1b]*(?:\x07|\x1b\\)/g, '');

// agy 1.5.9 (measured 2026-11-16): when it cannot reach its service at start-up it prints "Eligibility check failed: ... EOF" and
// "model <id> is not recognized as a known model or custom model in settings. Ignoring the flag." and then sits at its prompt.
// The model chosen in the app is then not the one it would run, and the message the app had typed was never taken. What the
// screen says, or null. (The warnings are drawn in a box and wrap: compared with the box drawing and line breaks flattened.)
function agyStartProblem(text) {
  const flat = String(text || '').replace(/[│└├┌┐┘─╭╮╯╰]/g, ' ').replace(/\s+/g, ' ');
  const ignored = /model (\S+) is not recognized as a known model or custom model in settings\. Ignoring the flag/i.exec(flat);
  if (!ignored) return null;
  return { model: ignored[1], offline: /Eligibility check failed/i.test(flat) };
}

class AgentSession extends EventEmitter {
  // launch: result of engines.buildLaunch.  opts: { cols, rows, settleMs, acceptMs }
  // autoTrust: the person chose this terminal's folder in the app, so the CLI's start-up "trust this folder?" question is answered
  // "yes" for them (Claude Code 2.1.318 preselects "No, exit": one Enter or Esc there closed the terminal before it was ready).
  constructor({ role, engine, launch, cols = 110, rows = 32, settleMs = 1200, acceptMs = 45000, readyTimeoutMs = 120000, dialogWaitMs = Infinity, abortFallbackMs = 6000, echoWaitMs = 8000, clearLooks = CLEAR_LOOKS, rpcFactory = (l) => new CodexRpc(l), autoTrust = false }) {
    super();
    this.autoTrust = autoTrust;
    this.trustTries = 0;
    this.trustInterrupted = 0;
    this.lastResizeAt = 0;
    this.trustPressedAt = 0;
    this.trustGaveUp = false;
    this.connectRetries = 0;
    this.role = role;
    this.engine = engine;
    this.launch = launch;
    this.cols = cols;
    this.rows = rows;
    this.settleMs = settleMs;
    this.acceptMs = acceptMs;
    this.readyTimeoutMs = readyTimeoutMs;
    this.dialogWaitMs = dialogWaitMs;
    this.abortFallbackMs = abortFallbackMs;
    this.echoWaitMs = echoWaitMs;
    this.clearLooks = clearLooks;
    this.state = 'starting';
    this.buffer = '';
    this.screen = new Terminal({ cols, rows, scrollback: 100, allowProposedApi: true });   // what the screen shows right now
    this.attention = false;
    this.dialog = null;            // the dialog on the screen, parsed (see parseDialog)
    this.dialogSig = 'null';
    this.screenAttention = false;
    this.hookAttention = false;
    this.usage = { measured: false, fresh: 0, output: 0, cacheRead: 0, cost: 0, unpriced: false, detail: emptyUsage() };   // cumulative for this session (cost: USD at API prices; detail: see usage.js)
    this.quota = null;                                          // Codex: { primary, secondary } = % of the 5h / weekly allowance used
    this.lastScreen = '';
    this.stableSince = 0;
    this.pending = null;          // the one turn the app is waiting for
    this.observed = {};
    this.exitInfo = null;
    this.readyAt = 0;
    this.activity = { phase: 'starting' };
    this.rpcFactory = rpcFactory;
  }

  start() {
    const l = this.launch;
    const sc = l.sideChannel;
    if (sc.kind === 'claude') {
      for (const f of [sc.events, sc.audit]) fs.mkdirSync(path.dirname(f), { recursive: true });
      this.watcher = new ClaudeWatcher({ events: sc.events, audit: sc.audit, sessionId: sc.sessionId });
      this.watcher.on('ready', () => { this.startupHookSeen = true; });
      this.watcher.canSwitch = () => !this.pending && !this.submitting;
      // the terminal now holds another conversation (see ClaudeWatcher): later turns, receipts and a resume follow it
      this.watcher.on('session_switch', (w) => { this.launch.sessionId = w.to; this.sessionSwitch = w; this.emit('session_switch', w); });
    } else if (sc.kind === 'agy') {
      for (const f of [sc.events, sc.audit]) fs.mkdirSync(path.dirname(f), { recursive: true });
      this.watcher = new AgyWatcher({ events: sc.events, audit: sc.audit, conversationId: sc.conversationId || null, file: sc.file || null });
      if (sc.conversationId) this.launch.sessionId = sc.conversationId;
      // agy names its conversation itself, at the first message (SessionStart): from then on it can be opened again
      this.watcher.on('bound', ({ conversationId }) => { this.launch.sessionId = conversationId; this.emit('session_bound', { engine: 'agy', id: conversationId }); });
      this.watcher.canSwitch = () => !this.pending && !this.submitting;
      this.watcher.on('session_switch', (w) => { this.launch.sessionId = w.to; this.sessionSwitch = w; this.emit('session_switch', w); });
    } else if (l.rpc) {
      this.rpc = this.watcher = this.rpcFactory(l);
      // the backend ended before it listened because Codex's state database was busy, and is being started again (codex-rpc.js)
      this.rpc.on('start_retry', (x) => this.emit('pty_reconnect', { role: this.role, engine: this.engine, attempt: x.attempt, exitCode: 1, afterMs: Date.now() - (this.startedAt || Date.now()), cause: 'codex_state_busy', reason: x.reason }));
    } else {
      const baseTotals = l.resumed && l.resumeFile ? codexTotalsInFile(l.resumeFile) : null;
      this.watcher = new CodexWatcher({ sessionsRoot: sc.sessionsRoot, knownFile: sc.file || null, fast: Boolean(sc.fast), baseTotals });
    }
    // a value the agent did not report this time (null) must not wipe one it reported before
    this.watcher.on('observed', (o) => { for (const [k, v] of Object.entries(o)) if (v !== null && v !== undefined) this.observed[k] = v; this.emit('observed', this.observed); if (sc.kind === 'agy') this.checkAgyModel(); });
    this.watcher.on('audit', (a) => { this.touchTurn(); this.emit('audit', a); });
    // Codex: the session log shows the message of THIS turn arrived (the watcher reports it on every turn, by its marker)
    if (sc.kind === 'codex') this.watcher.on('prompt', ({ marker } = {}) => { if (this.pending && marker === this.pending.marker) this.acceptPending(); });
    this.watcher.on('public_event', e => { if (this.pending?.accepted) this.emit('public_event', e); });
    this.watcher.on('turn_policy', receipt => { if (this.pending?.accepted && receipt.marker === this.pending.marker) this.emit('turn_policy', receipt); });
    this.watcher.on('turn', (t) => this.onTurn(t));
    this.watcher.on('progress', (p) => { if (this.pending && this.pending.accepted) { this.touchTurn(); this.emit('progress', p); } });
    this.watcher.on('aborted', (a) => {
      const p = this.pending;
      // the interruption the app asked for at a time limit, confirmed: a timeout, with the session intact
      if (p && p.timingOut) { p.timingOut.confirmed = true; this.finish(p.timingOut, 'timeout'); return; }
      this.finish(new Error(`turn aborted: ${a.reason}`), 'aborted');
    });
    // Claude's own "I am waiting for you" signal; together with the screen check it decides whether a person is needed
    this.watcher.on('attention', ({ on }) => { this.hookAttention = on; this.updateAttention(); });
    this.watcher.on('failure', (f) => this.finish(Object.assign(new Error(`${ENGINE_NAME[this.engine]} stopped the turn: ${f.error}${f.message ? ` (${f.message})` : ''}`), { code: 'failure', error: f.error, sandbox: f.error === 'windows_sandbox' }), 'failure'));
    this.watcher.on('activity', (a) => { this.activity = a; this.touchTurn(); this.emit('activity', a); });
    this.watcher.on('dialog', (d) => {
      this.rpcDialog = d;
      this.hookAttention = Boolean(d);
      this.dialog = d;
      this.updateAttention();
      this.emit('dialog', d);
    });
    this.watcher.on('transport', (err) => {
      this.transportFailure = err;
      this.activity = { phase: 'disconnected', message: err.message };
      this.emit('activity', this.activity);
      this.finish(err, 'transport');
      // Never leave a visible TUI attached to a backend whose state is no longer known.
      this.kill();
    });
    // A conversation opened again already used tokens: only what it uses from now on is this session's (see usageBase)
    this.usageBase = 0;
    this.costBase = 0;
    this.detailBase = emptyUsage();
    this.baselineSet = !l.resumed;
    this.watcher.on('usage', (u) => {
      if (!this.baselineSet && !this.pending) { this.usageBase = u.fresh; this.costBase = u.cost || 0; this.detailBase = asUsage(u.detail); this.baselineSet = true; }
      const changed = u.measured !== false && (u.observations === undefined || u.observations !== this.usage.observations);
      this.usage = { ...u, measured: u.measured !== false, sequence: (this.usage.sequence || 0) + (changed ? 1 : 0), cliVersion: l.cli?.version || null, fresh: Math.max(0, u.fresh - this.usageBase), cost: Math.max(0, (u.cost || 0) - this.costBase), unpriced: Boolean(u.unpriced), detail: subUsage(u.detail, this.detailBase) };
      this.touchTurn();
      this.emit('usage', this.usage);
    });
    this.watcher.on('quota', (q) => { this.quota = q; this.emit('quota', q); });

    // node-pty's bundled ConPTY (conpty.dll + OpenConsole.exe, the host Windows Terminal and VS Code use) instead of the system
    // one: the conhost.exe of Windows 10 crashes (0xc0000409) under the full-screen redraws of Codex / Claude Code, taking the
    // agent down with it, and lags behind keystrokes. Its host process ends with the terminal (checked: kill() leaves none).
    if (l.resumed && l.resumeFile && !this.rpc) {
      // (Codex's watcher prices only what comes after the totals it was given, so its cost needs no baseline here)
      const base = sc.kind === 'codex' ? codexBase(l.resumeFile)
        : (() => { const t = sc.kind === 'agy' ? new AgyTranscriptStats(l.resumeFile) : new TranscriptStats(l.resumeFile); t.update(); return t.totals(); })();
      this.usageBase = base.fresh;
      this.costBase = base.cost || 0;
      this.detailBase = asUsage(base.detail);
      this.baselineSet = true;
    }
    if (this.rpc) {
      // start() stays synchronous for the terminal manager; readiness is signalled only after backend AND TUI are ready.
      if (!this.startedAt) this.startedAt = Date.now();       // the backend's start-up counts toward the terminal's start
      this.rpc.start().then(({ endpoint, token, threadId }) => {
        if (this.screenDisposed) { this.rpc.stop(); return; }
        // A remote TUI must NOT resend local permission overrides on resume. The server owns those settings.
        // (the update check is the visible TUI's own: without this it opens with an "Update available" menu, see engines.js)
        const view = { ...l, args: ['-c', 'check_for_update_on_startup=false', '--remote', endpoint, '--remote-auth-token-env', 'ORCHESTRA_TUI_TOKEN', 'resume', threadId], env: { ...l.env, ORCHESTRA_TUI_TOKEN: token } };
        this.launch.sessionId = threadId;
        this.terminalThread = threadId;       // the thread the visible terminal shows (checked against each turn's thread)
        this.startPty(view);
      }).catch((err) => {
        this.transportFailure = err.infrastructure ? err : transportError(err.message, { notSent: true });
        this.rpc.stop();
        this.setState('exited');
        this.onData(`\r\nCodex: ${this.transportFailure.message}\r\n`);
        this.release();
        this.finish(this.transportFailure, 'transport');
        // The Codex backend never came up, so the visible terminal was never opened: no exit code, no screen. This end used to leave
        // no trace at all (2026-11-16: a worker "exited" with -1 and an empty screen, and nothing said why). Kept like any other
        // unexpected end, with the backend's own error as its evidence.
        if (!this.killRequested) {
          this.unexpectedExit = { at: new Date().toISOString(), role: this.role, engine: this.engine, exitCode: -1, signal: null, state: 'starting',
            wasReady: false, afterMs: this.startedAt ? Date.now() - this.startedAt : null, dialog: null, screen: [], cause: 'codex_backend', backend: this.transportFailure.message };
          this.exitBeforeReady = this.unexpectedExit;
          try { if (l.guardConfig) fs.writeFileSync(path.join(path.dirname(l.guardConfig), 'exit.json'), JSON.stringify(this.unexpectedExit, null, 2)); } catch { /* evidence is best effort */ }
          this.emit('unexpected_exit', this.unexpectedExit);
        }
        this.emit('exit', { exitCode: -1 });
      });
    } else this.startPty(l);
  }

  startPty(l) {
    if (!this.startedAt) this.startedAt = Date.now();
    const term = this.pty = pty.spawn(l.file, l.args, { name: 'xterm-256color', cols: this.cols, rows: this.rows, cwd: l.cwd, env: l.env, useConptyDll: process.platform === 'win32' });
    pinProcess(term);
    term.onData((d) => { if (term === this.pty) this.onData(d); });
    clearInterval(this.screenTimer);
    this.screenTimer = setInterval(() => this.tickScreen(), 400);
    term.onExit((e) => {
      if (term !== this.pty) return;        // a connection that was replaced (see below)
      // node-pty gives its ConPTY output worker 5 s, on a main-thread timer, to connect before it starts the program; when the
      // App's main thread was busy longer than that (2026-11-06: about 7 s of folder snapshots of a 5,283-file folder right after
      // the terminals opened), the timer wins and the terminal "exits" with -1 although the CLI was never started (no process, no
      // output). Nothing ran, so opening the connection again is safe; the run sees only a slower start.
      if (!this.killRequested && this.state === 'starting' && !term.pid && !this.buffer && this.connectRetries < CONNECT_RETRIES) {
        this.connectRetries++;
        this.processMonitor?.stop();
        this.processMonitor = null;
        this.emit('pty_reconnect', { role: this.role, engine: this.engine, attempt: this.connectRetries, exitCode: e.exitCode, afterMs: Date.now() - this.startedAt });
        this.startPty(l);
        return;
      }
      this.exitInfo = e;
      // An end nobody asked for keeps its evidence: what the screen showed and the exit code (2026-11-06: six runs failed with
      // "exited before it was ready" and nothing was left to say why). Saved next to the session's other files.
      if (!this.killRequested) {
        let screen = [];
        try { screen = this.screenText().split('\n').map((x) => x.trimEnd()).filter((x) => x.trim()).slice(-24); } catch { /* mirror gone */ }
        this.unexpectedExit = { at: new Date().toISOString(), role: this.role, engine: this.engine, exitCode: e.exitCode, signal: e.signal ?? null,
          state: this.state, wasReady: Boolean(this.readyAt), afterMs: this.startedAt ? Date.now() - this.startedAt : null, dialog: this.dialog ? { kind: this.dialog.kind, options: this.dialog.options.map((o) => o.label) } : null, screen };
        if (this.transportFailure == null && this.state === 'starting') this.exitBeforeReady = this.unexpectedExit;
        try { if (l.guardConfig) fs.writeFileSync(path.join(path.dirname(l.guardConfig), 'exit.json'), JSON.stringify(this.unexpectedExit, null, 2)); } catch { /* evidence is best effort */ }
        this.emit('unexpected_exit', this.unexpectedExit);
      }
      // The last screen can still show a trust/permission dialog after the process has gone. It is no longer answerable.
      this.dialog = null;
      this.dialogSig = 'null';
      this.screenAttention = false;
      this.hookAttention = false;
      this.updateAttention();
      this.emit('dialog', null);
      this.releaseConpty();
      this.release();
      this.watcher.stop();
      this.setState('exited');
      this.finish(new Error(`the ${this.engine} terminal exited (code ${e.exitCode})`), 'exited');
      this.emit('exit', e);
    });
    this.setState('starting');
    if (process.platform === 'win32' && !l.testOverride) {
      this.processMonitor = new ProcessTreeMonitor({ roots: () => [this.pty?.pid, this.rpc?.server?.pid].filter((n) => Number.isInteger(n) && n > 0),
        active: () => Boolean(this.pending) || ['starting', 'busy'].includes(this.state), judgeFrom: () => this.firstInputAt ?? null });
      this.processMonitor.on('violation', (v) => {
        this.policyViolation = v;
        this.emit('policy_violation', v);
        this.finish(Object.assign(new Error('unregistered model executor detected in the owned process tree; this session was interrupted'), { code: 'delegation', boundary: true, infrastructure: true }), 'delegation');
        this.kill();
      });
      this.processMonitor.on('unavailable', (v) => { this.policyObservation = v; this.emit('policy_observation', v); });
      this.processMonitor.on('startup', (v) => {
        const which = v.processes.map((p) => `${p.model}${p.flags ? ' ' + p.flags : ''}`).join('; ');
        this.policyObservation = { ...v, message: `the ${this.engine} CLI started a model-named process of its own before any input (${which}); not a delegation, the terminal keeps running` };
        this.emit('policy_observation', this.policyObservation);
      });
      this.processMonitor.start();
    }
  }

  // Which conversation of the agent this terminal holds, so it can be opened again later: { engine, id } or null while that is not
  // known yet (Codex names its session file itself; it shows up once the first message was seen).
  agentRef() {
    if (this.engine === 'claude') return this.launch.sessionId ? { engine: 'claude', id: this.launch.sessionId } : null;
    // agy names the conversation at its first message (the launch's own random id is not agy's)
    if (this.engine === 'agy') { const id = this.watcher?.conversationId || this.launch.sideChannel.conversationId; return id ? { engine: 'agy', id } : null; }
    if (this.rpc?.threadId) return { engine: 'codex', id: this.rpc.threadId };
    const file = (this.watcher && this.watcher.file) || this.launch.resumeFile;
    const id = codexIdOfFile(file);
    return id ? { engine: 'codex', id } : null;
  }

  setState(s) {
    if (this.state === s) return;
    this.state = s;
    this.emit('state', s);
  }

  markReady() {
    if (this.state !== 'starting') return;
    this.readyAt = Date.now();
    this.setState('ready');
  }

  onData(d) {
    // The bundled ConPTY asks what terminal it is talking to (DA1, ESC [ c) when it starts, and holds all output back until the
    // answer comes (3.4 s, measured). The window's terminal answers it; when none has within a moment, the session does, once.
    // Every query gets one answer: a second, late one would reach the agent as typed text (Codex then shows "› [?1;2c" in its
    // input box and never looks ready).
    const queries = (d.match(DA1_QUERY) || []).length;
    if (queries) this.daPending = (this.daPending || 0) + queries;
    if (this.state === 'starting' && !this.daAnswered && queries) {
      clearTimeout(this.daTimer);
      this.daTimer = setTimeout(() => {
        if (this.daAnswered || !this.daPending || this.state === 'exited') return;
        this.daAnswered = true; this.daPending--;
        try { this.pty.write(`${ESC}[?61;4c`); } catch { /* terminal already closing */ }
      }, 300);
    }
    this.buffer = (this.buffer + d).slice(-BUFFER_LIMIT);
    try { this.screen.write(d); } catch { /* the mirror is only for decisions */ }
    if (this.engine === 'agy') this.watchAgyInterrupt(d);
    this.emit('data', d);
  }

  // agy writes no Stop when a turn is interrupted with Esc (measured, 1.5.2); it prints "Interrupted · What should Antigravity CLI
  // do instead?" under the turn. Seen in the output stream (not on the screen, where an older one may still stand) while a turn of
  // the app runs, it ends that turn the way Claude's transcript does ("interrupted by user").
  watchAgyInterrupt(d) {
    this.agyTail = ((this.agyTail || '') + stripAnsi(d)).slice(-600);
    if (!/Interrupted\s*·\s*What should Antigravity/i.test(this.agyTail)) return;
    this.agyTail = '';
    const p = this.pending;
    if (!p || !p.accepted) return;
    if (p.timingOut) { p.timingOut.confirmed = true; this.finish(p.timingOut, 'timeout'); return; }
    this.finish(new Error('turn aborted: interrupted by user'), 'aborted');
    // the turn is over for the app, so what it left running in agy's background is ended too (see interrupt)
    this.stopTurnChildren(p.startedAt);
  }

  // agy only: end the processes an interrupted turn started (its background commands). Never agy itself, its console host, or
  // anything older than the turn; identity-checked (owned-process.js). Windows only.
  stopTurnChildren(turnStartedAt) {
    if (this.engine !== 'agy' || !Number.isFinite(turnStartedAt) || process.platform !== 'win32' || this.launch?.testOverride || !this.pty) return;
    const pty = this.pty;
    setTimeout(() => {
      terminateTurnChildren(pty, { bornAfter: turnStartedAt }).then((r) => { if (r && r.terminated) this.emit('turn_children_stopped', { count: r.terminated }); }, () => {});
    }, 800);
  }

  // What the terminal shows right now (not what it ever showed).
  screenText() {
    if (this.screenDisposed) return '';
    const b = this.screen.buffer.active;
    const lines = [];
    for (let y = 0; y < this.screen.rows; y++) { const l = b.getLine(b.viewportY + y); lines.push(l ? l.translateToString(true) : ''); }
    return lines.join('\n');
  }

  dialogShowing() { return dialogOnScreen(this.screenText()); }

  // Whether what the app typed is on the screen now (a long line wraps, so spaces and line breaks are ignored).
  typedOnScreen(marker) { return this.screenText().replace(/\s+/g, '').includes(String(marker).replace(/\s+/g, '')); }

  // A person is needed when a dialog is on the screen OR the agent said it is waiting for one.
  updateAttention() {
    const on = Boolean(this.screenAttention || this.hookAttention);
    if (on !== this.attention) {
      this.attention = on;
      const p = this.pending;
      if (p) {
        if (on) this.pauseTurnTimer(p);
        else this.armTurnTimer(p);
      }
      this.emit('attention', on);
    }
  }

  // Runs every 400 ms: tells the person when a dialog needs them, and decides Codex's readiness.
  tickScreen() {
    if (this.state === 'exited' || this.screenDisposed) return;
    const text = this.screenText();
    const dialog = dialogOnScreen(text);
    this.screenAttention = dialog;
    const parsed = this.rpcDialog || (dialog ? parseDialog(text) : null);
    const sig = JSON.stringify(parsed);
    if (sig !== this.dialogSig) { this.dialogSig = sig; this.dialog = parsed; this.emit('dialog', parsed); }
    if (!parsed || !(parsed.options || []).some((o) => TRUST_YES.test(o.label))) this.trustPressedAt = 0;   // the answered trust question is gone: a new one may be answered
    if (parsed) this.acceptFolderTrust(parsed);
    this.updateAttention();
    if (this.engine === 'agy' && !this.agyProblem) { const problem = agyStartProblem(text); if (problem) this.failAgyModel(problem); }
    if (text !== this.lastScreen) { this.lastScreen = text; this.stableSince = Date.now(); }
    // Codex has no start-up hook: ready = prompt box visible, NO dialog on the screen, and the screen has stopped changing.
    // (A trust dialog is drawn over the prompt box, so "the prompt box was seen" is not enough.)
    if (this.state === 'starting' && this.launch.sideChannel.kind === 'codex' && !dialog && /Ask Codex|\?\s*for shortcuts/i.test(text) && !/Resuming session|\bloading\b/i.test(text) && Date.now() - this.stableSince >= 800) this.markReady();
    // agy (1.5.2, measured): the input box `>` between two rules and the footer `? for shortcuts` once it is ready; its first hook
    // (SessionStart) comes only with the first message, so the screen is the start-up signal, as for Codex.
    if (this.state === 'starting' && this.launch.sideChannel.kind === 'agy' && !dialog && /\?\s*for shortcuts/i.test(text) && /^[ \t]*>/m.test(text) && Date.now() - this.stableSince >= 800) this.markReady();
    // Claude's SessionStart can precede a resumed TUI's input listener. Wait for the actual composer as well;
    // otherwise the first message after resume is consumed by startup and never appears in the input box.
    if (this.state === 'starting' && this.launch.sideChannel.kind === 'claude' && this.startupHookSeen && !dialog &&
      /^[ \t]*[❯›>]\s/m.test(text) && /\?\s*for shortcuts|(?:manual|auto|plan)\s*mode\s*on|shift\+tab to cycle/i.test(text) && Date.now() - this.stableSince >= 800) this.markReady();
  }

  // Only at start-up, only the folder-trust question, only its "yes" option, and with the same checked key presses a person's
  // click uses (answerDialog: the cursor must be seen on "yes" before Enter). Gives up after a few tries and leaves it to the person.
  acceptFolderTrust(d) {
    if (!this.autoTrust || this.state !== 'starting' || this.answeringDialog || this.trustTries >= 3 || this.trustGaveUp) return;
    // Enter was already sent for this dialog: the screen mirror can show it for a moment longer. A second Enter then lands on
    // whatever the CLI draws next (measured 2026-11-16 with real Claude Code: two Enters 400 ms apart, the terminal exited).
    // Another try is allowed only once the dialog has been seen gone (tickScreen clears this), or is still there 5 s later.
    if (this.trustPressedAt && Date.now() - this.trustPressedAt < 5000) return;
    const yes = d.options.find((o) => TRUST_YES.test(o.label));
    if (!yes) return;
    this.trustTries++;
    this.answerDialog(yes.n).then(() => { this.trustPressedAt = Date.now(); this.emit('trust_accepted', { folder: this.launch.cwd }); }, (e) => {
      // The window resizing the terminal makes the CLI redraw the dialog under the selection: nothing irreversible was pressed,
      // so it is not one of the three real tries (three ticks inside one resize used them all up and left the dialog standing).
      if (e && e.code === 'dialog_changed' && ++this.trustInterrupted <= 20) { this.trustTries--; return; }
      if (this.trustTries >= 3) { this.trustGaveUp = true; this.emit('trust_failed', { folder: this.launch.cwd, message: e.message, interrupted: this.trustInterrupted }); }
    });
  }

  // The "I confirmed the dialogs myself" override for a terminal whose ready signal never came.
  forceReady() { this.markReady(); }

  // agy dropped the chosen model (see agyStartProblem): the model is pinned (PRD AT08), so the turn and the terminal end here with
  // the reason, instead of the app waiting out "the terminal did not take the message" with nothing to say why.
  failAgyModel(problem) {
    this.agyProblem = problem;
    const err = problem.observed
      ? transportError(`Antigravity CLI is running ${problem.observed}, not the chosen model ${problem.model} (it replaces a model it does not know without saying so); the app does not continue on a model you did not choose`,
        { modelMismatch: true, code: 'agy_model_replaced', observedModel: problem.observed })
      : transportError(`Antigravity CLI ignored the chosen model ${problem.model} ("not recognized")${problem.offline ? ' after it could not reach its service at start-up (Eligibility check failed)' : ''}; the app does not continue on a model you did not choose`,
        { notSent: true, modelMismatch: true, code: 'agy_model_ignored', offline: problem.offline });
    this.transportFailure = err;
    this.activity = { phase: 'disconnected', message: err.message };
    this.emit('activity', this.activity);
    this.finish(err, 'transport');
    this.kill();
  }

  // Online, agy replaces a `--model` it does not know without a warning on the screen (measured 2026-11-16: gemini-bogus-9-low ran
  // as gemini-3.8-flash-high). Its hooks name the model that really runs from the first one on (SessionStart, ~4 s after the
  // message and seconds before the first tool call), so the turn ends there instead of after it. Until the terminal is gone, the
  // hook itself refuses every tool on that model (agy-hook.js modelRefusal).
  checkAgyModel() {
    const want = this.launch.sideChannel.model;
    const got = this.observed.model;
    if (!want || !got || this.agyProblem || modelMatches(want, got)) return;
    this.failAgyModel({ model: want, observed: got });
  }

  // The person picked an answer in the window for the dialog on this terminal's screen: option `n`, or 'esc' / 'enter'. The keys are
  // the same a person would press (arrows to the option, then Enter), and the cursor is checked after every step: if it cannot be
  // seen where it is, nothing is pressed. Never called by the app on its own.
  async answerDialog(choice) {
    if (this.answeringDialog) throw new Error('正在选择，请等待终端更新');
    this.answeringDialog = true;
    try { return await this.answerDialogChecked(choice); } finally { this.answeringDialog = false; }
  }

  // The dialog as the CLI has really drawn it. After a resize the CLI redraws (Claude Code puts the cursor back on its default,
  // "No, exit") and the screen mirror follows late: for about two seconds it can show the cursor on another option than the CLI
  // has it on. A key chosen from that picture answered "No, exit" (measured 2026-11-16 with real Claude Code). So no key is
  // chosen until a second has passed since the last resize and the screen has stopped changing.
  async settledDialog() {
    const until = Date.now() + 8000;
    for (;;) {
      if (this.state === 'exited' || this.screenDisposed) throw new Error('这个终端已经退出了');
      // Compared as the dialog reads (question, options, cursor), not as raw text: a spinner or a blinking dot elsewhere on the
      // screen changes the text for ever.
      const sig = (d) => (d ? JSON.stringify([d.question, d.options, d.selected]) : 'none');
      const before = parseDialog(this.screenText()), resizedAt = this.lastResizeAt || 0;
      await sleep(Math.max(400, 1000 - (Date.now() - resizedAt)));
      if (this.state === 'exited' || this.screenDisposed) throw new Error('这个终端已经退出了');
      const after = parseDialog(this.screenText());
      if ((this.lastResizeAt || 0) === resizedAt && Date.now() - resizedAt >= 1000 && sig(after) === sig(before)) return after;
      if (Date.now() > until) throw Object.assign(new Error('终端的画面一直在变化，没有替你按键；请稍后重试或直接在终端里选择'), { code: 'dialog_changed' });
    }
  }

  async answerDialogChecked(choice) {
    if (this.state === 'exited' || this.screenDisposed) throw new Error('这个终端已经退出了');
    if (this.rpcDialog) return this.rpc.answerQuestion(choice);
    const d = parseDialog(this.screenText());
    if (!d) throw new Error('终端里现在没有等待回答的对话框（可能已经被回答了）');
    if (choice === 'esc') { this.pty.write(ESC); return { pressed: 'esc' }; }
    if (choice === 'enter') {
      if (d.options.length || !d.canEnter) throw new Error('请点击明确的选项；直接按 Enter 可能选中退出');
      this.pty.write('\r'); return { pressed: 'enter' };
    }
    const n = Number(choice);
    if (!d.options.some((o) => o.n === n)) throw new Error('对话框里没有这个选项');
    for (let step = 0; step <= d.options.length + 1; step++) {
      const cur = await this.settledDialog();
      if (!cur) throw Object.assign(new Error('对话框在选择的过程中关掉了'), { code: 'dialog_changed' });
      if (JSON.stringify(cur.options) !== JSON.stringify(d.options) || cur.question !== d.question) throw Object.assign(new Error('终端的对话框已变化，请重新选择'), { code: 'dialog_changed' });
      if (cur.selected === n) {
        // ConPTY can expose a partial redraw before the CLI has settled on this option.
        // Wait, then check the same dialog and cursor again before sending the irreversible Enter.
        const stable = await this.settledDialog();
        if (!stable || stable.question !== d.question || JSON.stringify(stable.options) !== JSON.stringify(d.options)) throw Object.assign(new Error('终端的对话框已变化，请重新选择'), { code: 'dialog_changed' });
        if (stable.selected !== n) continue;
        this.pty.write('\r'); return { pressed: n };
      }
      if (cur.selected === null) throw new Error('看不出对话框当前选中的是哪一项，没有替你按键；请直接在终端里选择');
      this.pty.write(cur.selected < n ? `${ESC}[B` : `${ESC}[A`);
      // wait until the cursor really moved (the screen mirror follows the program's redraw)
      const was = cur.selected;
      for (let t = 0; t < 30; t++) {
        await sleep(50);
        const now = parseDialog(this.screenText());
        if (now && now.selected !== null && now.selected !== was) break;
      }
    }
    throw new Error('光标没有移到这个选项上，没有按 Enter；请直接在终端里选择');
  }

  // Raw keystrokes from the person at the terminal.
  write(data) {
    if (this.state === 'exited') return;
    if (DA1_REPLIES.test(data)) {                                         // the window's terminal answered the DA1 question
      if (!this.daPending) return;                                        // already answered: drop it, never type it
      this.daPending--; this.daAnswered = true;
    } else if (/\x1b\[\?[\d;]*c/.test(data)) this.daAnswered = true;
    if (this.firstInputAt == null && data.includes('\r')) this.firstInputAt = Date.now();   // the person sent something: see ProcessTreeMonitor
    this.pty.write(data);
  }

  resize(cols, rows) {
    if (this.state === 'exited' || !(cols > 1 && rows > 1)) return;
    this.cols = cols; this.rows = rows;
    this.lastResizeAt = Date.now();
    try { this.pty.resize(cols, rows); this.screen.resize(cols, rows); } catch { /* terminal already closing */ }
  }

  waitReady(timeoutMs, signal) {
    if (this.state === 'ready' || this.state === 'idle' || this.state === 'busy') return Promise.resolve();
    if (this.state === 'exited') return Promise.reject(this.transportFailure || transportError('the terminal has exited', { notSent: true }));
    if (signal && signal.aborted) return Promise.reject(cancelled());
    return new Promise((resolve, reject) => {
      let timer, dueAt, remaining = timeoutMs;
      const arm = () => { dueAt = Date.now() + remaining; timer = setTimeout(() => { cleanup(); reject(Object.assign(new Error(this.trustGaveUp ? 'the terminal did not become ready: the app could not answer its folder-trust question for you' : 'the terminal did not become ready (a trust or login dialog may be waiting for you)'), { code: 'not_ready', infrastructure: true, notSent: true, trustGaveUp: Boolean(this.trustGaveUp) })); }, remaining); };
      const onAttention = (on) => { if (on) { clearTimeout(timer); if (dueAt) remaining = Math.max(1, dueAt - Date.now()); } else arm(); };
      const onState = (s) => { if (s === 'ready') { cleanup(); resolve(); } else if (s === 'exited') { cleanup(); reject(this.transportFailure || Object.assign(transportError('the terminal exited before it was ready', { notSent: true }), { exit: this.unexpectedExit || null })); } };
      const onAbort = () => { cleanup(); reject(cancelled()); };
      const cleanup = () => { clearTimeout(timer); this.off('state', onState); this.off('attention', onAttention); if (signal) signal.removeEventListener('abort', onAbort); };
      this.on('state', onState);
      this.on('attention', onAttention);
      if (!this.attention) arm();
      if (signal) signal.addEventListener('abort', onAbort, { once: true });
    });
  }

  // Send one message and wait for the agent's reply. Resolves { text, seconds }.
  // `signal` (an AbortSignal) cancels it at ANY point: while waiting for the terminal, for a dialog to go away, or during the
  // agent's turn (then the turn is interrupted with Esc). A message that was cancelled before it was typed is never typed later.
  async submit(text, { marker, timeoutMs = 600000, hardTimeoutMs = 0, signal, readOnly = false } = {}) {
    if (this.pending || this.submitting) throw new Error('a turn is already in progress in this terminal');
    this.submissionCrossed = false;
    this.submitting = new AbortController();
    const own = this.submitting.signal;
    const relay = () => this.abortTurn();
    if (signal) { if (signal.aborted) { this.submitting = null; throw cancelled(); } signal.addEventListener('abort', relay, { once: true }); }
    let restorePolicy;
    try { restorePolicy = restrictAssignment(this, readOnly); return await this.submitChecked(text, { marker, timeoutMs, hardTimeoutMs, signal: own, readOnly }); } catch (err) {
      // Only the adapter knows whether the external submit boundary was crossed.
      if (!err.deliveryUnknown && !err.dispatchAcknowledged && !this.submissionCrossed) err.notSent = true;
      if (!err.notSent && !err.dispatchAcknowledged) err.deliveryUnknown = true;
      throw err;
    } finally {
      this.submitting = null;
      if (signal) signal.removeEventListener('abort', relay);
      if (restorePolicy) restorePolicy();
    }
  }

  async submitChecked(text, { marker, timeoutMs, hardTimeoutMs, signal, readOnly = false }) {
    await this.waitReady(this.readyTimeoutMs, signal);
    const sinceReady = Date.now() - this.readyAt;
    if (sinceReady < this.settleMs) await sleep(this.settleMs - sinceReady, signal);
    if (this.state === 'exited') throw new Error('the terminal has exited');
    // never type while a dialog is open: the Enter that sends the message would answer it. The screen must have been free of
    // one for a moment, not for one look: a dialog being redrawn can look absent in between.
    // PRD §10.3-3 / AT39: the message waits for the person (as long as it takes, unless dialogWaitMs is set); nothing answers the
    // dialog for them. 'dialog_wait' tells the run it is paused for the person and when it can go on by itself.
    let held = false;
    try {
      for (let waited = 0, clear = 0; clear < this.clearLooks; waited += 300) {
        if (this.dialogShowing()) {
          clear = 0;
          if (!held && waited >= 1500) { held = true; this.emit('dialog_wait', { on: true, dialog: this.dialog || null }); }
          if (waited >= this.dialogWaitMs) throw Object.assign(new Error('a dialog is waiting for you in the terminal (trust, permission...); nothing was typed into it'), { code: 'dialog' });
        } else clear++;
        if (clear < this.clearLooks) await sleep(300, signal);
      }
    } finally { if (held) this.emit('dialog_wait', { on: false }); }
    if (signal.aborted) throw cancelled();
    if (this.state === 'exited') throw this.transportFailure || Object.assign(new Error('the terminal has exited'), { code: 'exited', infrastructure: true, notSent: true });

    // Creating the inbox file may fail (disk full, workspace removed). No pending turn or timers may survive that failure.
    if (this.transportFailure) throw this.transportFailure;
    const line = this.rpc ? null : this.deliver(text, marker);

    return new Promise((resolve, reject) => {
      const startedAt = Date.now();
      const hardMs = hardTimeoutMs || timeoutMs * HARD_FACTOR;
      const p = this.pending = { marker, resolve, reject, startedAt, accepted: false, sawPrompt: this.launch.sideChannel.kind === 'codex', timeoutMs, hardMs, idleLeft: timeoutMs, hardLeft: hardMs };
      this.armTurnTimer(p);
      this.setState('busy');
      if (this.firstInputAt == null) this.firstInputAt = Date.now();   // from here on a new model process may be the agent's doing
      if (this.watcher.expect) this.watcher.expect(marker);
      if (this.rpc) {
        this.submissionCrossed = true;
        this.rpc.submit(text, { readOnly }).catch((err) => { if (this.pending === p) this.finish(err, 'transport'); });
        return;
      }
      // Claude: the UserPromptSubmit hook shows the message arrived, and whether it carries our marker (agy: its
      // SessionStart / PreInvocation hooks, which carry the last input).
      if (PROMPT_HOOK.has(this.launch.sideChannel.kind)) {
        const onPrompt = ({ prompt }) => {
          if (!this.pending) return;
          if (prompt.includes(marker)) { this.acceptPending(); this.watcher.off('prompt', onPrompt); }
        };
        this.watcher.on('prompt', onPrompt);
        this.pending.offPrompt = () => this.watcher.off('prompt', onPrompt);
      }
      // The terminal gets one short line; the full message is a file in the workspace. Typing a long multi-line message
      // is unreliable: through Windows ConPTY a paste is submitted at its first line break, and typed "@" or "/" open
      // completion menus in which Enter would pick a suggestion instead of sending.
      try {
        this.pty.write(line);
        let typedAt = Date.now();
        // Type the line once more after taking back exactly what was typed (Backspace, one per character; Enter is never pressed
        // on a line that is not on the screen). Waits while a dialog is open, like the first typing.
        const retype = () => {
          if (this.pending !== p || p.accepted || this.state === 'exited' || this.abortingTurn === p) return;
          try {
            if (this.dialogShowing()) { p.sendTimer = setTimeout(retype, 300); return; }
            this.pty.write(line);
            typedAt = Date.now();
            p.sendTimer = setTimeout(sendEnter, 400);
          } catch (e) { this.finish(e, 'delivery_failed'); }
        };
        const sendEnter = () => {
          if (this.pending !== p || p.accepted || this.state === 'exited' || this.abortingTurn === p) return;
          try {
            // A permission/update dialog can appear after typing began. Recheck immediately before Enter as well.
            if (this.dialogShowing()) { p.sendTimer = setTimeout(sendEnter, 100); return; }
            // Enter only once the line really is in the input box: if a menu took the keystrokes, Enter would choose in it
            if (!this.typedOnScreen(marker)) {
              if (Date.now() - typedAt < this.echoWaitMs) { p.sendTimer = setTimeout(sendEnter, 100); return; }
              const screen = this.screenText().replace(/\s+$/, '');
              this.pty.write('\x7f'.repeat(line.length));   // nothing half-typed is left for the next message or the person
              this.emit('not_typed', { marker, screen, retrying: !p.retyped });
              if (!p.retyped) { p.retyped = true; p.sendTimer = setTimeout(retype, NOT_TYPED_RETRY_MS); return; }
              this.finish(Object.assign(new Error('the message did not show up in the terminal\'s input box (a menu or dialog may have taken the keystrokes); Enter was not pressed'), { code: 'not_typed', screen }), 'not_typed');
              return;
            }
            this.submissionCrossed = true;
            this.pty.write('\r');
            if (this.watcher.submitted) this.watcher.submitted();
            if (!p.accepted) p.acceptTimer = setTimeout(() => {
              if (this.pending === p && !p.accepted) this.finish(Object.assign(new Error('the terminal did not accept the message (is a dialog waiting for you?)'), { code: 'not_accepted' }), 'not_accepted');
            }, this.acceptMs);
          } catch (e) { this.finish(e, 'delivery_failed'); }
        };
        p.sendTimer = setTimeout(sendEnter, 400);
      } catch (e) { this.finish(e, 'delivery_failed'); }
    });
  }

  // A turn has two limits, both paused while the terminal waits for the person: `timeoutMs` without any sign of work (a tool call,
  // usage, a phase change; see touchTurn), and `hardMs` in all, however busy it is. A long test run that keeps the agent working
  // is not cut off at the first limit; a turn that hangs is.
  armTurnTimer(p) {
    clearTimeout(p.timer);
    clearTimeout(p.warningTimer);
    p.armedAt = Date.now();
    if (!p.warned && p.hardLeft > 0) {
      p.warningTimer = setTimeout(() => {
        if (this.pending !== p || p.timingOut) return;
        p.warned = true;
        this.emit('limit_warning', { marker: p.marker, idleMs: p.timeoutMs, hardMs: p.hardMs, remainingMs: Math.max(0, p.hardLeft - (Date.now() - p.armedAt)) });
      }, Math.max(1, p.hardLeft - p.hardMs * 0.2));
    }
    const idle = p.idleLeft <= p.hardLeft;
    p.timer = setTimeout(() => {
      if (this.pending !== p || p.timingOut) return;
      const err = Object.assign(idle
        ? new Error(`no activity for ${Math.round(p.timeoutMs / 1000)}s (the terminal may be waiting for you)`)
        : new Error(`still working after ${Math.round(p.hardMs / 1000)}s, the limit for one turn`), { code: 'timeout', limit: idle ? 'idle' : 'hard' });
      // Codex: its backend is asked to stop the turn. Once it confirms (the turn completes as interrupted, see 'aborted'), the
      // session is still usable, so the worker can be asked what it did. A backend that does not confirm in time is stopped.
      if (this.rpc && this.rpc.turn) {
        p.timingOut = err;
        this.rpc.interrupt().catch(() => { /* the fallback below decides */ });
        p.timeoutFallback = setTimeout(() => { if (this.pending === p) this.finish(err, 'timeout'); }, this.abortFallbackMs);
        return;
      }
      this.finish(err, 'timeout');
    }, Math.max(1, Math.min(p.idleLeft, p.hardLeft)));
  }

  pauseTurnTimer(p) {
    clearTimeout(p.timer);
    clearTimeout(p.warningTimer);
    if (!p.armedAt) return;
    const spent = Date.now() - p.armedAt;
    p.armedAt = 0;
    p.idleLeft = Math.max(1, p.idleLeft - spent);
    p.hardLeft = Math.max(1, p.hardLeft - spent);
  }

  // A sign that the agent is working on the turn: the idle limit starts again (at most every second or quarter of that limit, so
  // the timers are not re-armed on every event; the hard limit keeps running).
  touchTurn() {
    const p = this.pending;
    if (!p || !p.accepted || p.timingOut || Date.now() - (p.touchedAt || 0) < Math.min(1000, p.timeoutMs / 4)) return;
    p.touchedAt = Date.now();
    if (this.attention) { p.idleLeft = p.timeoutMs; return; }
    this.pauseTurnTimer(p);
    p.idleLeft = p.timeoutMs;
    this.armTurnTimer(p);
  }

  acceptPending() {
    const p = this.pending;
    if (!p) return;
    if (p.accepted) return;
    p.accepted = true;
    p.sawPrompt = true;
    this.emit('receipt', { marker: p.marker, sent: true, nativeTurnId: this.rpc?.turn?.id || null, nativeSessionId: this.rpc?.threadId || this.launch.sessionId || null, pid: this.pty?.pid || null });
    if (this.pending !== p) return;
    clearTimeout(p.acceptTimer);
    if (this.attention) this.pauseTurnTimer(p);
  }

  // Writes the message to <workspace>/.orchestra/<name>.md and returns the line to type into the terminal.
  deliver(text, marker) {
    const name = marker.replace(/^\[orchestra:/, '').replace(/\]$/, '').replace(/[^A-Za-z0-9._-]+/g, '-') + '.md';
    const dir = path.join(this.launch.cwd, INBOX);
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(path.join(dir, name), text, 'utf8');
    this.lastDelivery = { name, file: path.join(dir, name), text };
    // Claude renders only the tail of a tall composer in a narrow pane. Repeat the same current marker at that tail;
    // preserve the established pointer format and require the exact marker on screen before Enter.
    return `${marker} Your instructions are in ${INBOX}/${name} - read that file completely, then follow it exactly. ${marker}`;
  }

  onTurn({ text, payload }) {
    const p = this.pending;
    if (!p || !p.sawPrompt) return;               // a turn the person typed by hand: not ours
    this.finish(null, 'done', { text, seconds: (Date.now() - p.startedAt) / 1000, payload });
  }

  finish(err, why, value) {
    const p = this.pending;
    if (!p) return;
    this.pending = null;
    clearTimeout(p.timer); clearTimeout(p.warningTimer); clearTimeout(p.acceptTimer); clearTimeout(p.sendTimer); clearTimeout(p.timeoutFallback);
    clearTimeout(this.abortTimer);
    if (this.abortingTurn === p) this.abortingTurn = null;
    if (p.offPrompt) p.offPrompt();
    if (this.state !== 'exited') this.setState('idle');
    this.activity = { phase: 'idle' };
    this.emit('activity', this.activity);
    // a turn we gave up on is still running in the terminal: stop it so the next message does not queue behind it
    const stoppedTurn = why === 'timeout' && err && err.confirmed;       // (Codex already confirmed it stopped)
    if ((why === 'timeout' && !stoppedTurn) || why === 'not_accepted' || (why === 'failure' && err && err.sandbox)) this.interrupt(p.startedAt);
    if (err) {
      Object.assign(err, { why, dispatchAcknowledged: p.accepted });
      if (p.accepted) err.nativeTurnId = this.rpc?.turn?.id || null;
      if (['not_accepted', 'not_typed', 'delivery_failed', 'transport', 'exited'].includes(why)) err.infrastructure = true;
      if (this.rpc && (why === 'transport' || (why === 'timeout' && !stoppedTurn) || (why === 'aborted' && this.rpc.turn))) {
        this.transportFailure = err;
        if (why !== 'aborted') err.infrastructure = true;
        this.kill();
        // No snapshot/commit can race an unacknowledged task still running in the old backend.
        Promise.resolve(this.rpc.stopped).then(() => p.reject(err));
      } else p.reject(err);
    } else p.resolve(value);
  }

  // Esc interrupts a running turn in all three TUIs. `turnStartedAt`: when the interrupted turn began (agy, see below).
  interrupt(turnStartedAt = null) {
    if (this.rpc) { this.rpc.interrupt().catch((err) => { if (this.pending) this.finish(err, 'transport'); }); return; }
    if (this.state === 'exited' || !this.pty) return;
    // The pipe can close before onExit arrives. The pending turn must still settle through finish / the abort fallback.
    try { this.pty.write(ESC); } catch { /* terminal is already closing */ }
    // agy: Esc stops the model, not the commands it moved to the background; they would go on changing the workspace after the
    // app moved on, and agy would wake the model again when they end. The processes this turn started are ended as well, like a
    // foreground command of the other engines.
    this.stopTurnChildren(turnStartedAt);
  }

  // End the turn the app is waiting for, now: Esc, and if the agent does not report the interruption itself soon, give up on it.
  // A message that is still waiting to be sent (terminal not ready, a dialog open) is cancelled instead: it is never typed.
  abortTurn(fallbackMs = this.abortFallbackMs) {
    if (!this.pending) {
      if (this.submitting && !this.submitting.signal.aborted) { this.submitting.abort(); return true; }
      return false;
    }
    const p = this.pending;
    // once per turn: a second Esc right after the first opens the rewind / backtrack menu in both programs
    if (this.abortingTurn === p) return true;
    this.abortingTurn = p;
    clearTimeout(p.sendTimer);          // Esc before submission must not be followed by a delayed Enter
    this.interrupt(p.startedAt);
    clearTimeout(this.abortTimer);
    this.abortTimer = setTimeout(() => { if (this.pending === p) this.finish(Object.assign(new Error('turn aborted: interrupted by the app'), { code: 'aborted' }), 'aborted'); }, fallbackMs);
    return true;
  }

  // kill(), then wait until the terminal has really gone (its pseudo-console is torn down by native code that is still running
  // right after kill() returns; exiting the process in that window can leave it unable to exit). Never waits longer than timeoutMs.
  // The bundled ConPTY reports the exit about 3 s after kill() (measured), so the limit sits above that.
  killAndWait(timeoutMs = 5000) {
    if (this.state === 'exited' || !this.pty) { this.kill(); return Promise.all([this.rpc?.stopped, this.termination]).then(() => {}); }
    const terminalClosed = new Promise((resolve) => {
      const timer = setTimeout(resolve, timeoutMs);
      this.once('exit', () => { clearTimeout(timer); setTimeout(resolve, 150); });
      this.kill();
    });
    return Promise.all([terminalClosed, this.rpc?.stopped, this.termination]).then(() => {});
  }

  // node-pty's bundled ConPTY closes its output reader (a worker thread and a pipe) only when more output arrives after the end;
  // when none does, both stay open and the app's process can never exit (measured). They are closed here once the terminal has
  // ended, the pipe a second later so the last output still arrives.
  releaseConpty() {
    const agent = this.pty && this.pty._agent;
    if (!agent || !agent._useConptyDll) return;
    try { agent._conoutSocketWorker.dispose(); } catch { /* already closed */ }
    setTimeout(() => { try { agent._outSocket.destroy(); } catch { /* already closed */ } }, 1000);
  }

  // Timers and the screen mirror must not outlive the terminal (they would keep the process alive and leak on every restart).
  release() {
    this.processMonitor?.stop();
    clearInterval(this.screenTimer);
    clearTimeout(this.abortTimer);
    clearTimeout(this.daTimer);
    if (this.pending) clearTimeout(this.pending.sendTimer);
    if (!this.screenDisposed) { this.screenDisposed = true; try { this.screen.dispose(); } catch { /* already gone */ } }
  }

  kill() {
    if (this.killRequested) return this.termination;
    this.killRequested = true;
    if (this.rpc) this.rpc.stop();
    this.release();
    if (this.watcher) this.watcher.stop();
    if (this.state === 'exited' || !this.pty) return;
    // the programs a terminal started (a test runner, a dev server) go with it; done in the background, so the window never waits for it
    if (process.platform === 'win32') this.termination = terminateOwned(this.pty, { closeNative: () => this.pty.kill() });
    else { try { this.pty.kill(); } catch { /* already gone */ } }
    return this.termination;
  }
}

module.exports = { AgentSession, stripAnsi, dialogOnScreen, parseDialog, agyStartProblem };
