'use strict';
require('../scripts/test-sandbox').root();
// The five problems an outside review reported, each pinned down as a test before it was fixed.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { setup, delegate, done, worker } = require('./helpers');
const { sessionDirForTest } = require('./hook-fixtures');
const { FileTail } = require('../src/watchers');
const { Conductor } = require('../src/conductor');

const T = { timeout: 120000 };

// 1. Stop before the terminal is ready must cancel the pending message, not let it be typed once the terminal is ready.
test('review #1: a stop while the terminal is not ready yet cancels the message for good', T, async () => {
  const h = await setup({ script: { lead: [delegate('x')], worker: [] }, leadEnv: { FAKE_NO_READY: '1' } });
  try {
    const s = h.sessions.lead;
    const sent = s.submit('[orchestra:t:lead:1]\nhello', { marker: '[orchestra:t:lead:1]', timeoutMs: 10000 });
    await new Promise((r) => setTimeout(r, 500));
    s.abortTurn();
    await assert.rejects(sent, /aborted|cancel/i, 'the waiting submit is cancelled');
    s.forceReady();                                          // the terminal becomes ready afterwards...
    await new Promise((r) => setTimeout(r, 1500));
    assert.equal(h.prompts().filter((p) => p.line).length, 0, '...and still nothing is typed into it');
  } finally { h.cleanup(); }
});

test('review #1 (run level): stopping a run whose lead terminal never becomes ready ends it promptly as stopped', T, async () => {
  const h = await setup({ script: { lead: [delegate('x')], worker: [] }, leadEnv: { FAKE_NO_READY: '1' } });
  try {
    h.sessions.lead.readyTimeoutMs = 60000;
    const running = h.conductor.run();
    await new Promise((r) => setTimeout(r, 1500));
    const t0 = Date.now();
    h.conductor.stopGraceful();
    const outcome = await running;
    assert.equal(outcome.status, 'stopped');
    assert.ok(Date.now() - t0 < 5000, `stopped after ${Date.now() - t0} ms`);
  } finally { h.cleanup(); }
});

// 2. A boundary check with nothing observed must not say "ok"; a network setting that differs from the request must be caught.
const stub = (observed) => ({ observed, usage: { fresh: 0 }, on() {}, off() {}, submit: async () => ({}) });
function conductorWith(observed, roleExtra = {}) {
  const c = new Conductor({
    workspace: '.', goal: '', runsDir: fs.mkdtempSync(path.join(os.tmpdir(), 'orch-rev-')),
    sessions: { lead: stub({}), worker: stub(observed) },
    roles: { lead: { engine: 'codex', expect: {} }, worker: { engine: 'codex', expect: { sandbox: 'workspace-write', approval: 'never', network: false, ...roleExtra } } },
  });
  fs.mkdirSync(c.runDir, { recursive: true });
  const events = [];
  c.on('event', (e) => events.push(e));
  return { c, events };
}

test('review #2: nothing observed is "unverified", never "ok"', () => {
  const { c, events } = conductorWith({});
  assert.notEqual(c.verifyObserved('worker'), 'ok');
  assert.equal(events.find((e) => e.type === 'boundary_check').level, 'unverified');
});

test('review #2: a worker that reports network access when it was switched off is a violation', () => {
  const { c, events } = conductorWith({ sandbox: 'workspace-write', approval: 'never', network: true });
  assert.throws(() => c.verifyObserved('worker'), /network/);
  assert.equal(events.find((e) => e.type === 'boundary_violation').kind, 'settings_mismatch');
});

// 4. Terminals reused by a second run: the first run's listeners must be gone (no duplicate events, nothing in the old log).
test('review #4: a guard refusal in the second run on reused terminals is reported once, and not into the first run\'s log', T, async () => {
  const { TerminalManager } = require('../src/terminal-manager');
  const { FAKE, CHECK_OK } = require('./helpers');
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'orch-rev4-'));
  const ws = path.join(tmp, 'ws');
  fs.mkdirSync(ws);
  fs.writeFileSync(path.join(tmp, 'script.json'), JSON.stringify({
    lead: [delegate('Create ok.txt.'), done(), { ...delegate('Again.'), actions: [{ tool: 'Write', path: 'lead.txt', content: 'no' }] }, done()],
    worker: [worker('ok', [{ tool: 'Write', path: 'ok.txt', content: 'x' }]), worker('ok2', [{ tool: 'Write', path: 'b.txt', content: 'y' }])],
  }));
  const saved = { ...process.env };
  Object.assign(process.env, { FAKE_SCRIPT: path.join(tmp, 'script.json'), FAKE_LOG: path.join(tmp, 'fake.jsonl'), CODEX_HOME: path.join(tmp, 'ch'), FAKE_TRANSCRIPT_DIR: tmp });
  const m = new TerminalManager({ runsDir: path.join(tmp, 'runs'), sessionsDir: sessionDirForTest(tmp), overrides: Object.fromEntries(['claude', 'codex'].map((e) => [e, { file: process.execPath, prefix: [FAKE, '--fake-engine', e] }])) });
  const events = [];
  m.on('event', (e) => events.push(e));
  const cfg = { workspace: ws, lead: { engine: 'claude' }, worker: { engine: 'codex' }, goal: 'g', verify: `python "${CHECK_OK}"` };
  try {
    let exit = new Promise((r) => m.once('run-exit', r));
    await m.startRun(cfg); await exit;
    const firstLog = path.join(tmp, 'runs', fs.readdirSync(path.join(tmp, 'runs'))[0], 'log.jsonl');
    const firstLen = fs.readFileSync(firstLog, 'utf8').length;
    events.length = 0;
    exit = new Promise((r) => m.once('run-exit', r));
    await m.startRun(cfg); await exit;
    assert.equal(events.filter((e) => e.type === 'guard_blocked').length, 1, 'reported exactly once');
    assert.equal(fs.readFileSync(firstLog, 'utf8').length, firstLen, 'the first run\'s log is closed');
  } finally {
    m.kill();
    for (const k of Object.keys(process.env)) if (!(k in saved)) delete process.env[k];
    Object.assign(process.env, saved);
  }
});

// 5. A multi-byte character cut between two reads must come out whole.
test('review #5: a UTF-8 character split across two writes is read whole', () => {
  const f = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'orch-utf8-')), 'x.jsonl');
  const line = Buffer.from(JSON.stringify({ text: '中文报告：完成' }) + '\n', 'utf8');
  const cut = line.indexOf(Buffer.from('文', 'utf8')) + 1;          // in the middle of a 3-byte character
  const t = new FileTail(f);
  fs.writeFileSync(f, line.subarray(0, cut));
  assert.deepEqual(t.poll(), []);
  fs.appendFileSync(f, line.subarray(cut));
  assert.deepEqual(t.poll().map((l) => JSON.parse(l).text), ['中文报告：完成']);
});
