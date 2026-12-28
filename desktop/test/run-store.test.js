'use strict';
require('../scripts/test-sandbox').root();
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { atomicWrite, writeRunState, inspectState, readRunState, RunStore, STATE_VERSION } = require('../src/run-store');
const { loadRun } = require('../src/history');
function folder(t) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'orch-store-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const dir = path.join(root, '20261020-000001'); fs.mkdirSync(dir);
  return { root, dir, state: { v: 1, runId: path.basename(dir), status: 'running', config: { verify: 'test' } } };
}

test('checkpoints recover a corrupt primary from the last valid backup and migrate old state additively', (t) => {
  const { dir, state } = folder(t);
  writeRunState(dir, { ...state, round: 1, custom: { keep: true } });
  writeRunState(dir, { ...state, round: 2 });
  fs.writeFileSync(path.join(dir, 'state.json'), '{cut');
  const loaded = inspectState(dir);
  assert.equal(loaded.recovered, true);
  assert.equal(loaded.state.round, 1);
  assert.equal(loaded.state.v, STATE_VERSION);
  assert.deepEqual(loaded.state.custom, { keep: true });
  assert.deepEqual(loaded.state.config.verifyChecks, []);
  assert.equal(loaded.state.config.verifyTimeoutMs, 300000);
  writeRunState(dir, { ...loaded.state, round: 3 });
  fs.writeFileSync(path.join(dir, 'state.json'), '{cut again');
  assert.equal(inspectState(dir).state.round, 1, 'corrupt primary never overwrites the known-good backup');
});

test('a finish receipt prevents replay from a stale backup; future formats are refused without rolling back', (t) => {
  const { dir, state } = folder(t);
  writeRunState(dir, state); writeRunState(dir, state);
  fs.writeFileSync(path.join(dir, 'log.jsonl'), JSON.stringify({ seq: 9, type: 'run_finished', status: 'done', outcome: 'done' }) + '\n');
  fs.writeFileSync(path.join(dir, 'state.json'), 'broken');
  assert.equal(inspectState(dir).state.status, 'finished');
  fs.writeFileSync(path.join(dir, 'state.json'), JSON.stringify({ ...state, v: STATE_VERSION + 1 }));
  const future = inspectState(dir);
  assert.equal(future.state, null);
  assert.equal(future.code, 'STATE_VERSION_NEWER');
  assert.throws(() => writeRunState(dir, state), /newer app/);
});

test('failed atomic replacement preserves the old checkpoint; ids and ownership cannot escape the run directory', (t) => {
  const { root, dir, state } = folder(t);
  writeRunState(dir, { ...state, round: 1 });
  fs.mkdirSync(path.join(dir, 'state.json.tmp'));
  assert.throws(() => writeRunState(dir, { ...state, round: 2 }));
  assert.equal(inspectState(dir).state.round, 1);
  for (const id of ['../x', '', null, 'a/b']) assert.equal(readRunState(root, id), null);
  fs.writeFileSync(path.join(dir, 'state.json'), JSON.stringify({ ...state, runId: 'another-run' }));
  fs.rmSync(path.join(dir, 'state.json.bak'));
  assert.equal(inspectState(dir).state, null);
});

test('journal repairs only a torn tail and preserves monotonic event sequence across reopen and discard', (t) => {
  const { dir, state } = folder(t);
  const a = new RunStore(dir);
  a.append({ seq: 1, type: 'run_started' });
  a.save(state);
  fs.appendFileSync(path.join(dir, 'log.jsonl'), '{"seq":2,"text":"半条');
  const b = new RunStore(dir);
  assert.equal(b.lastSeq, 1);
  b.append({ seq: 2, type: 'run_finished', status: 'stopped' });
  assert.throws(() => b.append({ seq: 2, type: 'duplicate' }), /increase/);
  const events = fs.readFileSync(path.join(dir, 'log.jsonl'), 'utf8').trim().split('\n').map(JSON.parse);
  assert.deepEqual(events.map((e) => e.seq), [1, 2]);
  assert.equal(new RunStore(dir).lastSeq, 2);
});

test('a complete last record without newline survives the next append, including multi-byte text', (t) => {
  const { dir } = folder(t);
  const event = { seq: 8, type: 'delivery_report', text: '中文'.repeat(200000) };
  fs.writeFileSync(path.join(dir, 'log.jsonl'), JSON.stringify(event));
  const store = new RunStore(dir);
  assert.equal(store.lastSeq, 8, 'a large report must not hide the most recent sequence number');
  store.append({ seq: 9, type: 'run_finished' });
  const lines = fs.readFileSync(path.join(dir, 'log.jsonl'), 'utf8').trim().split('\n').map(JSON.parse);
  assert.deepEqual(lines, [event, { seq: 9, type: 'run_finished' }]);
});

test('atomic artifacts do not expose partially replaced content', (t) => {
  const { dir } = folder(t);
  const file = path.join(dir, 'report.json');
  atomicWrite(file, '{"ok":1}');
  fs.mkdirSync(file + '.tmp');
  assert.throws(() => atomicWrite(file, '{"ok":2}'));
  assert.equal(fs.readFileSync(file, 'utf8'), '{"ok":1}');
});

test('non-event JSON and malformed sequence fields never break replay or checkpoint recovery', (t) => {
  const { root, dir, state } = folder(t);
  writeRunState(dir, state);
  fs.writeFileSync(path.join(dir, 'log.jsonl'), 'null\n17\n[]\n' + JSON.stringify({ type: 'notice', seq: 'Infinity' }) + '\n' + JSON.stringify({ type: 'run_started', seq: 8 }) + '\n');
  assert.equal(inspectState(dir).state.status, 'running');
  const store = new RunStore(dir);
  assert.equal(store.lastSeq, 8);
  store.append({ type: 'run_finished', seq: 9, status: 'stopped' });
  assert.equal(loadRun(root, path.basename(dir)).length, 3);
  assert.equal(readRunState(root, path.basename(dir)).status, 'finished');
});
