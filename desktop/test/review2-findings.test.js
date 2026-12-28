'use strict';
require('../scripts/test-sandbox').root();
// The second outside review (runs/review2-findings.json): each finding pinned down as a test.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { EventEmitter } = require('node:events');
const { execFileSync } = require('node:child_process');
// Waits until `cond` holds (or `ms` passes) instead of a fixed sleep: under load a fixed sleep can end before the thing happened.
const until = async (cond, ms = 15000) => { const t0 = Date.now(); while (!cond() && Date.now() - t0 < ms) await new Promise((r) => setTimeout(r, 30)); };
const { TerminalManager } = require('../src/terminal-manager');
const { Conductor, resumeProblem } = require('../src/conductor');
const { CodexWatcher } = require('../src/watchers');
const { buildLaunch } = require('../src/engines');
const { decide } = require('../src/hooks/guard');
const { sessionDirForTest } = require('./hook-fixtures');
const gitops = require('../src/gitops');
const { setup, delegate, done, worker, FAKE } = require('./helpers');

const T = { timeout: 120000 };
const tmp = (name) => fs.mkdtempSync(path.join(os.tmpdir(), `orch-r2-${name}-`));
const git = (ws, ...args) => execFileSync('git', args, { cwd: ws, encoding: 'utf8', windowsHide: true }).trim();
function repo(name) {
  const ws = path.join(tmp(name), 'ws');
  fs.mkdirSync(ws, { recursive: true });
  git(ws, 'init', '-q', '-b', 'main');
  for (const [k, v] of [['user.name', 't'], ['user.email', 't@x'], ['commit.gpgsign', 'false']]) git(ws, 'config', k, v);
  fs.writeFileSync(path.join(ws, '.gitignore'), '');
  fs.writeFileSync(path.join(ws, 'seed.txt'), 'original');
  git(ws, 'add', '-A'); git(ws, 'commit', '-qm', 'seed');
  return ws;
}
// A finished run's log (all undo needs) for a span the test made by hand.
function fakeRun(runsDir, id, ws, base, final) {
  fs.mkdirSync(path.join(runsDir, id), { recursive: true });
  fs.writeFileSync(path.join(runsDir, id, 'log.jsonl'), [{ type: 'run_started', workspace: ws, base_head: base }, { type: 'run_finished', final_head: final }].map((e) => JSON.stringify(e)).join('\n') + '\n');
}
const manager = (runsDir) => new TerminalManager({ runsDir, sessionsDir: sessionDirForTest(runsDir), overrides: {} });

// R2-01
test('R2-01: undo refuses to overwrite an ignored file that appeared where the run had deleted one; the run stays recoverable', async () => {
  const ws = repo('undo');
  const base = git(ws, 'rev-parse', 'HEAD');
  git(ws, 'rm', '-q', 'seed.txt');
  fs.writeFileSync(path.join(ws, '.gitignore'), '/seed.txt\n');
  git(ws, 'add', '-A'); git(ws, 'commit', '-qm', 'round 1: remove obsolete file');
  const final = git(ws, 'rev-parse', 'HEAD');
  fs.writeFileSync(path.join(ws, 'seed.txt'), 'user data written AFTER the run');
  assert.equal(git(ws, 'status', '--porcelain'), '', 'git itself sees nothing: the file is ignored');
  const runsDir = path.join(path.dirname(ws), 'runs');
  fakeRun(runsDir, 'r1', ws, base, final);
  const m = manager(runsDir);
  await assert.rejects(m.undoRun('r1'), /不受 git 跟踪的文件.*seed\.txt/);
  assert.equal(fs.readFileSync(path.join(ws, 'seed.txt'), 'utf8'), 'user data written AFTER the run', 'untouched');
  assert.equal(git(ws, 'rev-parse', 'HEAD'), final);
  // once the person moved it away, the undo goes through, and the run's commits are kept under a ref
  fs.renameSync(path.join(ws, 'seed.txt'), path.join(path.dirname(ws), 'moved.txt'));
  const r = await m.undoRun('r1');
  assert.equal(r.resetTo, base);
  assert.equal(fs.readFileSync(path.join(ws, 'seed.txt'), 'utf8'), 'original');
  assert.equal(git(ws, 'rev-parse', 'refs/orchestra/undone/r1'), final, 'the undone commits can be found again');
});

test('R2-01: a file in the way of a folder the undo must create is also protected', async () => {
  const ws = repo('undo-dir');
  fs.mkdirSync(path.join(ws, 'lib'));
  fs.writeFileSync(path.join(ws, 'lib', 'a.js'), 'a');
  git(ws, 'add', '-A'); git(ws, 'commit', '-qm', 'lib');
  const base = git(ws, 'rev-parse', 'HEAD');
  git(ws, 'rm', '-rq', 'lib');
  fs.writeFileSync(path.join(ws, '.gitignore'), 'lib\n');
  git(ws, 'add', '-A'); git(ws, 'commit', '-qm', 'round 1: drop lib');
  const final = git(ws, 'rev-parse', 'HEAD');
  fs.writeFileSync(path.join(ws, 'lib'), 'an ignored FILE named lib');
  const runsDir = path.join(path.dirname(ws), 'runs');
  fakeRun(runsDir, 'r2', ws, base, final);
  await assert.rejects(manager(runsDir).undoRun('r2'), /lib/);
  assert.equal(fs.readFileSync(path.join(ws, 'lib'), 'utf8'), 'an ignored FILE named lib');
});

// R2-02
test('R2-02: resume accepts only the one commit this run announced, on its checkpoint, carrying its own run id', async () => {
  const ws = repo('resume');
  const checkpointHead = git(ws, 'rev-parse', 'HEAD');
  const st = { status: 'running', runId: 'run-A', checkpointHead, pendingCommit: { round: 1, parent: checkpointHead } };
  fs.writeFileSync(path.join(ws, 'x.txt'), 'x');
  git(ws, 'add', '-A'); git(ws, 'commit', '-qm', 'round 1: a different run', '-m', gitops.runTrailer('run-B'));
  assert.match(await resumeProblem(ws, st), /别人的新提交/, 'another run\'s commit with the same kind of subject is refused');
  git(ws, 'reset', '-q', '--hard', checkpointHead);
  fs.writeFileSync(path.join(ws, 'x.txt'), 'x');
  git(ws, 'add', '-A'); git(ws, 'commit', '-qm', 'round 1: ours', '-m', gitops.runTrailer('run-A'));
  assert.equal(await resumeProblem(ws, st), null, 'our own announced commit is fine');
  assert.match(await resumeProblem(ws, { ...st, pendingCommit: null }), /别人的新提交/, 'not announced: refused');
  fs.writeFileSync(path.join(ws, 'y.txt'), 'y');
  git(ws, 'add', '-A'); git(ws, 'commit', '-qm', 'round 2: ours too?', '-m', gitops.runTrailer('run-A'));
  assert.match(await resumeProblem(ws, st), /别人的新提交/, 'more than the one announced commit: refused');
});

test('R2-02: the app\'s round commits name their run in a trailer, and the run keeps their full shas', T, async () => {
  const h = await setup({ script: { lead: [delegate('Create ok.txt.'), done()], worker: [worker('ok', [{ tool: 'Write', path: 'ok.txt', content: 'x' }])] } });
  try {
    assert.equal((await h.conductor.run()).status, 'done');
    const body = h.git('log', '-1', '--format=%B');
    assert.ok(body.includes(gitops.runTrailer(h.conductor.runId)), body);
    const st = JSON.parse(fs.readFileSync(path.join(h.conductor.runDir, 'state.json'), 'utf8'));
    assert.deepEqual(st.commits, [h.git('rev-parse', 'HEAD').trim()]);
    assert.equal(st.pendingCommit, null);
  } finally { h.cleanup(); }
});

// R2-03
test('R2-03: a reused Codex session confirms EVERY turn: a second turn longer than the accept time-out is not "not accepted"', T, async () => {
  const h = await setup({
    lead: { engine: 'codex' }, worker: { engine: 'claude' },
    script: { lead: [delegate('Create ok.txt.'), done({ step: { delay: 2500 } })], worker: [worker('created', [{ tool: 'Write', path: 'ok.txt', content: 'x' }])] },
  });
  try {
    h.sessions.lead.acceptMs = 1200;
    const outcome = await h.conductor.run();
    assert.equal(outcome.status, 'done', outcome.text);
    assert.equal(h.prompts().filter((p) => p.role === 'lead' && p.prompt).length, 2);
  } finally { h.cleanup(); }
});

test('R2-03: codex watcher ties each turn to its message: a late interrupt of the previous turn does not end the new one', async () => {
  const now = new Date();
  const root = tmp('codexw');
  const dir = path.join(root, String(now.getFullYear()), String(now.getMonth() + 1).padStart(2, '0'), String(now.getDate()).padStart(2, '0'));
  fs.mkdirSync(dir, { recursive: true });
  const file = path.join(dir, 'rollout-x.jsonl');
  const line = (type, payload) => JSON.stringify({ type, payload }) + '\n';
  const w = new CodexWatcher({ sessionsRoot: root, startedAt: Date.now() });
  const got = [];
  for (const ev of ['prompt', 'turn', 'aborted']) w.on(ev, (x) => got.push([ev, x.marker || x.text || x.reason]));
  const wait = (ms) => new Promise((r) => setTimeout(r, ms));
  try {
    fs.writeFileSync(file, line('event_msg', { type: 'task_started', turn_id: 'a' }) + line('response_item', { type: 'message', role: 'user', content: '[orchestra:r:lead:1] go' }) +
      line('event_msg', { type: 'task_complete', turn_id: 'a', last_agent_message: 'one' }));
    w.expect('[orchestra:r:lead:1]');
    await until(() => got.some(([kind, text]) => kind === 'turn' && text === 'one'));
    w.expect('[orchestra:r:lead:2]');
    fs.appendFileSync(file, line('event_msg', { type: 'turn_aborted', turn_id: 'a', reason: 'late interrupt of turn a' }) +
      line('response_item', { type: 'message', role: 'user', content: '[orchestra:r:lead:2] go' }) + line('event_msg', { type: 'task_started', turn_id: 'b' }) +
      line('event_msg', { type: 'turn_aborted', turn_id: 'a', reason: 'even later, still turn a' }) +
      line('event_msg', { type: 'task_complete', turn_id: 'b', root_turn_id: 'b', last_agent_message: 'two' }));
    await until(() => got.some(([kind, text]) => kind === 'turn' && text === 'two'));
    await wait(300);                                         // (a late turn a, wrongly counted, would show by now)
  } finally { w.stop(); }
  assert.deepEqual(got, [['prompt', '[orchestra:r:lead:1]'], ['turn', 'one'], ['prompt', '[orchestra:r:lead:2]'], ['turn', 'two']]);
});

// R2-04
test('R2-04: a stop or a kill while a run is still being launched cancels it: the run never starts', T, async () => {
  for (const how of ['stop', 'kill']) {
    const fixtureRoot = tmp('launch'), workspace = path.join(fixtureRoot, 'workspace'); fs.mkdirSync(workspace);
    const m = manager(path.join(fixtureRoot, 'runs'));
    let release;
    let entered; const atLauncher = new Promise(r => { entered = r; });
    let runs = 0;
    const original = Conductor.prototype.run;
    Conductor.prototype.run = async function () { runs++; return { status: 'done' }; };
    m.startTerminals = async function () {
      entered();
      await new Promise((r) => { release = r; });
      this.roles = { workspace, lead: { engine: 'claude' }, worker: { engine: 'codex' } };
      this.sessions = { lead: { launch: { expect: {} } }, worker: { launch: { expect: {} } } };
    };
    try {
      // (the workspace is checked and claimed before the launch, so the request names a real folder)
      const launching = m.startRun({ goal: 'probe', workspace });
      await Promise.race([atLauncher, launching.then(() => { throw new Error('run unexpectedly started before the cancellation fixture'); })]);
      assert.equal(m.info().launching, true);
      assert.throws(() => m.assertIdle(), /already in progress/, 'a second run cannot start meanwhile');
      if (how === 'stop') assert.equal(m.stopGraceful(), true, 'the stop is taken'); else m.kill();
      release();
      await assert.rejects(launching, /启动已取消/);
      await new Promise((r) => setImmediate(r));
      assert.equal(runs, 0, `${how}: no run started`);
      assert.equal(m.running, false);
      assert.equal(m.info().launching, false);
    } finally { Conductor.prototype.run = original; }
  }
});

test('R2-04: terminals whose start was cancelled are never created', async () => {
  const ws = repo('cancel-open');
  const m = new TerminalManager({ runsDir: path.join(path.dirname(ws), 'runs'), sessionsDir: sessionDirForTest(ws),
    overrides: Object.fromEntries(['claude', 'codex'].map((e) => [e, { file: process.execPath, prefix: [FAKE, '--fake-engine', e] }])) });
  const ac = new AbortController();
  ac.abort();
  await assert.rejects(m.startTerminals({ workspace: ws, lead: { engine: 'claude' }, worker: { engine: 'codex' } }, { signal: ac.signal }), /取消/);
  assert.equal(m.sessions, null);
});

// R2-05
test('R2-05: a directory junction pointing at .git does not get file tools past the .git protection', (t) => {
  const ws = repo('junction');
  try { fs.symlinkSync(path.join(ws, '.git'), path.join(ws, 'alias'), 'junction'); } catch (e) { t.skip(`cannot create a junction here: ${e.message}`); return; }
  const cfg = { role: 'worker', workspace: ws, network: false };
  assert.equal(decide(cfg, 'Write', { file_path: path.join(ws, '.git', 'config') }, ws)[0], 'deny');
  assert.equal(decide(cfg, 'Write', { file_path: path.join(ws, 'alias', 'config') }, ws)[0], 'deny');
  assert.equal(decide(cfg, 'Edit', { file_path: 'alias/hooks/pre-commit' }, ws)[0], 'deny', 'relative too');
  assert.equal(decide(cfg, 'Write', { file_path: path.join(ws, 'src', 'a.js') }, ws)[0], 'allow');
  // a git directory named in the config is protected wherever it is
  const elsewhere = path.join(ws, 'gitdata');
  assert.equal(decide({ ...cfg, gitDirs: [elsewhere] }, 'Write', { file_path: path.join(elsewhere, 'HEAD') }, ws)[0], 'deny');
});

// R2-06
test('R2-06: the Codex network switch is always passed explicitly, so a user config cannot turn it on behind the app\'s back', () => {
  const dir = tmp('net');
  const launch = (role, network) => buildLaunch({
    engine: 'codex', role, workspace: dir, model: '', effort: '', speed: 'standard', network,
    paths: { events: path.join(dir, 'e'), audit: path.join(dir, 'a'), guardConfig: path.join(dir, 'g') }, override: { file: process.execPath, prefix: [] },
  }).args;
  assert.ok(launch('worker', false).includes('sandbox_workspace_write.network_access=false'));
  assert.ok(launch('worker', true).includes('sandbox_workspace_write.network_access=true'));
  assert.ok(launch('lead', true).includes('sandbox_workspace_write.network_access=false'), 'the lead never gets the network');
  assert.equal(launch('worker', false).filter((a) => a.startsWith('sandbox_workspace_write.network_access=')).length, 1);
});

// R2-07
test('R2-07: changes the verify command leaves behind are in the report; a pass on a tree that is not the delivered commit is not plain "accepted"', async () => {
  const ws = repo('report');
  class Stub extends EventEmitter {
    constructor(observed) { super(); this.observed = observed; this.usage = { fresh: 0 }; }
    async submit() { return { seconds: 0, text: '```orchestra\n' + JSON.stringify({ decision: 'done', approved: true, summary: 'ok', checklist: [{ item: 'goal', met: true, evidence: 'code' }] }) + '\n```' }; }
  }
  const c = new Conductor({
    workspace: ws, goal: 'review', runsDir: path.join(path.dirname(ws), 'runs'),
    verify: 'node -e "require(\'fs\').writeFileSync(\'seed.txt\',\'changed by verify \'+Date.now())"',
    sessions: { lead: new Stub({ sandbox: 'read-only', approval: 'never' }), worker: new Stub({}) },
    roles: { lead: { engine: 'codex', expect: { sandbox: 'read-only', approval: 'never' } }, worker: { engine: 'claude', expect: {} } },
  });
  const events = [];
  c.on('event', (e) => events.push(e));
  assert.equal((await c.run()).status, 'unverified');
  const rep = JSON.parse(fs.readFileSync(path.join(c.runDir, 'report.json'), 'utf8'));
  assert.equal(rep.verdict.code, 'not_done');
  assert.equal(rep.gate.pass, false);
  assert.equal(events.find(e => e.type === 'run_finished').run_state, 'UNVERIFIED');
  assert.deepEqual(rep.changes.uncommitted.map((f) => f.path), ['seed.txt']);
  assert.ok(rep.open.some((o) => /未提交的改动/.test(o) && /seed\.txt/.test(o)), rep.open.join('\n'));
  assert.ok(events.some((e) => e.type === 'notice' && e.code === 'verify_touched'));
  assert.equal(events.find((e) => e.type === 'run_finished').uncommitted_count, 1);
  assert.match(fs.readFileSync(path.join(c.runDir, 'report.md'), 'utf8'), /未提交的改动/);
});

// R2-08
test('R2-08: in a linked git worktree (.git is a file) the app\'s message folder is still kept out of git', async () => {
  const main = repo('wt');
  const wt = path.join(path.dirname(main), 'linked');
  git(main, 'worktree', 'add', '--quiet', '--detach', wt, 'HEAD');
  assert.ok(fs.statSync(path.join(wt, '.git')).isFile());
  await gitops.ensureRepo(wt);
  fs.mkdirSync(path.join(wt, '.orchestra'));
  fs.writeFileSync(path.join(wt, '.orchestra', 'lead-1.md'), 'instructions');
  fs.mkdirSync(path.join(wt, '.tmp'));
  fs.writeFileSync(path.join(wt, '.tmp', 'x'), 'temp');
  assert.equal(git(wt, 'status', '--porcelain'), '');
});

// R2-09
test('R2-09: a git query that fails is an error, never "clean" or "no changes"; undo refuses', async () => {
  const ws = repo('broken');
  const base = git(ws, 'rev-parse', 'HEAD');
  fs.writeFileSync(path.join(ws, 'b.txt'), 'b');
  git(ws, 'add', '-A'); git(ws, 'commit', '-qm', 'round 1: b');
  const final = git(ws, 'rev-parse', 'HEAD');
  fs.writeFileSync(path.join(ws, '.git', 'index'), 'invalid index');
  await assert.rejects(gitops.isClean(ws), /git status .*failed/);
  await assert.rejects(gitops.snapshot(ws), /failed/);
  await assert.rejects(gitops.uncommitted(ws), /failed/);
  const runsDir = path.join(path.dirname(ws), 'runs');
  fakeRun(runsDir, 'r9', ws, base, final);
  await assert.rejects(manager(runsDir).undoRun('r9'), /failed/);
  assert.equal(git(ws, 'rev-parse', 'HEAD'), final, 'nothing was reset');
});
