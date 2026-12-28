'use strict';
// Carrying on a conversation keeps ITS team, and a Codex backend survives a moment when Codex's own state database is busy.
// Evidence: 2026-11-07, conversation 20261107-083141-633000 (Codex lead + Antigravity worker). Reopened, its worker came back as a
// Codex worker and "执行者原来的会话找不到了"; the resume banner showed a preflight-only run ("第 undefined/24 轮") instead of the
// resumable one; the next start's Codex backend exited with "failed to initialize sqlite state runtime" (run 20261107-195631-587000).
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { EventEmitter } = require('node:events');
const { ENGINES } = require('../src/engines');
const { TerminalManager } = require('../src/terminal-manager');
const { CodexRpc } = require('../src/codex-rpc');

test('the window restores a role of every engine the App can launch', () => {
  const src = fs.readFileSync(path.join(__dirname, '..', 'src', 'renderer', 'wording.js'), 'utf8');
  const m = /const ENGINE_LABEL = \{([^}]*)\}/.exec(src);
  assert.ok(m, 'ENGINE_LABEL is defined');
  const keys = [...m[1].matchAll(/(\w+)\s*:/g)].map((x) => x[1]).sort();
  assert.deepEqual(keys, Object.keys(ENGINES).sort(), 'restoring a conversation, an interrupted run or the saved form never drops a role\'s engine');
});

test('interrupted runs: a resumable run comes before a start that ended in preflight without updatedAt', () => {
  const runs = fs.mkdtempSync(path.join(os.tmpdir(), 'orch-interrupted-'));
  try {
    const write = (id, st) => { fs.mkdirSync(path.join(runs, id)); fs.writeFileSync(path.join(runs, id, 'state.json'), JSON.stringify(st)); };
    const roles = { lead: { engine: 'codex' }, worker: { engine: 'agy' } };
    write('20261107-081708-845000', { v: 1, runId: '20261107-081708-845000', status: 'running', phase: 'preflight', roundsStarted: 0, config: { goal: 'old start', maxRounds: 24, roles } });
    write('20261107-194715-355000', { v: 1, runId: '20261107-194715-355000', status: 'running', phase: 'lead', round: 1, roundsStarted: 0, checkpointHead: 'folder:abc',
      updatedAt: '2026-11-08T00:47:21.409Z', config: { goal: '继续', maxRounds: 24, roles } });
    const fake = { runsDir: runs, conductor: null, claims: { holder: () => null } };
    const list = TerminalManager.prototype.interruptedRuns.call(fake);
    assert.deepEqual(list.map((r) => r.id), ['20261107-194715-355000', '20261107-081708-845000']);
    assert.equal(list[0].resumable, true);
    assert.equal(list[0].round, 1);
    assert.equal(list[1].round, 0, 'a run that never started a round has round 0, never undefined');
    assert.deepEqual(list[0].roles, roles, 'the run keeps its own engines');
  } finally { fs.rmSync(runs, { recursive: true, force: true }); }
});

// A stand-in for `codex app-server`: exits like Codex with a busy state database for the first `fail` starts, then listens.
function fakeBackend(dir, fail, message) {
  const script = path.join(dir, 'backend.js');
  fs.writeFileSync(script, `
const fs = require('fs'), f = ${JSON.stringify(path.join(dir, 'count'))};
const n = (fs.existsSync(f) ? Number(fs.readFileSync(f, 'utf8')) : 0) + 1; fs.writeFileSync(f, String(n));
if (n <= ${fail}) { process.stderr.write(${JSON.stringify(message)}); process.exit(1); }
process.stderr.write('codex app-server (WebSockets)\\n  listening on: ws://127.0.0.1:45678\\n'); setTimeout(() => {}, 30000);`);
  return { file: process.execPath, cwd: dir, env: process.env, rpc: { args: [script] }, count: () => Number(fs.readFileSync(path.join(dir, 'count'), 'utf8')) };
}
const reached = Object.assign(new Error('connected'), { reached: true });
const clientThatStops = () => Object.assign(new EventEmitter(), { connect: async () => { throw reached; }, close() {} });

test('a Codex backend that ended on a busy state database is started again, and the retry is reported', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'orch-codex-busy-'));
  const launch = fakeBackend(dir, 2, 'Error: failed to initialize sqlite state runtime under C:\\Users\\x\\.codex: failed to initialize state runtime at C:\\Users\\x\\.codex\n');
  const rpc = new CodexRpc(launch, { client: clientThatStops(), retryDelayMs: 10 });
  const retries = [], transport = [];
  rpc.on('start_retry', (x) => retries.push(x));
  rpc.on('transport', (e) => transport.push(e));
  try {
    await assert.rejects(rpc.start(), (e) => e === reached, 'the third start listened and the client connected');
    assert.equal(launch.count(), 3);
    assert.deepEqual(retries.map((r) => r.attempt), [1, 2]);
    assert.match(retries[0].reason, /sqlite state runtime/);
    assert.equal(transport.length, 0, 'an ended start-up attempt is not a lost session');
  } finally { rpc.stop(); await rpc.stopped; fs.rmSync(dir, { recursive: true, force: true }); }
});

test('the busy-database retry is bounded, and any other start-up failure is not retried', async () => {
  for (const [fail, message, starts, pattern] of [
    [5, 'Error: failed to initialize sqlite state runtime under C:\\x\n', 3, /sqlite state runtime/],
    [5, 'Error: not logged in\n', 1, /not logged in/],
  ]) {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'orch-codex-fail-'));
    const launch = fakeBackend(dir, fail, message);
    const rpc = new CodexRpc(launch, { client: clientThatStops(), retryDelayMs: 10 });
    try {
      await assert.rejects(rpc.start(), (e) => e.notSent === true && pattern.test(e.message) && /could not start/.test(e.message));
      assert.equal(launch.count(), starts);
    } finally { rpc.stop(); await rpc.stopped; fs.rmSync(dir, { recursive: true, force: true }); }
  }
});
