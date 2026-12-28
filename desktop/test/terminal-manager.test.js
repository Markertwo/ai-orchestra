'use strict';
require('../scripts/test-sandbox').root();
// The terminal manager: configuration checks, a whole run through it, keystrokes into a terminal, and force-stop.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { TerminalManager } = require('../src/terminal-manager');
const { FAKE, CHECK_OK, delegate, done, worker } = require('./helpers');
const { sessionDirForTest } = require('./hook-fixtures');
// Waits until `cond` holds (or `ms` passes) instead of a fixed sleep: under load a fixed sleep can end before the thing happened.
const until = async (cond, ms = 15000) => { const t0 = Date.now(); while (!cond() && Date.now() - t0 < ms) await new Promise((r) => setTimeout(r, 30)); };
const { JobService } = require('../src/jobs');
const { wsKey } = require('../src/claims');

const T = { timeout: 120000 };

function makeManager(script) {
  const fixtureRoot = require('../scripts/test-sandbox').fixturePath('fixtures');
  fs.mkdirSync(fixtureRoot, { recursive: true });
  const tmp = fs.mkdtempSync(path.join(fixtureRoot, 'orch-mgr-'));
  const ws = path.join(tmp, 'ws');
  fs.mkdirSync(ws);
  require('node:child_process').execFileSync('git', ['init', '-b', 'main'], { cwd: ws, encoding: 'utf8', windowsHide: true }); // Git diff/undo cases own their repository explicitly
  fs.writeFileSync(path.join(tmp, 'script.json'), JSON.stringify(script));
  const saved = { ...process.env };
  Object.assign(process.env, { FAKE_SCRIPT: path.join(tmp, 'script.json'), FAKE_LOG: path.join(tmp, 'fake.jsonl'), CODEX_HOME: path.join(tmp, 'codex-home'), FAKE_TRANSCRIPT_DIR: tmp });
  const manager = new TerminalManager({
    runsDir: path.join(tmp, 'runs'), sessionsDir: sessionDirForTest(tmp),
    overrides: Object.fromEntries(['claude', 'codex'].map((e) => [e, { file: process.execPath, prefix: [FAKE, '--fake-engine', e] }])),
  });
  const restore = () => { for (const k of Object.keys(process.env)) if (!(k in saved)) delete process.env[k]; Object.assign(process.env, saved); };
  const events = [];
  manager.on('event', (e) => events.push(e));
  const cleanup = () => { manager.kill(); restore(); try { fs.rmSync(tmp, { recursive: true, force: true, maxRetries: 8, retryDelay: 250 }); } catch { /* handle still held */ } };
  const cfg = (extra = {}) => ({
    workspace: ws, lead: { engine: 'claude' }, worker: { engine: 'codex' }, goal: 'Make ok.txt exist.', verify: `python "${CHECK_OK}"`, ...extra,
  });
  return { manager, ws, events, cleanup, cfg, tmp };
}

test('configuration is checked before anything is started', async () => {
  const m = makeManager({ lead: [], worker: [] });
  try {
    await assert.rejects(m.manager.startTerminals(null), /object/);
    await assert.rejects(m.manager.startTerminals(m.cfg({ workspace: path.join(m.tmp, 'nope') })), /工作目录不存在/);
    await assert.rejects(m.manager.startTerminals(m.cfg({ workspace: path.join(m.ws, '..', 'script.json') })), /不是文件夹/);
    await assert.rejects(m.manager.startTerminals(m.cfg({ lead: { engine: 'gemini' } })), /engine/);
    await assert.rejects(m.manager.startTerminals(m.cfg({ worker: { engine: 'codex', model: '--evil' } })), /model name/);
    await assert.rejects(m.manager.startTerminals(m.cfg({ workspace: 'a\0b' })), /NUL/);
    assert.equal(m.manager.open, false, 'nothing was opened by the failed attempts');
  } finally { m.cleanup(); }
});

test('a whole run through the manager; the terminals stay open for a follow-up and are reused when nothing changed', T, async () => {
  const m = makeManager({
    lead: [delegate('Create ok.txt.'), done(), delegate('Create second.txt.'), done()],
    worker: [worker('Created ok.txt.', [{ tool: 'Write', path: 'ok.txt', content: 'x' }]), worker('Created second.txt.', [{ tool: 'Write', path: 'second.txt', content: 'y' }])],
  });
  try {
    const states = [];
    m.manager.on('term-state', (s) => states.push(`${s.role}:${s.state}`));
    const finished = () => new Promise((r) => m.manager.once('run-exit', r));
    let exit = finished();
    await m.manager.startRun(m.cfg());
    assert.equal(m.manager.running, true);
    await assert.rejects(m.manager.startRun(m.cfg()), /already in progress/);
    await assert.rejects(m.manager.startTerminals(m.cfg({ lead: { engine: 'codex' } })), /stop it before changing/);
    await exit;
    assert.equal(m.events.at(-1).type, 'run_finished');
    assert.equal(m.events.at(-1).status, 'done');
    assert.ok(fs.existsSync(path.join(m.ws, 'ok.txt')));
    assert.equal(m.manager.open, true, 'terminals are still open after the run');
    const pidBefore = m.manager.sessions.lead.pty.pid;
    // a second goal in the same workspace reuses the very same terminals (their context carries over)
    exit = finished();
    await m.manager.startRun(m.cfg({ goal: 'Also make second.txt.', verify: `python "${CHECK_OK}"` }));
    await exit;
    assert.equal(m.manager.sessions.lead.pty.pid, pidBefore, 'the same terminal process served both runs');
    assert.ok(fs.existsSync(path.join(m.ws, 'second.txt')));
    assert.equal(m.events.filter((e) => e.type === 'run_started').length, 2);
    // Only readable run folders count; the runs root also contains shared `lessons/` data.
    const runDirs = fs.readdirSync(path.join(m.tmp, 'runs'), { withFileTypes: true })
      .filter((entry) => entry.isDirectory() && fs.existsSync(path.join(m.tmp, 'runs', entry.name, 'log.jsonl')))
      .map((entry) => path.join(m.tmp, 'runs', entry.name));
    const readableRuns = runDirs.map((dir) => fs.readFileSync(path.join(dir, 'log.jsonl'), 'utf8').split(/\r?\n/)
      .filter(Boolean).map((line) => JSON.parse(line))).filter((events) => events.some((event) => event.type === 'run_started'));
    assert.equal(readableRuns.length, 2, 'both run logs are readable and contain run_started');
    assert.deepEqual(readableRuns.map((events) => events.filter((event) => event.type === 'run_started').length), [1, 1]);
    assert.equal(m.events.filter((event) => event.type === 'run_started').length, 2, 'the manager started two runs');
    assert.ok(states.includes('lead:ready') && states.includes('worker:ready'));
  } finally { m.cleanup(); }
});

test('keystrokes reach the right terminal only, and a reloaded page can redraw from the snapshot', T, async () => {
  const m = makeManager({ lead: [{ reply: 'manual reply from the lead' }], worker: [] });
  try {
    await m.manager.startTerminals(m.cfg());
    await m.manager.sessions.lead.waitReady(15000);
    assert.equal(m.manager.write('nope', 'x'), false);
    assert.equal(m.manager.write('lead', 5), false);
    assert.equal(m.manager.write('lead', 'x'.repeat(200000)), false, 'oversized input is refused');
    assert.equal(m.manager.write('lead', 'hello from the keyboard\r'), true);
    await until(() => /manual reply from the lead/.test(m.manager.snapshot('lead')));
    assert.match(m.manager.snapshot('lead'), /manual reply from the lead/);
    assert.doesNotMatch(m.manager.snapshot('worker'), /manual reply/);
    assert.equal(m.manager.snapshot('nope'), '');
    m.manager.resize('lead', 90, 30);
    assert.equal(m.manager.sessions.lead.cols, 90);
    m.manager.resize('lead', 5, 1);
    assert.equal(m.manager.sessions.lead.cols, 20, 'nonsense sizes are clamped to a sane minimum');
  } finally { m.cleanup(); }
});

test('force-stop closes both terminals and the run ends at once, not in a hang', T, async () => {
  const m = makeManager({ lead: [delegate('Create ok.txt.')], worker: [] });
  try {
    const exit = new Promise((r) => m.manager.once('run-exit', r));
    process.env.FAKE_STALL = '1';                       // the stand-ins never finish a turn
    await m.manager.startRun(m.cfg());
    m.manager.on('event', (e) => { if (e.type === 'leader_started') setTimeout(() => m.manager.kill(), 500); });
    await exit;
    assert.equal(m.events.at(-1).type, 'run_finished');
    assert.equal(m.events.at(-1).status, 'stopped', 'the person asked for it, so it is a stop, not an error');
    assert.equal(m.manager.open, false);
    assert.equal(m.manager.info().running, false);
  } finally { delete process.env.FAKE_STALL; m.cleanup(); }
});

// ---- the whole-run diff and the undo -----------------------------------------------------------
const { execFileSync } = require('node:child_process');
const gitIn = (ws, ...a) => execFileSync('git', a, { cwd: ws, encoding: 'utf8' }).trim();

async function finishedRun(m) {
  const exit = new Promise((r) => m.manager.once('run-exit', r));
  await m.manager.startRun(m.cfg());
  await exit;
  return path.basename(m.events.find((e) => e.type === 'run_started').run_dir);
}
const twoRoundScript = {
  lead: [delegate('Create ok.txt.'), delegate('Create more.txt.'), done()],
  worker: [worker('r1', [{ tool: 'Write', path: 'ok.txt', content: 'x' }]), worker('r2', [{ tool: 'Write', path: 'more.txt', content: 'm' }])],
};

test('whole-run diff covers every round; undo puts the workspace back exactly', T, async () => {
  const m = makeManager(twoRoundScript);
  try {
    const id = await finishedRun(m);
    const d = await m.manager.runDiff(id);
    assert.deepEqual(d.files.map((l) => l.split('\t')[1]).sort(), ['more.txt', 'ok.txt'], 'both rounds are in one diff');
    assert.match(d.diff, /\+x/);
    assert.match(d.diff, /\+m/);
    assert.match(d.stat, /2 files changed/);
    assert.equal(gitIn(m.ws, 'rev-list', '--count', `${d.base}..${d.final}`), '2');
    const undone = await m.manager.undoRun(id);
    assert.equal(undone.undoneCommits, 2);
    assert.equal(gitIn(m.ws, 'rev-parse', 'HEAD'), d.base, 'HEAD is back where the run started');
    assert.ok(!fs.existsSync(path.join(m.ws, 'ok.txt')) && !fs.existsSync(path.join(m.ws, 'more.txt')));
    assert.equal(gitIn(m.ws, 'status', '--porcelain'), '');
    await assert.rejects(m.manager.undoRun(id), /HEAD|新的提交|没有/, 'a second undo has nothing left to do or is refused');
  } finally { m.cleanup(); }
});

// The workspace that broke real runs: a folder of projects, each with its own .git, one of them with uncommitted work.
test('a workspace holding nested repositories (one dirty) runs, reviews and undoes the work done inside them', T, async () => {
  const m = makeManager({
    lead: [delegate('Edit proj/app.py.'), done()],
    worker: [worker('edited', [{ tool: 'Write', path: 'ok.txt', content: 'x' }, { tool: 'Write', path: 'proj/app.py', content: 'WORKER-EDIT\n' }])],
  });
  try {
    const proj = path.join(m.ws, 'proj');
    fs.mkdirSync(proj);
    gitIn(proj, 'init', '-q');
    fs.writeFileSync(path.join(proj, 'app.py'), 'original\n');
    gitIn(proj, 'add', '-A');
    gitIn(proj, '-c', 'user.name=me', '-c', 'user.email=me@x', 'commit', '-qm', 'mine');
    gitIn(m.ws, 'init', '-q');
    gitIn(m.ws, 'add', '-A');
    gitIn(m.ws, '-c', 'user.name=me', '-c', 'user.email=me@x', 'commit', '-qm', 'workspace');
    fs.writeFileSync(path.join(proj, 'notes.txt'), 'my uncommitted notes');        // dirty before the run
    const id = await finishedRun(m);
    assert.equal(m.events.at(-1).status, 'done', JSON.stringify(m.events.at(-1).outcome));
    const commit = m.events.find((e) => e.type === 'commit');
    assert.match(commit.diff, /WORKER-EDIT/, 'the lead was shown the change inside the nested repository');
    const d = await m.manager.runDiff(id);
    assert.ok(d.files.some((f) => f === 'M\tproj/app.py'), JSON.stringify(d.files));
    assert.equal(gitIn(proj, 'status', '--porcelain'), '');
    await m.manager.undoRun(id);
    assert.equal(fs.readFileSync(path.join(proj, 'app.py'), 'utf8').trim(), 'original', 'undo reached inside the nested repository');
    assert.ok(fs.existsSync(path.join(proj, 'notes.txt')), 'the uncommitted notes from before the run are kept (checkpointed)');
    assert.ok(!fs.existsSync(path.join(m.ws, 'ok.txt')));
  } finally { m.cleanup(); }
});

test('undo refuses to throw away anything that is not the run\'s own work', T, async () => {
  for (const scenario of ['new commit after the run', 'uncommitted change after the run']) {
    const m = makeManager(twoRoundScript);
    try {
      const id = await finishedRun(m);
      const finalHead = gitIn(m.ws, 'rev-parse', 'HEAD');
      if (scenario.startsWith('new commit')) { fs.writeFileSync(path.join(m.ws, 'mine.txt'), 'my own work'); gitIn(m.ws, 'add', '-A'); gitIn(m.ws, 'commit', '-m', 'my commit'); }
      else fs.writeFileSync(path.join(m.ws, 'ok.txt'), 'edited by me afterwards');
      await assert.rejects(m.manager.undoRun(id), scenario.startsWith('new commit') ? /新的提交/ : /未提交/, scenario);
      assert.ok(fs.existsSync(path.join(m.ws, scenario.startsWith('new commit') ? 'mine.txt' : 'ok.txt')), 'my work is untouched: ' + scenario);
      assert.ok(gitIn(m.ws, 'rev-parse', 'HEAD').length > 0 && finalHead.length > 0);
    } finally { m.cleanup(); }
  }
});

test('undo and diff say so for unfinished, old-format, nothing-changed and running situations', T, async () => {
  const m = makeManager({ lead: [{ reply: '```orchestra\n{"decision":"done","summary":"nothing to do","task":"","title":"","approved":true,"checklist":[{"item":"g","met":true}]}\n```' }], worker: [] });
  try {
    await assert.rejects(m.manager.runDiff('../etc'), /invalid run id/);
    await assert.rejects(m.manager.undoRun('nope'), /ENOENT|no such file/);
    const id = await finishedRun(m);
    assert.deepEqual((await m.manager.runDiff(id)).files, []);
    await assert.rejects(m.manager.undoRun(id), /没有可撤销/);
    // a log from before positions were recorded
    const old = path.join(m.tmp, 'runs', 'old-run');
    fs.mkdirSync(old, { recursive: true });
    fs.writeFileSync(path.join(old, 'log.jsonl'), JSON.stringify({ type: 'run_started', workspace: m.ws }) + '\n' + JSON.stringify({ type: 'run_finished' }) + '\n');
    await assert.rejects(m.manager.undoRun('old-run'), /旧版本/);
    // a log without an ending
    const open = path.join(m.tmp, 'runs', 'open-run');
    fs.mkdirSync(open, { recursive: true });
    fs.writeFileSync(path.join(open, 'log.jsonl'), JSON.stringify({ type: 'run_started', workspace: m.ws, base_head: 'abc' }) + '\n');
    await assert.rejects(m.manager.runDiff('open-run'), /还没有结束/);
  } finally { m.cleanup(); }
});

test('stop interrupts the agent turn in progress instead of waiting for it; the run ends as stopped, not failed', T, async () => {
  const m = makeManager({ lead: [delegate('Create ok.txt.')], worker: [] });
  try {
    process.env.FAKE_STALL = '1';                         // a turn that never finishes by itself
    const exit = new Promise((r) => m.manager.once('run-exit', r));
    await m.manager.startRun(m.cfg());
    m.manager.sessions.lead.abortFallbackMs = 1500;       // (this stand-in does not report Esc itself, so the app's own fallback is what ends it)
    m.manager.on('event', (e) => { if (e.type === 'leader_started') setTimeout(() => m.manager.stopGraceful(), 800); });
    const t0 = Date.now();
    await exit;
    assert.equal(m.events.at(-1).status, 'stopped');
    assert.ok(Date.now() - t0 < 15000, 'it did not wait for the 10 minute turn timeout');
    assert.equal(m.manager.open, true, 'the terminals stay open after a stop (unlike force-stop)');
    assert.equal(m.manager.stopGraceful(), false, 'nothing left to stop');
  } finally { delete process.env.FAKE_STALL; m.cleanup(); }
});

test('old terminal-session folders are pruned, recent ones kept', () => {
  const { pruneOldDirs } = require('../src/terminal-manager');
  const fixtureRoot = require('../scripts/test-sandbox').fixturePath('fixtures');
  fs.mkdirSync(fixtureRoot, { recursive: true });
  const dir = fs.mkdtempSync(path.join(fixtureRoot, 'orch-prune-'));
  const mk = (name, ageDays) => { const d = path.join(dir, name); fs.mkdirSync(d); fs.writeFileSync(path.join(d, 'events.jsonl'), 'x'); const t = new Date(Date.now() - ageDays * 86400000); fs.utimesSync(d, t, t); };
  mk('old1', 30); mk('old2', 8); mk('recent', 1); mk('today', 0);
  assert.equal(pruneOldDirs(dir, 7 * 86400000), 2);
  assert.deepEqual(fs.readdirSync(dir).sort(), ['recent', 'today']);
  assert.equal(pruneOldDirs(path.join(dir, 'missing'), 1), 0, 'a missing folder is fine');
  fs.rmSync(dir, { recursive: true, force: true });
});

test('if the second terminal cannot start, the first is not left running', async () => {
  const m = makeManager({ lead: [], worker: [] });
  try {
    // the worker's program does not exist: spawning it throws after the lead's terminal has already been started
    m.manager.overrides.codex = { file: path.join(m.tmp, 'no-such-program.exe'), prefix: [] };
    await assert.rejects(m.manager.startTerminals(m.cfg()));
    assert.equal(m.manager.sessions, null, 'nothing is left registered');
    assert.equal(m.manager.open, false);
    assert.deepEqual(m.manager.info().terminals, {});
  } finally { m.cleanup(); }
});

test('while a run is going, info() names its log, so a reloaded page can replay what already happened', T, async () => {
  const m = makeManager({ lead: [delegate('Create ok.txt.')], worker: [worker('r', [])] });
  const seen = [];
  let leaderTimer;
  let onRunEvent;
  const leaderStarted = new Promise((resolve, reject) => {
    onRunEvent = (event) => {
      seen.push(event.type);
      if (event.type === 'leader_started') { clearTimeout(leaderTimer); resolve(event); }
    };
    m.manager.on('event', onRunEvent);
    leaderTimer = setTimeout(() => {
      m.manager.removeListener('event', onRunEvent);
      reject(new Error(`timed out waiting for leader_started; observed: ${seen.join(', ') || '(no events)'}`));
    }, 30000);
  });
  const exit = new Promise((r) => m.manager.once('run-exit', r));
  try {
    process.env.FAKE_STALL = '1';
    assert.equal(m.manager.info().runId, null);
    await m.manager.startRun(m.cfg());
    const id = m.manager.info().runId;
    assert.match(id, /^\d{8}-\d{6}-\d+$/);
    assert.equal(m.manager.info().runId, id, 'info() exposes the active run id immediately');
    const leaderEvent = await leaderStarted;
    assert.equal(leaderEvent.type, 'leader_started');
    const replay = require('../src/history').loadRun(path.join(m.tmp, 'runs'), id);
    assert.ok(replay.some((e) => e.type === 'run_started') && replay.some((e) => e.type === 'leader_started'), `the log already holds the events so far; observed manager events: ${seen.join(', ')}`);
    m.manager.kill();
    await exit;
    assert.equal(m.events.at(-1).type, 'run_finished');
    assert.equal(m.events.at(-1).status, 'stopped');
    assert.equal(m.manager.info().runId, null);
  } finally { clearTimeout(leaderTimer); delete process.env.FAKE_STALL; if (onRunEvent) m.manager.removeListener('event', onRunEvent); m.cleanup(); }
});

// ---- quitting ----------------------------------------------------------------------------------
test('shutdown closes both terminals and waits until they are gone; it is safe to call twice or with nothing open', T, async () => {
  const m = makeManager({ lead: [], worker: [] });
  try {
    await m.manager.shutdown();                                    // nothing open: fine
    await m.manager.startTerminals(m.cfg());
    const sessions = m.manager.sessions;
    await sessions.lead.waitReady(15000);
    await m.manager.shutdown();
    assert.equal(m.manager.sessions, null);
    assert.equal(m.manager.open, false);
    assert.ok(sessions.lead.state === 'exited' && sessions.worker.state === 'exited', 'both really exited before shutdown() returned');
    assert.equal(sessions.lead.screenDisposed, true);
    await m.manager.shutdown();                                    // twice: fine
  } finally { m.cleanup(); }
});

test('shutdown during a run ends the run (stopped) and does not hang', T, async () => {
  const m = makeManager({ lead: [delegate('Create ok.txt.')], worker: [] });
  try {
    process.env.FAKE_STALL = '1';
    const exit = new Promise((r) => m.manager.once('run-exit', r));
    await m.manager.startRun(m.cfg());
    await new Promise((r) => setTimeout(r, 1500));
    const t0 = Date.now();
    await m.manager.shutdown();
    await exit;
    assert.ok(Date.now() - t0 < 10000);
    assert.equal(m.events.at(-1).status, 'stopped');
  } finally { delete process.env.FAKE_STALL; m.cleanup(); }
});

test('shutdown waits for Conductor.finish and durable Job receipt after both PTYs exit', T, async () => {
  const m = makeManager({ lead: [], worker: [] });
  let releaseFinish;
  const finishGate = new Promise((resolve) => { releaseFinish = resolve; });
  let releaseReceipt;
  const receiptGate = new Promise((resolve) => { releaseReceipt = resolve; });
  let finishReachedResolve;
  const finishReached = new Promise((resolve) => { finishReachedResolve = resolve; });
  let receiptStartedResolve;
  const receiptStarted = new Promise((resolve) => { receiptStartedResolve = resolve; });
  let finishedEvent = false, shutdownDone = false, receiptError = null;
  let resolveLeader;
  const leaderStarted = new Promise((resolve) => { resolveLeader = resolve; });
  const service = new JobService({ runsDir: path.join(m.tmp, 'runs'), dispatch: (job, beforeRunMapping) => m.manager.startRun(job.config, {
    jobId: job.jobId, requestId: job.requestId, attempt: job.attempt, launchKey: job.launchKey, beforeRunMapping,
  }) });
  m.manager.on('event', (event) => {
    if (event.type === 'run_finished') {
      finishedEvent = true;
      const receipt = (async () => {
        receiptStartedResolve();
        await receiptGate;
        return service.receipt(event.run_id || m.manager.conductor?.runId || m.manager.lastRunId, event);
      })().catch((error) => { receiptError = error; });
      m.manager.trackRunHandoff(receipt);
    }
    if (event.type === 'leader_started') resolveLeader();
  });
  try {
    process.env.FAKE_STALL = '1';
    const queued = service.enqueue(m.cfg(), 'shutdown-handoff');
    await service.pumping;
    const sessions = m.manager.sessions;
    assert.ok(sessions, 'the queue Job owns a live dedicated manager session');
    assert.equal(m.manager.claims.holder(wsKey(m.ws)), m.manager.owner, 'workspace claim is held while the queue Run is active');
    await leaderStarted;
    const conductor = m.manager.conductor;
    assert.ok(conductor);
    const originalFinish = conductor.finish.bind(conductor);
    conductor.finish = async (outcome) => { finishReachedResolve(); await finishGate; return originalFinish(outcome); };
    const exitPromises = Object.values(sessions).map((session) => new Promise((resolve) => {
      if (session.state === 'exited') resolve(); else session.once('exit', resolve);
    }));
    service.close(); // RuntimeHost closes dispatch before asking managers to settle active Runs.
    const shutdown = m.manager.shutdown();
    shutdown.then(() => { shutdownDone = true; });
    const secondShutdown = m.manager.shutdown();
    assert.equal(shutdown, secondShutdown, 'concurrent shutdown callers share one wait');
    await finishReached;
    await Promise.all(exitPromises);
    assert.equal(shutdownDone, false, 'PTY exit alone does not complete shutdown while finish is blocked');
    assert.equal(finishedEvent, false, 'the final event has not been written before the finish barrier opens');
    assert.equal(m.manager.claims.holder(wsKey(m.ws)), m.manager.owner, 'the workspace claim remains held through finish');
    assert.equal(service.get(queued.jobId).status, 'running', 'the Job remains unsettled while its Run is not durable');
    releaseFinish();
    await receiptStarted;
    assert.equal(shutdownDone, false, 'shutdown also waits while the durable Job receipt is pending');
    assert.equal(m.manager.claims.holder(wsKey(m.ws)), m.manager.owner, 'the Claim remains until the receipt attempt completes');
    releaseReceipt();
    await shutdown;
    await service.pumping;
    assert.equal(finishedEvent, true);
    assert.equal(receiptError, null);
    const job = service.get(queued.jobId);
    assert.equal(job.result.status, 'stopped');
    assert.ok(job.billedRunIds.includes(job.runId), 'Job receipt is durably associated with the original Run');
    assert.equal(m.manager.claims.holder(wsKey(m.ws)), null, 'the workspace claim is released only after Conductor completion');
    assert.ok(fs.existsSync(path.join(m.tmp, 'runs', job.runId, 'state.json')));
  } finally {
    releaseFinish();
    releaseReceipt();
    delete process.env.FAKE_STALL;
    await m.manager.shutdown().catch(() => {});
    m.cleanup();
  }
});

test('a workspace typed or remembered in another letter case is used as the filesystem spells it (Windows)', { skip: process.platform !== 'win32' }, async () => {
  const m = makeManager({ lead: [], worker: [] });
  try {
    const real = fs.realpathSync.native(m.ws);
    const lower = real.toLowerCase();
    assert.notEqual(lower, real, 'the fixture path has capitals');
    assert.equal((await m.manager.workspaceStatus(lower)).workspace, real, 'what the window shows');
    assert.equal(m.manager.validateTerminals({ workspace: lower + path.sep, lead: { engine: 'claude' }, worker: { engine: 'codex' } }).workspace, real, 'what the run, cwd and TEMP use');
  } finally { m.cleanup(); }
});
