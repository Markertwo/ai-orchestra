'use strict';
// Owns the two terminals (lead and worker) and the run that drives them. Pure Node (no Electron) so it can be tested.
//
//   startTerminals(cfg)  open the two real terminals with their role-specific boundaries
//   startRun(cfg)        send a goal: the conductor relays between them until done / blocked / a limit
//   write / resize       keystrokes and size from the terminal widgets
// Events: 'term-data' {role,data} | 'term-state' {role,...} | 'event' (conductor events) | 'run-exit'
//
// Every conversation of the app (several per window, see main.js) has a manager of its own. What two of them must not share (a
// workspace with a run going in it, an agent conversation, a live run) is claimed in the `claims` they all get (see claims.js); a
// refusal names the conversation that has it ("<window>.<session>"), so the window can switch to it.
const { EventEmitter } = require('node:events');
const fs = require('node:fs');
const path = require('node:path');
const { terminalSession, terminalRoles, isTerminalReply, mouseReport, wheelToBottom } = require('./terminal-access');
const { SIDE_RULES, SIDE_TIMEOUT_MS, sideQuestion, askClaude } = require('./side-question');
const { selectStrategy } = require('./strategy-step');
const { extendRounds: extendConductorRounds } = require('./round-controls');
const orchestrationPause = require('./orchestration-pause');
const inputOwnership = require('./input-ownership');
const { ROLES, validateRole, buildLaunch, preflight, probe, sandboxPipes, setupElevatedSandbox, needsHookSnapshot } = require('./engines');
const { AgentSession } = require('./pty-session');
const { Conductor, resumeProblem, reserveRunId } = require('./conductor');
const gitops = require('./gitops');
const { loadRun, readState, readReport, threadDigest, threadAgents, threadCosts, threadUsage, ID_PATTERN } = require('./history');
const { defaultHomes, findSession } = require('./agent-sessions');
const { Claims, folderKey, realFolder, wsKey, threadKey, runKey } = require('./claims');
const { normalizeRunOptions } = require('./run-config');
const { suggestChecks } = require('./workspace-files');
const { RunStore, STATE_VERSION, atomicWrite } = require('./run-store');
const { WorkerRegistry, normalizeTeam } = require('./worker-registry');
const { writeLaunchReceipt } = require('./launch-receipt');
const { createHookSnapshot } = require('./hook-snapshot');
const { reportDataFromState, reconcileReports } = require('./run-reports');
const { writeReport } = require('./report');
const { publicContent } = require('./public-content');
const { APP_ROOT, assertNotAppFolder, admitWorkspace, sampleResources, resourceAdmission } = require('./run-admission');
const { captureBaseline } = require('./workspace-baseline');
const { isFolderRef } = require('./folder-history');
const { planFolderUndo, applyFolderUndo } = require('./folder-undo');
const { consumeSelfDevelopment } = require('./self-dev-authorization');
const { observeStartup, preserveStartupFailure, retainRetiredWorker } = require('./worker-startup');
const { stopWorker } = require('./worker-control');

const text = (value, name, { required = false, max = 20000 } = {}) => {
  if (value === undefined || value === null || value === '') {
    if (required) throw new Error(`${name} is required`);
    return '';
  }
  if (typeof value !== 'string') throw new Error(`${name} must be a string`);
  if (value.length > max) throw new Error(`${name} is too long`);
  if (value.includes('\0')) throw new Error(`${name} contains a NUL byte`);
  return value;
};
const num = (value, lo, hi, fallback) => {
  const n = Number(value);
  return Number.isFinite(n) ? Math.min(hi, Math.max(lo, n)) : fallback;
};

// Each terminal start leaves a small folder of hook events and audit lines; the old ones are not needed.
const SESSION_KEEP_MS = 7 * 86400000;
const ADMISSION_REUSE_MS = 10 * 1000;     // see admitWorkspace
const activeSessionDirs = new Set();
const isWithinPath = (root, target) => {
  const rel = path.relative(root, target);
  return rel === '' || (rel !== '..' && !rel.startsWith(`..${path.sep}`) && !path.isAbsolute(rel));
};
function pruneOldDirs(dir, keepMs) {
  let names = [];
  try { names = fs.readdirSync(dir); } catch { return 0; }
  let removed = 0;
  for (const name of names) {
    const full = path.join(dir, name);
    try {
      if ([...activeSessionDirs].some((active) => isWithinPath(full, active))) continue;
      if (Date.now() - fs.statSync(full).mtimeMs > keepMs) { fs.rmSync(full, { recursive: true, force: true }); removed++; }
    } catch { /* in use or already gone */ }
  }
  return removed;
}

function checkWorkspace(workspace) {
  const ws = text(workspace, 'workspace', { required: true, max: 1000 });
  let st = null;
  try { st = fs.statSync(ws); } catch { /* reported below */ }
  if (!st) throw new Error(`工作目录不存在：${ws}`);
  if (!st.isDirectory()) throw new Error(`工作目录不是文件夹：${ws}`);
  try { return realFolder(ws); }
  catch (e) { throw new Error(`无法解析工作目录真实路径：${ws} (${e.message})`); }
}

// What a `git reset --hard base` from `final` would overwrite that git cannot give back: the files the run DELETED are written
// again, so anything that now sits at such a path (or a file where one of its folders must be) and is not a file the run itself
// committed is someone else's, typically an ignored file created after the run. Returns those paths.
async function undoConflicts(ws, base, final) {
  const split = (out) => out.split('\0').filter(Boolean);
  const deleted = split(await gitops.gitStrict(ws, ['diff', '--name-only', '-z', '--no-renames', '--diff-filter=D', base, final]));
  if (!deleted.length) return [];
  const fold = (p) => (process.platform === 'win32' || process.platform === 'darwin' ? p.toLowerCase() : p);
  const tracked = new Set(split(await gitops.gitStrict(ws, ['ls-tree', '-r', '--name-only', '-z', final])).map(fold));
  const out = new Set();
  const exists = (rel) => {
    try { return fs.lstatSync(path.join(ws, rel)); } catch (e) {
      if (e.code === 'ENOENT' || e.code === 'ENOTDIR') return null;
      throw e;
    }
  };
  // Restoring a file can replace a directory created by the run. Its tracked children are recoverable; any ignored or
  // untracked descendants are not. Never follow directory junctions while checking the contents.
  const checkContents = (rel, st) => {
    if (st.isDirectory() && !st.isSymbolicLink()) {
      for (const name of fs.readdirSync(path.join(ws, rel))) {
        const child = `${rel}/${name}`;
        const entry = exists(child);
        if (entry) checkContents(child, entry);
      }
    } else if (!tracked.has(fold(rel))) out.add(rel);
  };
  for (const rel of deleted) {
    const parts = rel.split('/');
    for (let i = 1; i < parts.length; i++) {                // a file where one of its folders has to be created
      const dir = parts.slice(0, i).join('/');
      const st = exists(dir);
      if (st && !st.isDirectory() && !tracked.has(fold(dir))) out.add(dir);
    }
    // something at the path itself (a case-only rename on Windows finds the run's own file there: that one is fine)
    const entry = exists(rel);
    if (entry) checkContents(rel, entry);
  }
  return [...out].sort();
}

// What an undo resets: [{ dir, base, final, label }], outermost first, after checking that each repository is exactly where the run
// left it. A nested repository (a project with its own .git inside the workspace) keeps its files out of the workspace commits, so
// resetting the workspace alone would leave the run's changes inside it.
async function undoPlan(ws, base, final, label, depth = 0) {
  if (isFolderRef(base) || isFolderRef(final)) return [planFolderUndo(ws, base, final)];
  const where = label ? `子仓库 ${label}` : '工作目录';
  const head = (await gitops.gitStrict(ws, ['rev-parse', 'HEAD'])).trim();
  if (head !== final) throw new Error(`${where}在这次运行之后又有了新的提交，为了不丢掉它们，不自动撤销。请自己用 git 处理`);
  const dirty = (await gitops.gitStrict(ws, ['status', '--porcelain', '--untracked-files=all'])).trim();
  if (dirty) throw new Error(`${where}里有这次运行之后的未提交改动，为了不丢掉它们，不自动撤销`);
  const conflicts = await undoConflicts(ws, base, final);
  if (conflicts.length) {
    throw new Error(`撤销会覆盖${label ? `子仓库 ${label} 里` : ''}不受 git 跟踪的文件（例如被 .gitignore 忽略、在运行之后才出现的）：${conflicts.slice(0, 5).join('、')}${conflicts.length > 5 ? ` 等 ${conflicts.length} 个` : ''}。为了不丢掉它们，不自动撤销；先把它们移走再试`);
  }
  const plan = [{ dir: ws, base, final, label }];
  for (const n of await gitops.nestedChanges(ws, base, final)) {
    const sub = label ? `${label}/${n.path}` : n.path;
    if (gitops.ZERO.test(n.old) || gitops.ZERO.test(n.new)) continue;     // added or removed as a whole: the folder itself stays
    if (depth >= 3 || !gitops.isRepoDir(path.join(ws, n.path))) throw new Error(`子仓库 ${sub} 无法读取，不自动撤销`);
    plan.push(...await undoPlan(path.join(ws, n.path), n.old, n.new, sub, depth + 1));
  }
  return plan;
}

// The roles a person switches to continue a held run (run-hold.js): { role: { role: <validated config>, from } } for the ones
// that really change. Only the role whose account stopped may change, and the worker only while no extra Worker seat of the old
// template is still open (their template is frozen with the run). Throws in words the window shows.
function switchedRoles(st, switched) {
  if (!switched) return {};
  if (typeof switched !== 'object' || Array.isArray(switched)) throw new Error('invalid roles');
  const out = {};
  for (const [role, want] of Object.entries(switched)) {
    if (!ROLES.includes(role)) throw new Error('invalid role');
    if (!st.hold || st.hold.role !== role) throw new Error(`只能给暂停的角色换引擎或模型${st.hold ? `（这次运行是因为${role === 'lead' ? '执行者' : '领导'}的账户停下的）` : '（这次运行不是因为账户额度暂停的）'}`);
    const prev = st.config.roles[role] || {};
    const next = validateRole({ ...prev, engine: want && want.engine, model: want && want.model || '', effort: want && want.effort || '', speed: want && want.speed || '' }, role);
    const role0 = role === 'worker' ? { ...next, network: Boolean(prev.network), permission: prev.permission || next.permission } : { engine: next.engine, model: next.model, effort: next.effort, speed: next.speed };
    if (role0.engine === prev.engine && (role0.model || '') === (prev.model || '') && (role0.effort || '') === (prev.effort || '') && (role0.speed || 'standard') === (prev.speed || 'standard')) continue;
    if (role === 'worker' && (st.workerRegistry?.slots || []).some((s) => s.workerId !== 'worker-1' && !['retired', 'failed', 'exited'].includes(s.lifecycle))) throw new Error('还有额外的执行者没有收束，不能换执行者的引擎；请先按原设置继续并收束它们');
    out[role] = { role: role0, from: { engine: prev.engine, model: prev.model || '' } };
  }
  return out;
}

// The conversation a request asks to carry on (a plain id), or null.
function threadOf(cfg) {
  const id = cfg && cfg.threadId;
  if (id === undefined || id === null || id === '') return null;
  if (typeof id !== 'string' || !ID_PATTERN.test(id)) throw new Error('invalid thread id');
  return id;
}

// Shown when the worker's sandbox cannot start programs with pipes. `setup`: what is known about Codex's elevated sandbox.
const pipeDiagnosis = (setup) => 'Codex 执行者的 Windows 沙箱不允许沙箱里的程序用管道启动子进程（启动前实测：spawn EPERM）。' +
  '这会让执行者运行的 node / git / Playwright 脚本、npm test 一类命令失败，原因在环境，不在任务本身。\n\n可以这样处理：\n' +
  (setup === 'failed'
    ? '1. Codex 的提升沙箱已经设置过，但这次实测仍然失败；可以再试一次“启用提升沙箱”，或把执行者换成 Claude Code；\n'
    : '1. 启用 Codex 的提升沙箱（推荐）：app 会运行 Codex 自带的设置，Windows 弹出一次管理员授权，同意后自动重新检测并启动；不修改你的 Codex 配置文件；\n') +
  '2. 把执行者换成 Claude Code（它不在这个沙箱里）；\n' +
  '3. 仍然启动：只适合不需要运行这些子进程的任务。两个智能体都会被告知这个限制，遇到时停下来报告，不会反复重试。';
const cancelledLaunch = () => Object.assign(new Error('启动已取消'), { cancelled: true });
// Something another window has: `owner` names that window, so the app can bring it forward.
const elsewhere = (message, owner) => Object.assign(new Error(message), { code: 'elsewhere', owner });
let managerCount = 0;

class TerminalManager extends EventEmitter {
  // overrides: { claude: {file, prefix}, codex: {...} } replaces the programs (tests only)
  // agentHomes: where Claude Code and Codex keep their own conversations ({ claude, codex }; the programs' own folders by default)
  // claims/owner: shared by the managers of all windows (a manager on its own claims in a private map)
  constructor({ runsDir, sessionsDir, overrides = null, agentHomes = null, claims = null, owner = null, lessonStore = null,
    resourceSampler = sampleResources, resourceLimits = {}, protectedAppRoots = [] } = {}) {
    super();
    this.claims = claims || new Claims();
    this.owner = owner === null || owner === undefined ? `m${++managerCount}` : owner;
    this.lessonStore = lessonStore;
    this.threadHeld = null;         // the conversation this manager has claimed
    this.wsHeld = null;             // the workspace claimed for the run being launched or going
    this.agentHomes = agentHomes || defaultHomes();
    this.runsDir = runsDir;
    this.sessionsDir = sessionsDir;
    this.overrides = overrides;
    this.resourceSampler = resourceSampler;
    this.resourceLimits = resourceLimits;
    this.protectedAppRoots = protectedAppRoots;
    this.sessions = null;           // { lead, worker } while the terminals are open
    this.workerRegistry = null;
    this.workerStartupFailures = new Map();
    this.retiredWorkers = new Map();
    this.sessionDir = null;
    this.signature = '';
    this.conductor = null;
    this.running = false;
    this.runCompletion = null;     // includes Conductor.finish(), final RunStore writes, and run-exit
    this.runHandoffs = [];
    this.shutdownPromise = null;
    this.shuttingDown = false;
    this.liveThread = null;         // the conversation the lead terminal remembers
    this.openedFor = null;          // the conversation the open terminals were opened to carry on (null: a new one)
    this.resumed = { lead: false, worker: false };    // which terminals opened an earlier conversation of the agent again
    this.memoryReports = new Map();
    this.reportRecovery = reconcileReports(this.runsDir, { isLive: id => this.claims.holder(runKey(id)) !== null, onReport: (id, r) => this.rememberReport(id, r) });
  }

  get open() { return Boolean(this.sessions) && ROLES.every((r) => this.sessions[r].state !== 'exited'); }

  info() {
    const states = {};
    for (const role of terminalRoles(this)) states[role] = this.stateOf(role);
    for (const role of this.workerStartupFailures.keys()) if (!states[role]) states[role] = this.stateOf(role);
    for (const role of this.retiredWorkers.keys()) if (!states[role]) states[role] = this.stateOf(role);
    return {
      open: this.open, running: this.running, launching: Boolean(this.launching), runId: this.conductor ? this.conductor.runId : null, terminals: states,
      resumed: { ...this.resumed }, thread: this.openedFor, currentThread: this.liveThread || this.openedFor || null, lastRunId: this.lastRunId || null,
      // what is pending right now (a task waiting for approval, a state that cannot be saved...): a reloaded page shows it from here
      run: this.conductor ? this.conductor.snapshot() : null,
      workspace: this.roles ? this.roles.workspace : null,
      // the folder and team the open terminals were started with (a window switching to this conversation shows them)
      config: this.sessions && this.roles ? this.roles : null,
      workerSlots: this.workerRegistry ? this.workerRegistry.snapshot() : null,
    };
  }

  // ---- what this window holds, as far as the other windows are concerned ---------------------------
  // The conversation the terminals hold (null: none). Refused when another window holds it.
  holdThread(id) {
    if (id === this.threadHeld) return;
    if (id) {
      const other = this.claims.claim(threadKey(id), this.owner);
      if (other !== null) throw elsewhere('这个对话已经在别处打开了（另一个窗口，或这个窗口里的另一个对话）', other);
    }
    if (this.threadHeld) this.claims.release(threadKey(this.threadHeld), this.owner);
    this.threadHeld = id || null;
  }

  // The window that has conversation `id` open, when it is another one: { owner }, or null.
  threadOwner(id) {
    const h = this.claims.holder(threadKey(id));
    return h === null || h === this.owner ? null : { owner: h };
  }

  claimWorkspace(ws) {
    const key = wsKey(folderKey(ws, { allowMissing: false }));
    const other = this.claims.claim(key, this.owner);
    if (other !== null) throw elsewhere('另一个对话正在这个工作目录里运行；同一个目录同一时间只能有一次运行（两次运行会提交进同一个仓库、互相干扰边界核验）。等它结束，或换一个工作目录', other);
    if (this.wsHeld && this.wsHeld !== key) this.claims.release(this.wsHeld, this.owner);
    this.wsHeld = key;
  }

  releaseWorkspace() {
    if (this.wsHeld) this.claims.release(this.wsHeld, this.owner);
    this.wsHeld = null;
  }

  // Whether another window has a live run of this id.
  runElsewhere(runId) {
    const h = this.claims.holder(runKey(runId));
    return h !== null && h !== this.owner;
  }

  // What the window shows next to the input before you send: does the folder exist, is it a repository, how many uncommitted
  // changes would be committed as a checkpoint first, is another window running there. Read-only; never throws (a problem is a field).
  async workspaceStatus(workspace) {
    const out = { workspace: '', exists: false, repo: false, dirty: null, runningElsewhere: false, error: '' };
    let ws;
    try { ws = checkWorkspace(workspace); } catch (e) { out.error = e.message; return out; }
    out.workspace = ws;
    out.exists = true;
    const h = this.claims.holder(wsKey(ws));
    out.runningElsewhere = h !== null && h !== this.owner;
    out.repo = gitops.isRepoDir(ws);
    try { out.checks = suggestChecks(ws); } catch { out.checks = []; }    // verify commands the project defines (offered when none is set)
    if (out.repo) {
      try { out.dirty = (await gitops.uncommitted(ws)).length; } catch (e) { out.error = e.message; }
    }
    return out;
  }

  stateOf(role) {
    if (this.retiredWorkers.has(role)) return this.retiredWorkers.get(role).state;
    const failure = this.workerStartupFailures.get(role)?.metadata;
    if (failure) return { state: 'exited', engine: failure.engine, observed: failure.observed,
      startupFailure: failure, activity: null, attention: false, dialog: null };
    const s = this.sessions && this.sessions[role];
    return s ? { state: s.state, activity: s.activity, transport: s.rpc ? 'app-server' : 'terminal', attention: s.attention, dialog: s.dialog || null, engine: s.engine, observed: s.observed, expect: s.launch.expect, usage: s.usage, quota: s.quota,
      ...(s.policyViolation ? { stoppedFor: 'model_process' } : {}) } : { state: 'closed' };
  }

  validateTerminals(cfg) {
    if (!cfg || typeof cfg !== 'object') throw new Error('config must be an object');
    const workspace = this.assertWorkspace(cfg.workspace);
    return { workspace, lead: validateRole(cfg.lead, 'lead'), worker: validateRole(cfg.worker, 'worker') };
  }

  // The quick check (the folder is not the App, in it or above it). Anything that starts a terminal or a run also awaits
  // admitWorkspace, which lists the whole folder for aliases into the App.
  assertWorkspace(workspace) {
    return assertNotAppFolder(checkWorkspace(workspace), [APP_ROOT, ...this.protectedAppRoots]);
  }

  // One listing serves a launch: the run start and the terminal start it leads to check the same folder within seconds.
  async admitWorkspace(workspace) {
    const directory = this.assertWorkspace(workspace), roots = [APP_ROOT, ...this.protectedAppRoots];
    const key = JSON.stringify([directory, roots]);
    if (this.admitted?.key === key && Date.now() - this.admitted.at < ADMISSION_REUSE_MS) return directory;
    await admitWorkspace(directory, roots);
    this.admitted = { key, at: Date.now() };
    return directory;
  }

  // Opens both terminals (or keeps them if nothing that matters has changed). One start at a time: a second request waits for
  // the first, then sees the terminals it opened.
  // `signal` (the launch of a run) cancels the start: no terminal is created once it has fired. kill() cancels any start.
  async startTerminals(cfg, { signal, workerState = null } = {}) {
    if (this.shuttingDown) throw new Error('terminal manager is shutting down');
    if (this.running) throw new Error('a run is in progress; stop it before changing the terminals');
    const v = this.validateTerminals(cfg);
    const thread = threadOf(cfg);
    const epoch = this.startEpoch || 0;
    while (this.starting) await this.starting.catch(() => {});
    if (epoch !== (this.startEpoch || 0) || (signal && signal.aborted)) throw cancelledLaunch();
    if (this.running) throw new Error('a run is in progress; stop it before changing the terminals');
    const team = normalizeTeam(cfg);
    const signature = JSON.stringify(v);
    // open terminals fit when nothing that matters changed and they already hold the conversation asked for (or none is asked for)
    if (this.open && signature === this.signature && (!thread || thread === this.openedFor || thread === this.liveThread)) { this.workerRegistry?.configure(team); return this.info(); }
    // a conversation another window holds is not opened twice (the same agent session would run in two programs)
    if (thread) { const o = this.threadOwner(thread); if (o) throw elsewhere('这个对话已经在别处打开了，切换过去就能看到它', o.owner); }
    const ac = new AbortController();
    const relay = () => ac.abort();
    if (signal) signal.addEventListener('abort', relay, { once: true });
    this.startAbort = ac;
    this.starting = this.openTerminals(v, signature, ac.signal, thread, { allowPipeLimit: cfg.allowPipeLimit === true, team, workerState });
    try { return await this.starting; } catch (e) {
      // a start that failed or was cancelled before any terminal existed holds no conversation
      if (!this.sessions && !this.running) { this.holdThread(null); this.openedFor = null; this.liveThread = null; }
      throw e;
    } finally {
      this.starting = null;
      if (this.startAbort === ac) this.startAbort = null;
      if (signal) signal.removeEventListener('abort', relay);
    }
  }

  // The earlier conversations of the agents that a thread used, as far as they still exist: { lead, worker } of { sessionId, file } | null.
  resolveResume(v, thread) {
    const none = { lead: null, worker: null };
    this.sessionResets = [];
    if (!thread) return none;
    let agents;
    try { agents = threadAgents(this.runsDir, thread, v); } catch { return none; }
    const refs = { lead: findSession(this.agentHomes, agents.lead), worker: findSession(this.agentHomes, agents.worker) };
    this.sessionResets = ROLES.filter(role => agents[role] && !refs[role]);
    return refs;
  }

  // `thread`: the conversation to carry on. Each role then opens ITS OWN earlier conversation again with the agent's own resume
  // (`claude --resume`, `codex resume`), so the terminal is the one that was there before; a role whose conversation the agent no
  // longer has opens a new one (and the lead is then told what came before, see launch).
  async openTerminals(v, signature, signal, thread = null, { allowPipeLimit = false, team = normalizeTeam(), workerState = null } = {}) {
    await this.admitWorkspace(v.workspace);      // inside the start a second request waits for, so starts stay in order
    if (signal.aborted) throw cancelledLaunch();
    let sample; try { sample = this.resourceSampler(); } catch { sample = null; }
    this.lastAdmission = resourceAdmission(sample, this.resourceLimits);
    if (!this.lastAdmission.allowed) throw Object.assign(new Error(this.lastAdmission.reason), { code: 'resource_insufficient', admission: this.lastAdmission });
    this.closeTerminals({ cancelStarts: false });
    this.holdThread(thread);        // (checked by startTerminals; a window that took it in the meantime makes this throw)
    this.liveThread = null;         // brand-new terminals remember nothing
    this.openedFor = thread;
    const refs = this.resolveResume(v, thread);
    this.resumed = { lead: Boolean(refs.lead), worker: Boolean(refs.worker) };
    if (refs.lead) this.liveThread = thread;
    pruneOldDirs(this.sessionsDir, SESSION_KEEP_MS);
    // ask the installed programs what they can do without blocking the window (buildLaunch then finds the answers ready)
    if (!this.overrides) await preflight([v.lead.engine, v.worker.engine], { workspace: v.workspace });
    if (signal && signal.aborted) throw cancelledLaunch();       // stopped or killed while the programs were being asked
    // a CLI version the app cannot control (no hooks, no way to refuse sub-agents) is refused here, before any terminal opens
    const cli = {};
    if (!this.overrides) {
      for (const engine of new Set([v.lead.engine, v.worker.engine])) {
        cli[engine] = probe(engine);
        if (!cli[engine].orchestrable) throw new Error(`${cli[engine].label} ${cli[engine].version || ''}：不能自动编排（${cli[engine].problems.join('；')}）`);
      }
      this.environment = await this.workerEnvironment(v, allowPipeLimit, signal);
    } else this.environment = null;
    const base = path.join(this.sessionsDir, `${Date.now()}-${String(this.owner).replace(/[^\w-]/g, '')}`);     // windows start terminals in parallel
    fs.mkdirSync(base, { recursive: true });
    const hookSnapshot = [v.lead.engine, v.worker.engine].some(needsHookSnapshot) ? createHookSnapshot(base) : null;
    if (hookSnapshot) {
      const workspaceKey = folderKey(v.workspace, { allowMissing: false });
      const snapshotKey = folderKey(hookSnapshot.directory, { allowMissing: false });
      if (isWithinPath(workspaceKey, snapshotKey)) throw new Error('会话 hook 快照目录与可写工作目录重合，拒绝启动');
    }
    const sessions = {};
    for (const role of ROLES) {
      const dir = path.join(base, role);
      fs.mkdirSync(dir, { recursive: true });
      const c = v[role];
      const launch = buildLaunch({
        engine: c.engine, role, workspace: v.workspace, model: c.model, effort: c.effort, speed: c.speed, network: role === 'worker' && c.network, permission: c.permission,
        paths: { events: path.join(dir, 'events.jsonl'), audit: path.join(dir, 'audit.jsonl'), guardConfig: path.join(dir, 'guard.json'), hooks: hookSnapshot && hookSnapshot.files, hookSnapshot },
        resume: refs[role],
        override: this.overrides && this.overrides[c.engine],
        windowsSandbox: role === 'worker' ? this.environment?.windowsSandbox || null : null,
      });
      if (cli[c.engine]) launch.cli = cli[c.engine];
      sessions[role] = new AgentSession({ role, engine: c.engine, launch, autoTrust: true, ...(this.overrides ? { settleMs: 200, acceptMs: 15000 } : {}) });
    }
    this.sessions = sessions;
    this.workerStartupFailures.clear();
    this.retiredWorkers.clear();
    this.sessionDir = base;
    activeSessionDirs.add(base);
    this.signature = signature;
    this.roles = v;
    try {
      const registryGeneration = {}; this.workerRegistryGeneration = registryGeneration;
      this.workerRegistry = new WorkerRegistry({ primary: sessions.worker, workspace: folderKey(v.workspace), template: v.worker, ...team, state: workerState,
        persist: snapshot => {
          atomicWrite(path.join(base, 'worker-registry.json'), JSON.stringify(snapshot, null, 2));
          if (this.workerRegistryGeneration === registryGeneration && this.conductor) { this.conductor.st.workerRegistry = snapshot; this.conductor.saveState(); this.conductor.assertPersistence(); }
        },
        admit: options => { let available; try { available = this.resourceSampler(); } catch { available = null; } return resourceAdmission(available, { ...this.resourceLimits, ...options }); },
        factory: spec => this.openRegisteredWorker(spec),
      });
      this.workerRegistry.on('failure', error => { if (this.workerRegistryGeneration === registryGeneration && this.conductor) this.conductor.recordStorageFailure(error, { sourceEvent: 'worker_registry' }); });
      this.workerRegistry.on('changed', snapshot => {
        if (this.workerRegistryGeneration !== registryGeneration) return;
        for (const slot of snapshot.slots) if (slot.lifecycle === 'retired' && slot.workerId !== 'worker-1') {
          const retained = retainRetiredWorker(this, slot);
          delete this.sessions?.[slot.workerId];
          // the seat's exit was shown as it happened; now the window learns it was closed on purpose
          if (retained) this.emit('term-state', { role: slot.workerId, workerId: slot.workerId, ...this.stateOf(slot.workerId) });
        }
        if (this.conductor) this.conductor.workerRegistryChanged(snapshot);
        this.emit('worker-state', snapshot);
      });
      for (const role of ROLES) {
        const s = sessions[role];
        s.on('data', (data) => this.emit('term-data', { role, data }));
        const push = () => this.emit('term-state', { role, ...this.stateOf(role) });
        for (const ev of ['state', 'activity', 'attention', 'dialog', 'observed', 'usage', 'quota']) s.on(ev, push);
        s.on('unexpected_exit', (x) => this.reportUnexpectedExit(role, x));
        s.on('pty_reconnect', (x) => this.reportReconnect(role, x));
        s.on('trust_failed', (x) => this.reportTrustFailed(role, s.engine, x));
        s.on('exit', push);
        s.start();
      }
    } catch (e) {
      this.closeTerminals({ cancelStarts: false }); // the first terminal may already be running: never leave one behind when the second fails
      throw e;
    }
    for (const role of ROLES) this.emit('term-state', { role, ...this.stateOf(role) });
    return this.info();
  }

  // A terminal that ended without the App asking: the run log gets its last screen and exit code, the App log one line without
  // any screen text (app.log never keeps what the person or the agents wrote). The session folder keeps exit.json either way.
  reportUnexpectedExit(role, x) {
    if (this.conductor && this.running) { try { this.conductor.emitEvent('terminal_exited', { role, engine: x.engine, exit_code: x.exitCode, was_ready: x.wasReady, after_ms: x.afterMs, state: x.state, dialog: x.dialog, screen: x.screen, ...(x.cause ? { cause: x.cause, backend: x.backend } : {}) }); } catch { /* the run log is best effort here */ } }
    this.emit('terminal-exit', { role, engine: x.engine, exitCode: x.exitCode, wasReady: x.wasReady, afterMs: x.afterMs, dialog: x.dialog ? x.dialog.kind : null, ...(x.cause ? { cause: x.cause } : {}) });
  }

  // The app gave up answering a terminal's folder-trust question (AgentSession.acceptFolderTrust): the dialog stays for the person.
  // Kept as evidence; without it a run that then timed out said only "the terminal did not become ready" (2026-11-16).
  reportTrustFailed(role, engine, x) {
    if (this.conductor && this.running) { try { this.conductor.emitEvent('trust_failed', { role, engine, message: x.message, interrupted: x.interrupted || 0 }); } catch { /* evidence only */ } }
    this.emit('terminal-trust-failed', { role, engine, message: x.message, interrupted: x.interrupted || 0 });
  }

  // The terminal's connection failed before its CLI started and was opened again (see AgentSession.startPty): kept as evidence.
  reportReconnect(role, x) {
    if (this.conductor && this.running) { try { this.conductor.emitEvent('terminal_reconnected', { role, engine: x.engine, attempt: x.attempt, exit_code: x.exitCode, after_ms: x.afterMs, ...(x.cause ? { cause: x.cause, reason: String(x.reason || '').slice(0, 400) } : {}) }); } catch { /* the run log is best effort here */ } }
    this.emit('terminal-reconnect', { role, ...x });
  }

  closeTerminals({ cancelStarts = true } = {}) {
    if (cancelStarts) this.cancelStarts();
    if (!this.running) this.holdThread(null);         // a run still going keeps its conversation until it ends
    if (!this.sessions) return;
    const sessions = this.sessions;
    this.workerRegistry?.stopAccepting(); this.workerRegistry?.detach();
    this.workerRegistryGeneration = null;
    this.sessions = null;
    if (this.sessionDir) activeSessionDirs.delete(this.sessionDir);
    this.sessionDir = null;
    this.signature = '';
    this.liveThread = null;
    this.openedFor = null;
    this.resumed = { lead: false, worker: false };
    for (const [role, session] of Object.entries(sessions)) { session.removeAllListeners(); session.kill(); this.emit('term-state', { role, state: 'closed' }); }
  }

  // Internal control-plane entry: the dispatcher supplies the isolated directory, never model/provider fields.
  async requestWorker(spec = {}) {
    if (Object.keys(spec).some(key => !['workspace', 'reason'].includes(key))) throw new Error('新增Worker不能覆盖模板或携带其他字段');
    const { workspace, reason } = spec;
    if (!this.workerRegistry || !this.sessions || this.shuttingDown) throw new Error('原生 Worker 注册表未打开');
    if (this.running && !['READY', 'LEAD_DECIDING'].includes(this.conductor?.model.state)) throw new Error('请在批次安全点申请 Worker');
    const directory = await this.admitWorkspace(workspace), key = folderKey(directory);
    const overlaps = (a, b) => isWithinPath(a, b) || isWithinPath(b, a);
    if (Object.values(this.sessions).some(s => overlaps(folderKey(s.launch.cwd), key))) throw new Error('新增 Worker 需要独立目录，不能迁移、包含或共用W1目录');
    if (this.sessionDir && overlaps(folderKey(this.sessionDir), key)) throw new Error('新增 Worker 目录不能与受信会话或hook快照重叠');
    return this.workerRegistry.request({ workspace: key, reason });
  }

  async openRegisteredWorker({ workerId, workspace, template, signal: registrySignal }) {
    // the run's stop also ends a start that waits (a login or trust dialog pauses the ready timeout); the registry stays usable
    const runSignal = this.conductor?.ac?.signal, signal = runSignal ? AbortSignal.any([registrySignal, runSignal]) : registrySignal;
    if (signal.aborted || !this.sessions) throw cancelledLaunch();
    const directory = checkWorkspace(workspace), dir = path.join(this.sessionDir, workerId); fs.mkdirSync(dir);
    const hookSnapshot = needsHookSnapshot(template.engine) ? createHookSnapshot(dir) : null;
    const launch = buildLaunch({ engine: template.engine, role: 'worker', workspace: directory, model: template.model, effort: template.effort, speed: template.speed,
      network: template.network, permission: template.permission,
      paths: { events: path.join(dir, 'events.jsonl'), audit: path.join(dir, 'audit.jsonl'), guardConfig: path.join(dir, 'guard.json'), hooks: hookSnapshot?.files, hookSnapshot },
      override: this.overrides && this.overrides[template.engine],
      windowsSandbox: this.environment?.windowsSandbox || null,
    });
    if (!this.overrides) launch.cli = probe(template.engine);
    const session = new AgentSession({ role: 'worker', engine: template.engine, launch, autoTrust: true, ...(this.overrides ? { settleMs: 200, acceptMs: 15000 } : {}) });
    const registry = this.workerRegistry;
    this.sessions[workerId] = session;
    const current = () => this.workerRegistry === registry && this.sessions?.[workerId] === session;
    session.on('data', data => { if (current()) this.emit('term-data', { role: workerId, workerId, data }); });
    const push = () => { if (current()) this.emit('term-state', { role: workerId, workerId, ...this.stateOf(workerId) }); };
    for (const event of ['state', 'activity', 'attention', 'dialog', 'observed', 'usage', 'quota', 'exit']) session.on(event, push);
    session.on('unexpected_exit', (x) => { if (current()) this.reportUnexpectedExit(workerId, x); });
    session.on('trust_failed', (x) => { if (current()) this.reportTrustFailed(workerId, template.engine, x); });
    session.on('pty_reconnect', (x) => { if (current()) this.reportReconnect(workerId, x); });
    const startup = observeStartup(session);
    try {
      session.start();
      await session.waitReady(session.readyTimeoutMs, signal);
      if (signal.aborted) throw cancelledLaunch();
      return session;
    } catch (error) {
      preserveStartupFailure(this, workerId, session, error, startup.observed);
      await session.killAndWait();
      if (this.sessions?.[workerId] === session) delete this.sessions[workerId];
      this.emit('term-state', { role: workerId, workerId, ...this.stateOf(workerId) });
      throw error;
    } finally {
      startup.close();
    }
  }

  stopWorker(input) {
    if (!this.running || !this.conductor) throw new Error('当前没有可停止的 Worker 任务');
    return stopWorker(this.conductor, input);
  }

  // cfg: terminals config + { goal, verify, hideVerify, maxRounds, maxFailures, confirm, maxTokensK, maxStagnation, ...timeouts }
  async startRun(cfg, internal = null) {
    if (this.shuttingDown) throw new Error('terminal manager is shutting down');
    this.assertIdle();
    const options = normalizeRunOptions(cfg);
    // sent as a follow-up in an earlier conversation: the run joins that thread
    if (cfg.threadId !== undefined && cfg.threadId !== null && cfg.threadId !== '') {
      if (typeof cfg.threadId !== 'string' || !ID_PATTERN.test(cfg.threadId)) throw new Error('invalid thread id');
      options.threadId = cfg.threadId;
      const o = this.threadOwner(cfg.threadId);
      if (o) throw elsewhere('这个对话已经在别处打开了，请切换过去接着发送', o.owner);
    }
    this.assertIdle();
    this.claimWorkspace(checkWorkspace(cfg.workspace));
    let ac;
    try {
      ac = this.beginLaunch(); options.runId = reserveRunId(this.runsDir);
      if (internal?.selfDevelopment) {
        options.selfDevelopment = consumeSelfDevelopment(internal.selfDevelopment, this, options.runId, cfg.workspace);
      }
      this.claims.claim(runKey(options.runId), this.owner);
      new RunStore(path.join(this.runsDir, options.runId)).save(publicContent({ v: STATE_VERSION, runId: options.runId, ownerPid: process.pid, status: 'running', phase: 'preflight',
        startedAt: new Date().toISOString(), roundsStarted: 0, usageMeasured: { lead: false, worker: false },
        launcherSnapshot: { phase: 'prepared', noTaskSubmittedAtSnapshot: true },
        config: { ...options, workspace: cfg.workspace, roles: { lead: cfg.lead, worker: cfg.worker } } }));
    } catch (e) {
      if (this.launching === ac) this.launching = null;
      if (options.runId) this.claims.release(runKey(options.runId), this.owner);
      this.releaseWorkspace();
      options.runId ||= `failed-${Date.now()}`;
      this.recordStartFailure(cfg, options, e);
      throw e;
    }
    if (internal && internal.jobId) {
      try {
        const runId = options.runId;
        if (typeof internal.beforeRunMapping !== 'function') throw new Error('job run mapping callback is required');
        options.runId = runId;
        options.jobContext = { jobId: internal.jobId, requestId: internal.requestId, attempt: internal.attempt, launchKey: internal.launchKey };
        writeLaunchReceipt(this.runsDir, runId, options.jobContext, 'prepared');
        await internal.beforeRunMapping({ runId });
      } catch (e) {
        if (options.jobContext) {
          try { writeLaunchReceipt(this.runsDir, options.runId, options.jobContext, 'not_dispatched', e.message); } catch (receiptError) { e.receiptError = receiptError.message; }
        }
        if (this.launching === ac) this.launching = null;
        this.claims.release(runKey(options.runId), this.owner);
        this.releaseWorkspace();
        this.recordStartFailure(cfg, options, e);
        throw e;
      }
    }
    return this.launch(cfg, options, ac);
  }

  assertIdle() { if (this.running || this.launching) throw new Error('a run is already in progress'); }

  // PRD §10.3-1 / AT59: a Codex worker on Windows runs in a sandbox where a program cannot start another one WITH PIPES (spawn
  // EPERM for node, git, Playwright called from scripts). Found before the run, without a model. The start stops with the
  // diagnosis and the ways out, unless the person chose to start anyway (allowPipeLimit): then both agents are told the fact,
  // so the worker reports the limit instead of retrying in an environment where those commands cannot work.
  // Measured while the terminals open (before any of them starts); the run takes it from there.
  async workerEnvironment(v, allowPipeLimit, signal) {
    if (process.platform !== 'win32' || v.worker.engine !== 'codex') return null;
    const pipes = await sandboxPipes(v.workspace);
    if (signal && signal.aborted) throw cancelledLaunch();
    if (pipes.status !== 'eperm') return { pipes: pipes.status, detail: pipes.detail, ...(pipes.windowsSandbox ? { windowsSandbox: pipes.windowsSandbox } : {}) };
    if (allowPipeLimit) return { pipes: 'eperm', detail: pipes.detail, acknowledged: true };
    throw Object.assign(new Error(pipeDiagnosis(pipes.elevatedSetup)), { code: 'env_pipes', elevatedSetup: pipes.elevatedSetup || 'missing' });
  }

  // Runs Codex's own elevated-sandbox setup for this folder and measures again. Refused while a run or a start is going.
  async enableElevatedSandbox(workspace) {
    if (this.running || this.launching || this.starting) throw new Error('a run is in progress; stop it first');
    const directory = await this.admitWorkspace(workspace);
    const result = await setupElevatedSandbox(directory);
    if (result.status !== 'ok') throw new Error(`Codex 的提升沙箱没有启用成功（${result.detail || result.status}）。可以把执行者换成 Claude Code，或在终端运行一次 codex 查看它的提示`);
    return { windowsSandbox: 'elevated', detail: result.detail };
  }

  // A run is "launching" from the moment it is requested until its conductor exists. The controller made here is what a stop,
  // a kill or a shutdown in that window cancels: whatever the launch is waiting for, it does not go on to start the run.
  beginLaunch() {
    this.assertIdle();
    this.launching = new AbortController();
    return this.launching;
  }

  // ---- interrupted runs: continue them, or let them go --------------------------------------------
  // A run whose state.json says "running" while no run is going here was interrupted (the app closed or crashed).
  interruptedRuns() {
    let names = [];
    try { names = fs.readdirSync(this.runsDir); } catch { return []; }
    const out = [];
    for (const id of names) {
      // a run going in this or in another window is not interrupted
      if (!ID_PATTERN.test(id) || (this.conductor && this.conductor.runId === id) || this.claims.holder(runKey(id)) !== null) continue;
      const st = readState(this.runsDir, id);
      if (!st || st.status !== 'running' || !st.config) continue;
      out.push({
        id, goal: String(st.config.goal || '').trim().split('\n')[0].slice(0, 120), workspace: st.config.workspace, round: Number(st.round) || Number(st.roundsStarted) || 0, phase: st.phase,
        maxRounds: st.config.maxRounds, updatedAt: st.updatedAt || st.startedAt || '', roles: st.config.roles, resumable: Boolean(st.checkpointHead),
        ...(st.hold ? { hold: { kind: st.hold.kind, role: st.hold.role, engine: st.hold.engine, model: st.hold.model, resetsAt: st.hold.resetsAt, at: st.hold.at } } : {}),
      });
    }
    // Resumable runs first, then the newest. A start that ended in preflight saved no updatedAt; String(undefined) once sorted it
    // above every real run, so the banner offered only a run that cannot continue (2026-11-07, run 20261107-081708-845000).
    return out.sort((a, b) => Number(b.resumable) - Number(a.resumable) || String(b.updatedAt).localeCompare(String(a.updatedAt)));
  }

  // Can this interrupted run continue now? { ok, reason }
  async resumeCheck(runId) {
    const st = this.interruptedState(runId);
    const reason = await resumeProblem(st.config.workspace, st);
    return { ok: !reason, reason: reason || '' };
  }

  interruptedState(runId) {
    if (typeof runId !== 'string' || !ID_PATTERN.test(runId)) throw new Error('invalid run id');
    if (this.runElsewhere(runId)) throw elsewhere('这次运行正在另一个对话里进行', this.claims.holder(runKey(runId)));
    const st = readState(this.runsDir, runId);
    if (!st || !st.config) throw new Error('这次运行没有保存可以继续的状态');
    if (st.status !== 'running') throw new Error('这次运行已经结束，不能继续');
    return st;
  }

  // Continue an interrupted run in fresh terminals with the roles and limits it had. `extraRounds` raises its round limit.
  // `roles`: { lead | worker: { engine, model, effort, speed } } for a run held because that role's account stopped (run-hold.js):
  // the role continues on another engine or model (a new native session); the worker keeps its network and permission settings.
  async resumeRun(runId, { extraRounds = 0, roles: switched = null } = {}) {
    const st = this.interruptedState(runId);
    const c = st.config;
    const changes = switchedRoles(st, switched);
    this.assertIdle();
    if (c.threadId) { const o = this.threadOwner(c.threadId); if (o) throw elsewhere('这次运行所在的对话已经在别处打开了，请切换过去继续它', o.owner); }
    this.claimWorkspace(checkWorkspace(c.workspace));
    let ac;
    try { ac = this.beginLaunch(); this.claims.claim(runKey(runId), this.owner); } catch (e) { this.releaseWorkspace(); throw e; }
    // checked before any terminal opens, so a refused resume costs nothing (the conductor checks again when it starts)
    let problem;
    try { problem = await resumeProblem(c.workspace, st); } catch (e) { problem = e.message; }
    if (problem || ac.signal.aborted) { if (this.launching === ac) this.launching = null; this.claims.release(runKey(runId), this.owner); this.releaseWorkspace(); throw problem ? new Error(problem) : cancelledLaunch(); }
    const options = {
      runId, goal: c.goal, verify: c.verify || '', verifyChecks: c.verifyChecks || [], verifyTimeoutMs: c.verifyTimeoutMs || 300000, hideVerify: Boolean(c.hideVerify), maxRounds: Math.min(60, (c.maxRounds || 5) + Math.round(num(extraRounds, 0, 30, 0))),
      maxFailures: c.maxFailures || 2, confirm: Boolean(c.confirm), maxTokens: c.maxTokens || 0, maxStagnation: c.maxStagnation === undefined ? 2 : c.maxStagnation,
      leadTimeoutMs: c.leadTimeoutMs || 600000, workerTimeoutMs: c.workerTimeoutMs || 1200000, resume: st,
      multiWorkerEnabled: c.multiWorkerEnabled === true, maxWorkers: c.maxWorkers || 4,
      ...(c.threadId ? { threadId: c.threadId } : {}),
    };
    if (options.maxRounds !== c.maxRounds) {
      (st.roundLimitHistory ||= []).push({
        previous: c.maxRounds, next: options.maxRounds, source: 'user_resume_options', at: new Date().toISOString(),
      });
    }
    st.config.maxRounds = options.maxRounds;
    if (Object.keys(changes).length) {
      for (const [role, to] of Object.entries(changes)) c.roles[role] = to.role;
      st.pendingRoleChanges = Object.fromEntries(Object.entries(changes).map(([role, to]) => [role, { engine: to.role.engine, model: to.role.model || '', from: to.from }]));
      // the frozen Worker template is the new one; seats of the old template can only be history by now (switchedRoles)
      if (changes.worker && st.workerRegistry) st.workerRegistry = { ...st.workerRegistry, allowTemplateChange: true };
    }
    return this.launch({ workspace: c.workspace, lead: c.roles.lead, worker: c.roles.worker, threadId: c.threadId || runId }, options, ac);
  }

  // The run waits for a usage limit to reset (Conductor.waitQuota) and the person does not want to wait: the run is held instead,
  // to be continued later or with another engine for that role (run-hold.js). False when no such wait is going.
  holdQuotaWait() {
    return Boolean(this.running && this.conductor && this.conductor.holdQuotaWait());
  }

  // Give up on an interrupted run: it is marked finished (its commits stay; "undo" works as for any run).
  discardRun(runId) {
    if (this.launching) throw new Error('a run is being started; wait until it is going, or stop it');
    if (this.running && this.conductor && this.conductor.runId === runId) throw new Error('这次运行正在进行，不能当作中断记录放弃；请先停止它');
    const st = this.interruptedState(runId);
    st.status = 'finished';
    st.outcome = { status: 'stopped', text: 'interrupted, not resumed' };
    const store = new RunStore(path.join(this.runsDir, runId));
    const runDir = path.join(this.runsDir, runId);
    const report = writeReport(runDir, reportDataFromState(st, { runDir, status: 'stopped', reason: st.outcome.text }));
    this.rememberReport(runId, report);
    const ev = { v: 1, seq: store.lastSeq + 1, ts: new Date().toISOString(), type: 'run_finished', status: 'stopped', outcome: 'interrupted, not resumed', rounds: st.roundsStarted || 0,
      base_head: st.baseHead, final_head: st.checkpointHead || st.baseHead, run_dir: path.join(this.runsDir, runId), tokens: st.tokens, discarded: true,
      verdict: report.verdict, conclusion: report.json.conclusion, report: report.persistError ? null : 'report.md' };
    store.append(ev);
    store.save(st);
    return { ok: true };
  }

  // The delivery report of a run (null when it has none, e.g. an old or unfinished run).
  rememberReport(runId, report) {
    this.memoryReports.set(runId, report);
    if (this.memoryReports.size > 50) this.memoryReports.delete(this.memoryReports.keys().next().value);
  }
  report(runId) {
    if (typeof runId !== 'string' || !ID_PATTERN.test(runId)) throw new Error('invalid run id');
    const r = this.memoryReports.get(runId);
    return r?.persistError ? { ...r, file: null, dir: path.join(this.runsDir, runId) } : readReport(this.runsDir, runId);
  }
  exportReportFacts(runId) {
    const r = this.report(runId);
    if (!r) throw new Error('没有可导出的报告事实');
    return JSON.stringify(publicContent({ v: 1, runId, delivery: r.json, deliveryMarkdown: r.markdown, observation: r.observation, exportedAt: new Date().toISOString() }), null, 2);
  }

  recordStartFailure(cfg, options, error) {
    if (options.resume || !options.runId) return; // a refused resume must remain resumable, never become a finished attempt.
    const runId = options.runId, dir = path.join(this.runsDir, runId);
    try {
      const st = publicContent({ runId, ownerPid: process.pid, status: 'finished', outcome: { status: error.cancelled ? 'stopped' : 'error', text: error.message },
        config: { goal: options.goal, workspace: cfg.workspace, roles: { lead: cfg.lead, worker: cfg.worker }, mode: options.mode, threadId: options.threadId || runId },
        roundsStarted: 0, usageMeasured: { lead: false, worker: false } });
      const r = writeReport(dir, reportDataFromState(st, { runDir: dir, recoverySnapshot: false }));
      this.rememberReport(runId, r);
      let store = null; try { store = new RunStore(dir); } catch { /* exportable memory facts survive a full/unwritable disk */ }
      let seq = store?.lastSeq || 0;
      const fields = { run_id: runId, thread_id: options.threadId || runId };
      const emit = (type, extra) => { const e = publicContent({ v: 1, seq: ++seq, ts: new Date().toISOString(), type, ...fields, ...extra }); try { store?.append(e); } catch { /* in-memory report remains available */ } this.emit('event', e); };
      try { store?.save(st); } catch { /* surface the original failure and the in-memory facts */ }
      emit('run_preflight_failed', { message: error.message, cancelled: Boolean(error.cancelled), goal: options.goal, workspace: cfg.workspace, work_mode: options.mode, noTaskSubmitted: true });
      emit('delivery_report', { report: r.json, observation: r.observation.json, file: r.persistError ? null : 'report.md' });
      emit('run_finished', { status: st.outcome.status, outcome: error.message, rounds: 0, run_dir: dir, verdict: r.verdict, conclusion: r.json.conclusion,
        run_state: error.cancelled ? 'CANCELLED' : 'FAILED', ...(options.jobContext ? { job: options.jobContext } : {}), report: r.persistError ? null : 'report.md' });
      error.runId = runId;
      this.lastRunId = runId;
    } catch (reportError) { error.reportError = reportError.message; }
  }

  // A file of a run that the window may open: its report, or one of its verify outputs. Nothing else, nothing outside the run's folder.
  runFile(runId, name) {
    if (typeof runId !== 'string' || !ID_PATTERN.test(runId)) throw new Error('invalid run id');
    if (name === 'folder') return path.join(this.runsDir, runId);
    if (typeof name !== 'string' || !/^(report\.md|delivery_report\.(md|json)|app_observation_report\.(md|json)|verify-\d{2,4}-[a-z_]{1,32}\.txt)$/.test(name)) throw new Error('not a file of a run');
    const file = path.join(this.runsDir, runId, name);
    if (!fs.existsSync(file)) throw new Error('这个文件不存在（运行可能还没有写出它）');
    return file;
  }

  async launch(termCfg, options, ac) {
    let conductor;
    try {
      // checked for every run, also a resumed one whose terminals are still open (startTerminals then opens nothing)
      const directory = await this.admitWorkspace(termCfg.workspace);
      if (!options.resume) options.baseline = await captureBaseline(directory);
      if (ac.signal.aborted) throw cancelledLaunch();
      await this.startTerminals({ ...(options.resume ? termCfg : { ...termCfg, threadId: options.threadId }), multiWorkerEnabled: options.multiWorkerEnabled, maxWorkers: options.maxWorkers }, { signal: ac.signal, workerState: options.resume?.workerRegistry || null });
      // a stop that came while the terminals were opening: they stay open (as after any stopped run), the run never starts
      if (ac.signal.aborted || !this.sessions) throw cancelledLaunch();
      // reused terminals: seats an earlier run closed do not belong to this one (a resumed run brings its own)
      // the screens the App kept of them go too; the window drops their tabs when it gets the registry without them
      if (!options.resume) for (const workerId of this.workerRegistry?.forgetEnded?.() || []) {
        this.retiredWorkers.delete(workerId); this.workerStartupFailures.delete(workerId);
        if (this.sessions?.[workerId]) { this.sessions[workerId].removeAllListeners(); delete this.sessions[workerId]; }
      }
      options.environment = this.environment || null;
      options.sessionResets = [...(this.sessionResets || [])];
      // Terminals that already worked on this conversation remember it. Fresh ones (the app was restarted, the roles changed, another
      // conversation was in them) are told what the earlier requests of the conversation did.
      if (options.threadId && !options.resume && options.threadId !== this.liveThread) {
        try { options.earlier = threadDigest(this.runsDir, options.threadId); } catch { /* no earlier work to tell about */ }
      }
      // the conversation's cost so far: the window shows its total, which goes on adding up instead of starting at $0 again
      const tid = options.threadId || (options.resume && options.resume.config && options.resume.config.threadId);
      if (tid) {
        const except = options.resume ? options.resume.runId : null;
        try { options.priorCost = threadCosts(this.runsDir, tid, except); options.priorUsage = threadUsage(this.runsDir, tid, except); } catch { /* shown as this run's cost only */ }
      }
      const roles = {};
      for (const role of ROLES) {
        const c = this.roles[role];
        roles[role] = { engine: c.engine, model: c.model, effort: c.effort, speed: c.speed, ...(role === 'worker' ? { network: c.network, permission: c.permission } : {}), expect: this.sessions[role].launch.expect };
      }
      conductor = new Conductor({ workspace: this.roles.workspace, runsDir: this.runsDir, sessions: this.sessions, roles, lessonStore: this.lessonStore, workerRegistry: this.workerRegistry, ...options,
        createWorker: spec => this.requestWorker(spec), workerLaneRoot: path.join(path.dirname(this.runsDir), 'workspaces', 'orchestra-lanes', options.runId) });
      this.claims.claim(runKey(conductor.runId), this.owner);
      this.holdThread(conductor.threadId);
      if (options.jobContext) writeLaunchReceipt(this.runsDir, options.runId, options.jobContext, 'starting');
    } catch (e) {
      if (conductor) this.claims.release(runKey(conductor.runId), this.owner);
      if (options.runId) this.claims.release(runKey(options.runId), this.owner);
      // No Conductor.run/submit has been called in this try block. The launcher can prove non-delivery.
      if (options.jobContext) {
        try { writeLaunchReceipt(this.runsDir, options.runId, options.jobContext, 'not_dispatched', e.message); }
        catch (receiptError) { e.receiptError = receiptError.message; }
      }
      this.releaseWorkspace();
      this.recordStartFailure(termCfg, options, e);
      throw e;
    } finally { if (this.launching === ac) this.launching = null; }
    this.conductor = conductor;
    this.liveThread = conductor.threadId;
    this.running = true;
    conductor.on('event', (ev) => { if (ev.type === 'delivery_report' && conductor.lastReports) this.rememberReport(conductor.runId, conductor.lastReports); this.emit('event', ev); });
    this.runHandoffs = [];
    this.runCompletion = conductor.run().catch((e) => {
      // an unexpected failure outside the loop's own handling (e.g. git is missing)
      this.emit('event', { v: 1, type: 'run_aborted', synthetic: true, message: e.message, stderr: '' });
      const r = writeReport(conductor.runDir, reportDataFromState(conductor.st,
        { runDir: conductor.runDir, status: 'interrupted', reason: e.message }));
      this.rememberReport(conductor.runId, r);
      this.emit('event', { v: 1, type: 'delivery_report', synthetic: true, run_id: conductor.runId, report: r.json, observation: r.observation.json, file: r.persistError ? null : 'report.md' });
    }).then(async () => {
      // Main-process RunStore/JobStore receipt callbacks register their promises synchronously
      // from the run_finished event. Wait for every persistence attempt before releasing claims.
      const handoffs = this.runHandoffs.splice(0);
      await Promise.allSettled(handoffs);
    }).finally(() => {
      this.running = false;
      this.conductor = null;
      this.claims.release(runKey(conductor.runId), this.owner);
      this.releaseWorkspace();
      if (!this.sessions) this.holdThread(null);       // the terminals were closed while the run was going: the conversation is let go now
      this.lastRunId = conductor.runId;                // what a window switching to this conversation shows in its log
      this.emit('run-exit', { runId: conductor.runId, threadId: conductor.threadId });
    });
    return { ok: true, runId: conductor.runId };
  }

  trackRunHandoff(promise) {
    if (promise && typeof promise.then === 'function') this.runHandoffs.push(Promise.resolve(promise));
  }

  // Stop now: no new step starts, and the agent turn in progress is interrupted (Esc) instead of being waited for.
  // While the run is still being launched, the launch is cancelled instead.
  stopGraceful() {
    if (this.launching) { this.launching.abort(); return true; }
    if (!this.conductor) return false;
    this.conductor.stopGraceful();          // its cancel signal interrupts the turn in progress, whatever stage it is in
    return true;
  }

  // Close both terminals and wait until they have really gone (see AgentSession.killAndWait). Used when the app quits.
  shutdown() {
    if (this.shutdownPromise) return this.shutdownPromise;
    this.shuttingDown = true;
    this.shutdownPromise = this.performShutdown().finally(() => {
      this.shutdownPromise = null;
      // A completed shutdown closes this manager's current resources, but the manager remains reusable.
      this.shuttingDown = false;
    });
    return this.shutdownPromise;
  }

  async performShutdown() {
    this.cancelStarts();
    this.workerRegistry?.stopAccepting();
    await this.workerRegistry?.settled();
    if (this.conductor) this.conductor.stopGraceful();
    if (this.starting) await this.starting.catch(() => {});    // a terminal start in progress ends (cancelled) before we look
    const sessions = this.sessions;
    if (!this.running) this.holdThread(null);
    if (sessions) {
      const results = await Promise.allSettled(Object.values(sessions).map(session => session.killAndWait()));
      const killErrors = results.filter((result) => result.status === 'rejected').map((result) => result.reason);
      // A failed exit confirmation is not a successful shutdown. Retain the
      // session objects, listeners and protected directory so the next shutdown
      // can retry killAndWait against the exact children that remain uncertain.
      if (killErrors.length) throw killErrors[0];
    }
    // PTY exit can trigger Conductor.finish(), which does git/report writes and appends the
    // durable run_finished receipt. Keep its AgentSession listeners alive until that completes.
    const completion = this.runCompletion;
    if (completion) await completion;
    if (sessions) {
      this.workerRegistry?.detach();
      this.workerRegistryGeneration = null;
      for (const session of Object.values(sessions)) session.removeAllListeners();
      for (const role of Object.keys(sessions)) this.emit('term-state', { role, state: 'closed' });
    }
    this.sessions = null;
    if (this.sessionDir) activeSessionDirs.delete(this.sessionDir);
    this.sessionDir = null;
    this.signature = '';
    if (!this.running) this.holdThread(null);
    this.runCompletion = null;
  }

  // Stop everything now: the terminals are closed too, so the run ends with an error outcome.
  kill() {
    this.cancelStarts();
    if (this.conductor) this.conductor.stopGraceful();
    this.closeTerminals();
    return true;
  }

  // A run being launched, and terminals being opened, both give up before they create anything.
  cancelStarts() {
    this.startEpoch = (this.startEpoch || 0) + 1; // also invalidates requests waiting behind the current start
    if (this.launching) this.launching.abort();
    if (this.startAbort) this.startAbort.abort();
  }

  respond(approve, feedback = '') { return this.conductor ? this.conductor.respond(approve, feedback) : false; }
  resolveWorkspaceChange(runId, changeId, choice) { return this.conductor?.runId === runId ? this.conductor.resolveWorkspaceChange(changeId, choice) : false; }
  // the person's answer to the lead's question (the run waits for it and then goes on)
  answer(text) { const t = String(text || '').trim(); return Boolean(t && this.conductor && this.conductor.answer(t)); }

  // A note for the lead of the run going now (see Conductor.addNote).
  // "/btw": a question on the side to the Lead's own conversation, answered in a throwaway read-only fork of it (side-question.js).
  // Nothing of it reaches the run, the Lead's conversation or the reports; the answer goes back to the person only.
  async askSide(text) {
    const question = sideQuestion(text);
    const s = this.sessions?.lead;
    if (!s || s.state === 'closed') throw new Error('领导的终端没有打开：先开始或打开一个对话，再用 /btw 提问');
    const started = Date.now();
    if (s.rpc) {
      const r = await s.rpc.side(question, { rules: SIDE_RULES, timeoutMs: SIDE_TIMEOUT_MS });
      return { ...r, engine: 'codex', seconds: (Date.now() - started) / 1000 };
    }
    if (s.engine === 'claude') return askClaude(s.launch, question);
    throw new Error('这个领导引擎还不支持 /btw');
  }

  addNote(text) {
    if (!this.conductor || !this.running) throw new Error('现在没有正在进行的运行；直接发送就是一条新的请求');
    return this.conductor.addNote(text);
  }

  // The person changes the folders the Worker may change in the run going now (see Conductor.changeScope).
  changeScope(folders) {
    if (!this.conductor || !this.running) throw new Error('现在没有正在进行的运行；可改范围会用于下一次发送');
    return this.conductor.changeScope(Array.isArray(folders) ? folders : []);
  }

  // The person changes the requirement ledger of the run going now (see Conductor.editRequirement).
  editRequirement(op) {
    if (!this.conductor || !this.running) throw new Error('只有运行进行中才能修改需求');
    return this.conductor.editRequirement(op);
  }

  // The person's answer to the dialog on a terminal's screen, picked in the window (see AgentSession.answerDialog).
  async answerDialog(role, choice) {
    const s = terminalSession(this, role);
    if (!s) throw new Error('这个终端没有打开');
    if (s.rpcDialog?.kind === 'input' && choice && typeof choice === 'object') return s.answerDialog({ text: text(choice.text, 'answer', { required: true, max: 4000 }) });
    const c = choice === 'esc' || choice === 'enter' ? choice : Math.round(Number(choice));
    if (c !== 'esc' && c !== 'enter' && !(c >= 1 && c <= 20)) throw new Error('invalid choice');
    return s.answerDialog(c);
  }

  // Whether something here waits for the person: a dialog in a terminal, a task waiting for approval. (Shown in the list.)
  needsYou() {
    const dialog = terminalRoles(this).some(role => terminalSession(this, role).attention);
    return dialog || Boolean(this.conductor && this.conductor.awaiting);
  }

  // ---- looking at, and taking back, what a whole run did ---------------------------------------
  // Where a finished run started and ended, from its own log.
  runSpan(runId) {
    const events = loadRun(this.runsDir, runId);
    const started = events.find((e) => e.type === 'run_started');
    const finished = events.filter((e) => e.type === 'run_finished').pop();
    if (!started || !started.base_head) throw new Error('这条记录没有保存运行前的 git 位置（是旧版本的记录），无法查看或撤销');
    if (!finished) throw new Error('这次运行还没有结束');
    return { workspace: started.workspace, base: started.base_head, final: finished.final_head || started.base_head };
  }

  // Everything the run changed, as one diff (the per-round view only shows the latest commit).
  async runDiff(runId) {
    const s = this.runSpan(runId);
    if (s.base === s.final) return { ...s, stat: '', diff: '', files: [], truncated: false };
    const stat = await gitops.diffStat(s.workspace, s.base, s.final);
    const files = (await gitops.changedFiles(s.workspace, s.base, s.final)).map((f) => `${f.status}\t${f.path}`);
    const diff = await gitops.diffText(s.workspace, s.base, s.final);
    const limit = 400000;
    return { ...s, stat, files, diff: diff.slice(0, limit), truncated: diff.length > limit };
  }

  // The whole run's patch, uncut (for saving to a file; the window shows only its first part).
  async fullDiff(runId) {
    const s = this.runSpan(runId);
    if (s.base === s.final) return '';
    return gitops.diffText(s.workspace, s.base, s.final);
  }

  // A file the run changed, as a full path inside its workspace (to show it in the file manager). Only a file of that run's own change
  // list, only inside the workspace (no '..', no absolute path), and only while it exists.
  async changedFilePath(runId, rel) {
    if (typeof rel !== 'string' || !rel || rel.length > 1000 || rel.includes('\0')) throw new Error('invalid file');
    const s = this.runSpan(runId);
    const files = s.base === s.final ? [] : (await gitops.changedFiles(s.workspace, s.base, s.final)).map((f) => f.path);
    if (!files.includes(rel)) throw new Error('这个文件不在这次运行的改动里');
    const root = path.resolve(s.workspace);
    const full = path.resolve(root, rel);
    if (!full.startsWith(root + path.sep)) throw new Error('这个文件不在工作目录里');
    if (!fs.existsSync(full)) throw new Error('这个文件现在已经不存在了（可能被后来的改动删除，或被撤销了）');
    return full;
  }

  // Put the workspace back to how it was before the run. Refuses unless that is exactly and only the run's own work: HEAD must
  // still be where the run left it, nothing may have changed since, and nothing git does not track (an ignored file, say) may sit
  // where the reset would write. Every git answer used for this is checked: an error is a refusal, never "clean".
  // The run's commits stay reachable under refs/orchestra/undone/<run id>, so an undo can itself be undone.
  async undoRun(runId) {
    if (this.running || this.launching) throw new Error('有一次运行正在进行，先停止它');
    const s = this.runSpan(runId);
    if (s.base === s.final) throw new Error('这次运行没有改动任何东西，没有可撤销的内容');
    if (!fs.existsSync(s.workspace)) throw new Error('工作目录已经不存在');
    const h = this.claims.holder(wsKey(s.workspace));
    if (h !== null) throw elsewhere('另一个对话正在这个工作目录里运行，等它结束后再撤销', h);
    // the workspace and every nested repository the run moved are checked first, then reset innermost first
    const plan = await undoPlan(s.workspace, s.base, s.final, '');
    if (plan[0]?.kind === 'folder') return applyFolderUndo(plan[0], runId);
    const count = (await gitops.gitStrict(s.workspace, ['rev-list', '--count', `${s.base}..${s.final}`])).trim();
    for (const p of plan.reverse()) {
      await gitops.gitStrict(p.dir, ['update-ref', '-m', 'ai-orchestra: undo', `refs/orchestra/undone/${runId}`, p.final]);
      const r = await gitops.git(p.dir, ['reset', '--hard', p.base]);
      if (r.code !== 0) throw new Error(`git reset 失败（${p.label || '工作目录'}）：${r.err.trim()}`);
    }
    return { resetTo: s.base, undoneCommits: Number(count) || 0, keptAs: `refs/orchestra/undone/${runId}` };
  }

  write(role, data, origin = 'person') {
    if (role === 'worker-1') role = 'worker';
    if (typeof data !== 'string' || data.length > 100000) return false;
    const s = terminalSession(this, role);
    if (!s) return false;
    // Device/focus reports and bounded RGB query replies are terminal protocol, never typed input or approval choices.
    // Real xterm emitted ESC[O on blur and OSC 10/11 RGB replies for the native Codex TUI. Clipboard OSC 52 stays excluded.
    // Pointer traffic over a terminal is never a request to take over (that read as 用户接管 whenever the mouse crossed a
    // Codex terminal). While the App owns input a click is dropped: it could pick a choice in the agent. Only a click on a
    // transcript the person scrolled up does something then: what it is for (Codex's "↓ Back to bottom") is done with the
    // wheel instead, which picks nothing.
    const mouse = mouseReport(data, origin);
    if (mouse) {
      const c = this.conductor, control = c?.st.manualControl;
      const owned = !this.running || (control && inputOwnership.owns(c, role, s));
      if (mouse.wheelAt) { s.scrolledUp = Math.max(0, (s.scrolledUp || 0) + mouse.wheel); s.wheelAt = mouse.wheelAt; }
      if (!s.dialog && (mouse.passive || owned)) s.write(data);
      else if (!s.dialog && mouse.press && s.scrolledUp > 0) { s.write(wheelToBottom(s.scrolledUp, s.wheelAt)); s.scrolledUp = 0; }
      return true;
    }
    const terminalReply = isTerminalReply(data, origin);
    if (!terminalReply && s.dialog) return false;
    if (!terminalReply && this.running) {
      const c = this.conductor, control = c?.st.manualControl;
      if (!control || !inputOwnership.owns(c, role, s)) {
        try { c?.requestManualControl(role); } catch { /* a visible approval or another owner still holds input */ }
        return false;
      }
    }
    s.write(data);
    return true;
  }

  manualControl(runId, role, action, requestId) {
    if (!this.running || this.conductor?.runId !== runId) throw new Error('运行已改变，接管请求已过期');
    if (action === 'take') return this.conductor.requestManualControl(role);
    if (action === 'release') return this.conductor.releaseManualControl(requestId);
    throw new Error('无效的接管操作');
  }

  selectStrategy(input) {
    if (!this.running || this.conductor?.runId !== input?.runId) throw new Error('运行已改变，方案选择已过期');
    return selectStrategy(this.conductor, input);
  }

  extendRounds(runId, extra) {
    if (!this.running || this.conductor?.runId !== runId) throw new Error('运行已改变，增加上限的请求已过期');
    return extendConductorRounds(this.conductor, extra);
  }

  orchestrationControl(runId, action, pauseId, revision) {
    if (!this.running || this.conductor?.runId !== runId) throw new Error('运行已改变，暂停请求已过期');
    if (action === 'pause') return orchestrationPause.request(this.conductor);
    if (action === 'resume') return orchestrationPause.release(this.conductor, pauseId, revision);
    throw new Error('无效的暂停操作');
  }

  resize(role, cols, rows) {
    const s = terminalSession(this, role);
    if (!s) return;
    const c = Math.round(num(cols, 20, 500, 110)), r = Math.round(num(rows, 5, 200, 32));
    s.resize(c, r);
  }

  // What a terminal widget needs to redraw itself after the page was reloaded.
  snapshot(role) {
    const s = terminalSession(this, role);
    return s ? s.buffer : this.workerStartupFailures?.get(role)?.buffer || this.retiredWorkers?.get(role)?.buffer || '';
  }

  // The "I answered the dialog myself" escape hatch for a Codex terminal whose prompt box was not recognised.
  forceReady(role) {
    const session = terminalSession(this, role);
    if (session) session.forceReady();
  }
}

module.exports = { TerminalManager, pruneOldDirs, undoConflicts };
