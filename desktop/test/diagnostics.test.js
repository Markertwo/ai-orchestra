'use strict';
require('../scripts/test-sandbox').root();
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { createDiagnostics, summarizeRuns, exportDiagnostics } = require('../src/diagnostics');
const { listRuns } = require('../src/history');
const { writeRunState } = require('../src/run-store');

test('diagnostics explain failure patterns and export metrics without copying private content', (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'orch-diag-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const id = '20261020-000001', dir = path.join(root, id); fs.mkdirSync(dir);
  const secret = 'PRIVATE_TOKEN_AND_PROMPT_1234';
  fs.writeFileSync(path.join(dir, 'log.jsonl'), [
    { type: 'run_started', goal: secret, workspace: secret }, { type: 'message_sent', text: secret },
    { type: 'notice', code: 'state_save_failed', message: secret }, { type: 'notice', code: 'private_credential_token', message: secret }, { type: 'run_finished', status: 'transport_error', outcome: secret },
  ].map(JSON.stringify).join('\n') + '\n');
  writeRunState(dir, { runId: id, status: 'running', config: { goal: secret, workspace: secret },
    metrics: { turns: { lead: { calls: 2, completed: 1, failed: 1, durationMs: 2000 } }, compactions: { worker: 3 } },
    verifyRuns: [{ checks: [{ name: secret, output: secret, status: 'fail', timedOut: true, durationMs: 1000 }] }] });
  const legacy = path.join(root, '20261019-000001'); fs.mkdirSync(legacy);
  fs.writeFileSync(path.join(legacy, 'log.jsonl'), JSON.stringify({ type: 'run_started', goal: secret }) + '\n');
  const diagnostics = createDiagnostics({ runsDir: root, version: 'test', managers: () => [{ info: () => ({ running: true, config: { goal: secret }, run: { saveError: secret },
    terminals: { worker: { engine: 'codex', state: 'busy', transport: 'app-server', activity: { phase: 'compacting', text: secret }, dialog: { question: secret } } } }) }] });
  t.after(() => diagnostics.dispose());
  const d = diagnostics.collect();
  assert.equal(d.recent.statuses.transport_error, 1);
  assert.equal(d.recent.turns.lead.averageMs, 1000);
  assert.equal(d.recent.compactions.worker, 3);
  assert.equal(d.recent.verification.timedOut, 1);
  assert.equal(d.recent.storage.unavailable, 1, 'legacy runs without checkpoints are counted as unmeasured');
  assert.equal(d.recent.storage.unreadable, 0, 'missing old checkpoints are not corruption warnings');
  assert.equal(d.recommendations.some((r) => r.code === 'state_recovery'), false);
  assert.equal(d.active[0].terminals.worker.phase, 'compacting');
  assert.ok(d.recommendations.some((r) => r.code === 'persistence_error'));
  assert.doesNotMatch(JSON.stringify(d), new RegExp(secret));
  assert.doesNotMatch(JSON.stringify(d), /private_credential_token/);
  const file = path.join(root, 'diagnostics.json');
  exportDiagnostics(file, d);
  assert.deepEqual(JSON.parse(fs.readFileSync(file, 'utf8')), d);
});

test('a run written by a newer app counts only as futureVersion, and is not a recovery warning', (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'orch-diag-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const id = '20261020-000002', dir = path.join(root, id); fs.mkdirSync(dir);
  fs.writeFileSync(path.join(dir, 'state.json'), JSON.stringify({ v: 99, runId: id, status: 'running' }));
  fs.writeFileSync(path.join(dir, 'log.jsonl'), [{ type: 'run_started', goal: 'g' }, { type: 'notice', code: 'no_progress' }].map(JSON.stringify).join('\n') + '\n');
  const diagnostics = createDiagnostics({ runsDir: root, version: 'test' });
  t.after(() => diagnostics.dispose());
  const d = diagnostics.collect();
  assert.equal(d.recent.storage.futureVersion, 1);
  assert.equal(d.recent.storage.unreadable, 0);
  assert.equal(d.recent.storage.unavailable, 0);
  assert.equal(d.recent.notices.no_progress, 1, 'the log is still read for notices');
  assert.equal(d.recommendations.some((r) => r.code === 'state_recovery'), false);
});

test('summarizeRuns reads each run\'s log once and aggregates cancelled turns', (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'orch-diag-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const make = (id, metrics) => {
    const dir = path.join(root, id); fs.mkdirSync(dir);
    fs.writeFileSync(path.join(dir, 'log.jsonl'), [{ type: 'run_started', goal: 'g' }, { type: 'notice', code: 'no_progress' }].map(JSON.stringify).join('\n') + '\n');
    writeRunState(dir, { runId: id, status: 'finished', metrics });
  };
  make('20261020-000003', { turns: { worker: { calls: 3, completed: 1, failed: 1, cancelled: 1, durationMs: 300 } } });
  make('20261020-000004', { turns: { worker: { calls: 2, completed: 0, failed: 0, cancelled: 2, durationMs: 100 } } });
  listRuns(root);   // warm the history cache: its own log reads are not what is counted
  const reads = [];
  const real = fs.openSync;
  fs.openSync = function (p, ...rest) { if (String(p).endsWith('log.jsonl')) reads.push(String(p)); return real.call(this, p, ...rest); };
  let out;
  try { out = summarizeRuns(root); } finally { fs.openSync = real; }
  assert.equal(reads.length, 2, 'one log read per run');
  assert.deepEqual({ ...out.turns.worker, averageMs: undefined }, { calls: 5, completed: 1, failed: 1, cancelled: 3, durationMs: 400, averageMs: undefined });
  assert.equal(out.turns.lead.cancelled, 0);
  assert.equal(out.notices.no_progress, 2);
});

test('the event-loop figure covers the interval since the previous refresh', (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'orch-diag-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const diagnostics = createDiagnostics({ runsDir: root, version: 'test' });
  t.after(() => diagnostics.dispose());
  const a = diagnostics.collect().runtime, b = diagnostics.collect().runtime;
  assert.equal(typeof a.eventLoopWindowSec, 'number');
  assert.ok(b.eventLoopWindowSec >= 0 && b.eventLoopWindowSec <= a.eventLoopWindowSec + 1);
});
