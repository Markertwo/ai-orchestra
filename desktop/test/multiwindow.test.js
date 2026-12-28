'use strict';
require('../scripts/test-sandbox').root();
// Several windows, each with its own terminals and run, sharing one app: what they must never share is claimed (claims.js), and
// what a window shows after a reload comes from the run's snapshot. Also the third review's backend findings, pinned down.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { execFileSync } = require('node:child_process');
const { TerminalManager } = require('../src/terminal-manager');
const { Conductor, reserveRunId } = require('../src/conductor');
const gitops = require('../src/gitops');
const { Claims, folderKey, wsKey, threadKey, runKey } = require('../src/claims');
const { sessionDirForTest } = require('./hook-fixtures');
const { listThreads } = require('../src/history');
const { notificationFor } = require('../src/notify');
const { conclusionOf } = require('../src/shared/conclusion');
const { setup, delegate, done, worker } = require('./helpers');

const T = { timeout: 120000 };
const tmp = (name) => {
  const root = require('../scripts/test-sandbox').fixturePath('fixtures');
  fs.mkdirSync(root, { recursive: true });
  return fs.mkdtempSync(path.join(root, `orch-mw-${name}-`));
};
const git = (ws, ...args) => execFileSync('git', args, { cwd: ws, encoding: 'utf8', windowsHide: true }).trim();
function repo(name) {
  const ws = path.join(tmp(name), 'ws');
  fs.mkdirSync(ws, { recursive: true });
  git(ws, 'init', '-q', '-b', 'main');
  for (const [k, v] of [['user.name', 't'], ['user.email', 't@x'], ['commit.gpgsign', 'false']]) git(ws, 'config', k, v);
  fs.writeFileSync(path.join(ws, 'seed.txt'), 'original');
  git(ws, 'add', '-A'); git(ws, 'commit', '-qm', 'seed');
  return ws;
}
// two windows: two managers over one claims map, like main.js makes them
function windows(runsDir) {
  const claims = new Claims();
  const make = (owner) => new TerminalManager({ runsDir, sessionsDir: sessionDirForTest(runsDir), overrides: {}, claims, owner });
  return { claims, a: make('wA'), b: make('wB') };
}
// A run whose conductor waits until the test lets it end; terminals are stand-ins (nothing is started).
function holdRuns() {
  const original = Conductor.prototype.run;
  const pending = [];
  Conductor.prototype.run = function () { return new Promise((resolve) => pending.push(() => resolve({ status: 'stopped' }))); };
  const fakeTerminals = (m) => {
    m.startTerminals = async function (cfg) {
      this.roles = { workspace: path.resolve(cfg.workspace), lead: { engine: 'claude' }, worker: { engine: 'codex' } };
      this.sessions = { lead: { launch: { expect: {} } }, worker: { launch: { expect: {} } } };
      if (cfg.threadId) this.holdThread(cfg.threadId);
    };
  };
  return { fakeTerminals, endAll: () => { for (const end of pending.splice(0)) end(); }, restore: () => { Conductor.prototype.run = original; } };
}
const exited = (m) => new Promise((r) => m.once('run-exit', r));

test('claims: a key belongs to one owner; only that owner can let it go; folders compare as the OS does', () => {
  const c = new Claims();
  assert.equal(c.claim('ws:x', 'A'), null);
  assert.equal(c.claim('ws:x', 'A'), null, 'claiming again is fine');
  assert.equal(c.claim('ws:x', 'B'), 'A', 'someone else gets the holder back');
  c.release('ws:x', 'B');
  assert.equal(c.holder('ws:x'), 'A', 'a release by a non-holder changes nothing');
  c.claim('run:1', 'A'); c.claim('run:2', 'B');
  assert.deepEqual(c.list('run:').map((x) => x.id).sort(), ['1', '2']);
  c.releaseAll('A');
  assert.equal(c.holder('ws:x'), null);
  assert.equal(c.holder('run:2'), 'B');
  const d = tmp('key');
  assert.equal(folderKey(d + path.sep), folderKey(d), 'a trailing separator is the same folder');
  if (process.platform === 'win32') assert.equal(folderKey(d.toUpperCase()), folderKey(d), 'case does not matter on Windows');
});

test('two windows cannot run in the same workspace at once (any spelling); the folder is free again when the run ends', T, async () => {
  const ws = repo('one-ws');
  const { a, b } = windows(path.join(path.dirname(ws), 'runs'));
  const h = holdRuns();
  h.fakeTerminals(a); h.fakeTerminals(b);
  try {
    await a.startRun({ goal: 'first', workspace: ws, lead: { engine: 'claude' }, worker: { engine: 'codex' } });
    assert.equal(a.running, true);
    const other = process.platform === 'win32' ? ws.toUpperCase() + '\\' : ws + '/';
    const refused = await b.startRun({ goal: 'second', workspace: other }).then(() => null, (e) => e);
    assert.ok(refused, 'the second run is refused');
    assert.equal(refused.code, 'elsewhere');
    assert.equal(refused.owner, 'wA', 'the refusal names the window that has the folder');
    assert.equal(b.running || Boolean(b.launching), false, 'nothing was started in the second window');
    assert.equal((await b.workspaceStatus(ws)).runningElsewhere, true, 'the second window can say so before you send');
    assert.equal((await a.workspaceStatus(ws)).runningElsewhere, false, 'it is not "elsewhere" for the window running it');
    // another folder is fine at the same time
    const ws2 = repo('two-ws');
    await b.startRun({ goal: 'parallel', workspace: ws2 });
    assert.equal(b.running, true, 'a second window runs in another folder in parallel');
    const ends = [exited(a), exited(b)];
    h.endAll();
    await Promise.all(ends);
    await b.startRun({ goal: 'now it is free', workspace: ws });
    assert.equal(b.running, true, 'once the first run ended, the folder can be used by the other window');
    const end = exited(b);
    h.endAll();
    await end;
  } finally { h.restore(); }
});

test('a refused or cancelled launch lets go of the workspace', T, async () => {
  const ws = repo('cancel');
  const { a, b, claims } = windows(path.join(path.dirname(ws), 'runs'));
  a.startTerminals = async () => { throw new Error('the program is missing'); };
  await assert.rejects(a.startRun({ goal: 'x', workspace: ws }), /missing/);
  assert.equal(claims.holder(wsKey(ws)), null, 'a launch that failed holds nothing');
  // a second request while the first is launching is refused without taking the folder from it
  let release, entered;
  const launcherEntered = new Promise(resolve => { entered = resolve; });
  a.startTerminals = () => new Promise((_r, reject) => { release = () => reject(new Error('stopped')); entered(); });
  const first = a.startRun({ goal: 'x', workspace: ws });
  await launcherEntered;
  await assert.rejects(a.startRun({ goal: 'y', workspace: ws }), /already in progress/);
  assert.equal(claims.holder(wsKey(ws)), 'wA');
  release();
  await assert.rejects(first, /stopped/);
  assert.equal(claims.holder(wsKey(ws)), null);
  assert.equal((await b.workspaceStatus(ws)).runningElsewhere, false);
});

test('a conversation open in one window is not opened again in another; letting it go frees it', T, async () => {
  const runsDir = path.join(tmp('thread'), 'runs');
  const { a, b } = windows(runsDir);
  const ws = repo('thread-ws');
  a.holdThread('20260101-000001-000000');
  assert.deepEqual(b.threadOwner('20260101-000001-000000'), { owner: 'wA' });
  assert.equal(a.threadOwner('20260101-000001-000000'), null, 'not "elsewhere" for the window that has it');
  const cfg = { workspace: ws, lead: { engine: 'claude' }, worker: { engine: 'codex' }, threadId: '20260101-000001-000000' };
  const e = await b.startTerminals(cfg).then(() => null, (x) => x);
  assert.equal(e && e.code, 'elsewhere', 'opening it in the other window is refused before any terminal starts');
  assert.equal(b.sessions, null);
  const e2 = await b.startRun({ ...cfg, goal: 'follow-up' }).then(() => null, (x) => x);
  assert.equal(e2 && e2.code, 'elsewhere', 'so is sending a follow-up into it');
  a.closeTerminals();
  assert.equal(b.threadOwner('20260101-000001-000000'), null, 'closing the terminals lets it go');
});

test('a run going in one window is neither "interrupted", resumable nor discardable from another', () => {
  const runsDir = path.join(tmp('live'), 'runs');
  const { a, b, claims } = windows(runsDir);
  const id = '20260101-000001-000000';
  fs.mkdirSync(path.join(runsDir, id), { recursive: true });
  fs.writeFileSync(path.join(runsDir, id, 'state.json'), JSON.stringify({ status: 'running', runId: id, round: 1, phase: 'lead', config: { goal: 'g', workspace: runsDir, roles: {} }, checkpointHead: 'abc' }));
  assert.deepEqual(b.interruptedRuns().map((r) => r.id), [id], 'with no window running it, it is interrupted');
  claims.claim(runKey(id), 'wA');
  assert.deepEqual(b.interruptedRuns(), [], 'live in window A: not offered in window B');
  assert.deepEqual(a.interruptedRuns(), [], 'nor in A itself');
  assert.throws(() => b.discardRun(id), (e) => e.code === 'elsewhere' && e.owner === 'wA');
  assert.rejects(b.resumeRun(id), (e) => e.code === 'elsewhere');
  claims.release(runKey(id), 'wA');
  assert.equal(b.interruptedRuns().length, 1);
});

test('the conversation list says which conversations are running (not "interrupted") and searches every request', () => {
  const root = tmp('list');
  const mk = (id, goal, thread, { state = null, finished = true } = {}) => {
    fs.mkdirSync(path.join(root, id), { recursive: true });
    const lines = [{ v: 1, type: 'run_started', goal, workspace: 'C:\\p\\alpha', thread_id: thread }];
    if (finished) lines.push({ v: 1, type: 'run_finished', status: 'done', verdict: { code: 'reviewed' } });
    fs.writeFileSync(path.join(root, id, 'log.jsonl'), lines.map((l) => JSON.stringify(l)).join('\n') + '\n');
    if (state) fs.writeFileSync(path.join(root, id, 'state.json'), JSON.stringify(state));
  };
  mk('20260101-000001', 'build the parser', 't1');
  mk('20260101-000002', 'tune the lexer quietly', 't1');
  mk('20260101-000003', 'something else', 't2');
  mk('20260101-000004', 'live one', 't3', { state: { status: 'running' }, finished: false });
  assert.equal(listThreads(root).find((t) => t.id === 't3').status, 'interrupted', 'no window runs it: interrupted');
  const live = { runs: new Set(['20260101-000004']) };
  assert.equal(listThreads(root, { live }).find((t) => t.id === 't3').status, 'running', 'a window runs it: running');
  assert.deepEqual(listThreads(root, { query: 'LEXER' }).map((t) => t.id), ['t1'], 'a request in the middle of a conversation is found');
  assert.deepEqual(listThreads(root, { query: 'alpha' }).length, 3, 'so is the folder');
  assert.equal(listThreads(root, { limit: 1, offset: 1 }).length, 1, 'pages');
  assert.equal(listThreads(root, { limit: 10, offset: 3 }).length, 0);
  assert.equal(listThreads(root).find((t) => t.id === 't1').verdict, 'reviewed');
});

test('run ids reserved in the same millisecond are different folders (two windows starting at once)', () => {
  const runsDir = path.join(tmp('ids'), 'runs');
  const d = new Date(2026, 0, 2, 3, 4, 5, 6);
  const ids = [reserveRunId(runsDir, d), reserveRunId(runsDir, d), reserveRunId(runsDir, d)];
  assert.equal(new Set(ids).size, 3);
  for (const id of ids) assert.ok(fs.statSync(path.join(runsDir, id)).isDirectory());
  assert.match(ids[0], /^\d{8}-\d{6}-\d{6}$/, 'same shape as before');
});

test('F7: a state file that cannot be written is said once, shown in the snapshot, and said again when it heals', () => {
  const runsDir = path.join(tmp('save'), 'runs');
  const c = new Conductor({ workspace: runsDir, goal: 'g', runsDir, sessions: { lead: {}, worker: {} }, roles: { lead: { engine: 'claude' }, worker: { engine: 'codex' } } });
  fs.mkdirSync(path.join(c.runDir, 'state.json.tmp'), { recursive: true });       // makes the write fail
  const events = [];
  c.on('event', (e) => events.push(e));
  assert.equal(c.saveState(), false);
  assert.equal(c.saveState(), false);
  const fails = events.filter((e) => e.code === 'state_save_failed');
  assert.equal(fails.length, 1, 'said once, not on every step');
  assert.equal(fails[0].level, 'warn');
  assert.ok(c.snapshot().saveError, 'a reloaded window can show it');
  assert.ok(notificationFor({ kind: 'event', ev: fails[0] }), 'and a background window is told');
  fs.rmSync(path.join(c.runDir, 'state.json.tmp'), { recursive: true });
  assert.equal(c.saveState(), true);
  assert.equal(events.filter((e) => e.code === 'state_save_recovered').length, 1);
  assert.equal(c.snapshot().saveError, null);
  assert.ok(fs.existsSync(path.join(c.runDir, 'state.json')));
});

test('F1: the snapshot says a task is waiting for approval (a reloaded window shows the approval again), and stops saying it after', T, async () => {
  const h = await setup({
    script: { lead: [delegate('create ok.txt'), done()], worker: [worker('created', [{ tool: 'Write', path: 'ok.txt', content: 'x' }])] },
    conductor: { confirm: true },
  });
  try {
    const waiting = new Promise((r) => h.conductor.on('event', (e) => { if (e.type === 'awaiting_confirmation') r(e); }));
    const run = h.conductor.run();
    await waiting;
    const snap = h.conductor.snapshot();
    assert.equal(snap.stage, 'confirm');
    assert.deepEqual(snap.awaiting, { kind: 'task', round: 1, task: 'create ok.txt' });
    assert.equal(snap.settings.confirm, true, 'the settings the run uses come with it');
    assert.ok(snap.startedAt > 0 && snap.threadId === h.conductor.runId);
    assert.equal(h.conductor.respond(true), true);
    await new Promise((r) => setTimeout(r, 50));
    assert.equal(h.conductor.snapshot().awaiting, null, 'answered: no longer waiting');
    const outcome = await run;
    assert.equal(outcome.status, 'done');
    assert.equal(h.conductor.snapshot().stage, null, 'a finished run is at no step');
    assert.equal(h.conductor.respond(true), false, 'a late answer reaches nothing (the window says so)');
  } finally { h.cleanup(); }
});

test('F2: a resumed run sends its conversation, folder and goal through the UI event path', async () => {
  const root = tmp('resume-event');
  const ws = path.join(root, 'workspace');
  const runsDir = path.join(root, 'runs');
  fs.mkdirSync(ws, { recursive: true }); fs.mkdirSync(runsDir, { recursive: true });
  const runId = '20261021-100000-001';
  const checkpointHead = 'controlled-checkpoint';
  const threadId = 'existing-thread-42';
  const goal = 'Reopen the exact requested project';
  const state = {
    v: 2, runId, status: 'running', phase: 'lead', round: 2, roundsStarted: 1, resumed: 0,
    checkpointHead, baseHead: checkpointHead, commits: [], pendingCommit: null, history: [], verifyRuns: [],
    tokens: { lead: 0, worker: 0 }, cost: { lead: 0, worker: 0 }, turns: { lead: 0, worker: 0 },
    detail: { lead: {}, worker: {} }, config: { workspace: ws, goal, threadId, mode: 'standard', scope: [], autonomy: true, autoChecks: false },
  };
  const original = { ensureRepo: gitops.ensureRepo, gitStrict: gitops.gitStrict, snapshot: gitops.snapshot, isClean: gitops.isClean };
  Object.assign(gitops, {
    ensureRepo: async () => {},
    gitStrict: async () => checkpointHead,
    snapshot: async () => ({ head: checkpointHead, sig: {}, lines: [] }),
    isClean: async () => true,
  });
  try {
    const c = new Conductor({
      workspace: ws, goal, runsDir, roles: { lead: { engine: 'claude' }, worker: { engine: 'codex' } },
      sessions: { lead: { usage: {} }, worker: { usage: {} } }, resume: state,
    });
    c.verifyStep = async () => ({ ok: null, output: '' });
    c.writeScopeFile = () => {};
    c.saveState = () => true;
    // TerminalManager forwards this event to the window's onEvent channel.
    const uiEvents = [];
    c.on('event', (event) => uiEvents.push(event));
    await c.prepareResume();
    const resumed = uiEvents.find((event) => event.type === 'run_resumed');
    assert.ok(resumed, 'the actual prepareResume path emitted run_resumed');
    assert.equal(resumed.workspace, ws);
    assert.equal(resumed.thread_id, threadId);
    assert.equal(resumed.goal, goal);
  } finally {
    Object.assign(gitops, original);
    fs.rmSync(root, { recursive: true, force: true, maxRetries: 8, retryDelay: 250 });
  }
});

test('F6: one conclusion for status, banner, list and notification; "reviewed" and "unclean" are never plain success', () => {
  const ok = conclusionOf({ status: 'done', verdict: { code: 'accepted' } });
  assert.equal(ok.tone, 'done');
  const reviewed = conclusionOf({ status: 'done', verdict: { code: 'reviewed' } });
  assert.notEqual(reviewed.tone, 'done');
  assert.doesNotMatch(reviewed.title + reviewed.body, /验收通过/, 'no verify command: never "verified"');
  const unclean = conclusionOf({ status: 'done', verdict: { code: 'accepted_unclean' } });
  assert.equal(unclean.tone, 'warn');
  assert.match(unclean.label, /不一致/);
  // Old text can indicate "reviewed", but a claimed passing check without a report never proves completion.
  assert.equal(conclusionOf({ status: 'done', outcome: 'done (diff approved, no verify configured)' }).code, 'reviewed');
  assert.equal(conclusionOf({ status: 'done', outcome: 'done (verify passed, diff approved)' }).code, 'not_done');
  assert.equal(conclusionOf({ status: 'done', outcome: 'done (verify passed, diff approved)' }).tone, 'warn');
  assert.equal(conclusionOf({ status: 'max_rounds' }).tone, 'warn');
  assert.equal(conclusionOf({ status: 'boundary_violation' }).tone, 'bad');
  assert.equal(conclusionOf({ status: 'running' }).tone, 'running');
  // the notification uses exactly these words
  const n = notificationFor({ kind: 'event', ev: { type: 'run_finished', status: 'done', outcome: 'done (diff approved, no verify configured)', verdict: { code: 'reviewed' } } });
  assert.equal(n.title, reviewed.title);
  assert.doesNotMatch(n.title + n.body, /验收通过/);
  assert.equal(notificationFor({ kind: 'event', ev: { type: 'run_finished', status: 'done', verdict: { code: 'accepted_unclean' } } }).title, unclean.title);
  assert.match(notificationFor({ kind: 'event', ev: { type: 'run_finished', status: 'done', verdict: { code: 'accepted' } } }, { where: 'todo-cli' }).title, /^\[todo-cli\] /, 'several windows: the project is named');
});

test('diff export and file reveal: the whole patch uncut; only files the run changed, only inside the workspace', async () => {
  const ws = repo('reveal');
  const base = git(ws, 'rev-parse', 'HEAD');
  fs.mkdirSync(path.join(ws, 'src'));
  fs.writeFileSync(path.join(ws, 'src', 'a.js'), 'x'.repeat(10) + '\n');
  git(ws, 'add', '-A'); git(ws, 'commit', '-qm', 'work');
  const final = git(ws, 'rev-parse', 'HEAD');
  const runsDir = path.join(path.dirname(ws), 'runs');
  const id = '20260101-000001-000000';
  fs.mkdirSync(path.join(runsDir, id), { recursive: true });
  fs.writeFileSync(path.join(runsDir, id, 'log.jsonl'), [{ type: 'run_started', workspace: ws, base_head: base }, { type: 'run_finished', final_head: final }].map((e) => JSON.stringify(e)).join('\n') + '\n');
  const { a } = windows(runsDir);
  assert.match(await a.fullDiff(id), /src\/a\.js/);
  assert.equal(await a.changedFilePath(id, 'src/a.js'), path.join(ws, 'src', 'a.js'));
  await assert.rejects(a.changedFilePath(id, 'seed.txt'), /不在这次运行的改动里/, 'a file the run did not change');
  await assert.rejects(a.changedFilePath(id, '../../etc/passwd'), /不在/);
  await assert.rejects(a.changedFilePath(id, ''), /invalid/);
  fs.rmSync(path.join(ws, 'src', 'a.js'));
  await assert.rejects(a.changedFilePath(id, 'src/a.js'), /不存在/, 'a file that is gone says so');
});

test('workspace status before sending: missing folder, not a repository, uncommitted changes', async () => {
  const { a } = windows(path.join(tmp('st'), 'runs'));
  const missing = await a.workspaceStatus(path.join(os.tmpdir(), 'orch-definitely-missing-folder'));
  assert.equal(missing.exists, false);
  assert.match(missing.error, /不存在/);
  const plain = tmp('plain');
  assert.deepEqual([(await a.workspaceStatus(plain)).exists, (await a.workspaceStatus(plain)).repo], [true, false]);
  const ws = repo('dirty');
  assert.equal((await a.workspaceStatus(ws)).dirty, 0);
  fs.writeFileSync(path.join(ws, 'seed.txt'), 'changed');
  fs.writeFileSync(path.join(ws, 'new.txt'), 'new');
  assert.equal((await a.workspaceStatus(ws)).dirty, 2);
  assert.equal((await a.workspaceStatus('')).exists, false, 'never throws');
});

test('undo refuses while another window runs in that workspace', async () => {
  const ws = repo('undo-busy');
  const base = git(ws, 'rev-parse', 'HEAD');
  fs.writeFileSync(path.join(ws, 'seed.txt'), 'changed'); git(ws, 'commit', '-qam', 'w');
  const final = git(ws, 'rev-parse', 'HEAD');
  const runsDir = path.join(path.dirname(ws), 'runs');
  const id = '20260101-000001-000000';
  fs.mkdirSync(path.join(runsDir, id), { recursive: true });
  fs.writeFileSync(path.join(runsDir, id, 'log.jsonl'), [{ type: 'run_started', workspace: ws, base_head: base }, { type: 'run_finished', final_head: final }].map((e) => JSON.stringify(e)).join('\n') + '\n');
  const { a, claims } = windows(runsDir);
  claims.claim(wsKey(ws), 'wB');
  await assert.rejects(a.undoRun(id), (e) => e.code === 'elsewhere' && e.owner === 'wB');
  assert.equal(git(ws, 'rev-parse', 'HEAD'), final, 'nothing was reset');
  claims.release(wsKey(ws), 'wB');
  await a.undoRun(id);
  assert.equal(git(ws, 'rev-parse', 'HEAD'), base);
});

test('terminal session folders of two windows started at once do not collide', () => {
  const src = fs.readFileSync(path.join(__dirname, '..', 'src', 'terminal-manager.js'), 'utf8');
  assert.match(src, /\$\{Date\.now\(\)\}-\$\{String\(this\.owner\)/);
  assert.equal(threadKey('x'), 'thread:x');
});

// One window, several conversations at once (main.js gives each its own manager, owner "<window>.<session>"): the same rules hold
// between them as between windows, and a refusal names the conversation that has the folder, so the window can switch to it.
test('two conversations of one window run side by side in two folders; in the same folder the second is refused', T, async () => {
  const ws = repo('sess-one');
  const runsDir = path.join(path.dirname(ws), 'runs');
  const claims = new Claims();
  const make = (owner) => new TerminalManager({ runsDir, sessionsDir: sessionDirForTest(runsDir), overrides: {}, claims, owner });
  const s1 = make('w1.s1');
  const s2 = make('w1.s2');
  const h = holdRuns();
  h.fakeTerminals(s1); h.fakeTerminals(s2);
  try {
    await s1.startRun({ goal: 'first', workspace: ws });
    const refused = await s2.startRun({ goal: 'second', workspace: ws }).then(() => null, (e) => e);
    assert.equal(refused && refused.code, 'elsewhere');
    assert.equal(refused.owner, 'w1.s1', 'the refusal names the conversation that runs there');
    assert.match(refused.message, /另一个对话/);
    await s2.startRun({ goal: 'parallel', workspace: repo('sess-two') });
    assert.equal(s1.running && s2.running, true, 'both run at the same time');
    const ends = [exited(s1), exited(s2)];
    h.endAll();
    await Promise.all(ends);
  } finally { h.restore(); }
});
