'use strict';
require('../scripts/test-sandbox').root();
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { listRuns, summarise } = require('../src/efficiency');

function runDir(root, id, events) {
  const d = path.join(root, id); fs.mkdirSync(d, { recursive: true });
  fs.writeFileSync(path.join(d, 'log.jsonl'), events.map((e) => JSON.stringify(e)).join('\n') + '\n');
}
const t = (s) => `2026-11-06T10:00:${String(s).padStart(2, '0')}.000-05:00`;
const started = (mode, s = 0) => ({ type: 'run_started', ts: t(s), work_mode: mode, lead: { engine: 'claude', model: 'opus' }, worker: { engine: 'codex', model: 'x' } });
const finished = (status, s) => ({ type: 'run_finished', ts: t(s), status, rounds: 1, lead_seconds: 10, worker_seconds: 5 });
const usage = (role, cost) => ({ type: 'usage', role, turn_cost: cost, turn_tokens: 1000 });

test('efficiency: per-mode figures come only from App events; unmetered runs are not counted as free', () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'orch-eff-'));
  runDir(root, '20261106-100000-000001', [started('fast'), { type: 'notice', code: 'fast_unavailable' }, usage('lead', 0.7), usage('worker', 0.1), finished('done', 30)]);
  runDir(root, '20261106-100000-000002', [started('fast'), finished('transport_error', 8)]);
  runDir(root, '20261106-100000-000003', [started('standard'), usage('lead', 1), usage('worker', 3), usage('worker-2', 1), finished('done', 50)]);
  runDir(root, '20261106-100000-000004', [{ type: 'notice', code: 'x' }]);                     // no run_started: not a run
  const s = summarise(listRuns(root));
  assert.equal(s.runs, 3);
  assert.equal(s.byMode.fast.runs, 2);
  assert.equal(s.byMode.fast.metered, 1, 'the startup failure has no usage: unmetered, not $0');
  assert.equal(s.byMode.fast.medianCostUsd, 0.8);
  assert.equal(s.byMode.fast.startupFailures, 1);
  assert.equal(s.byMode.fast.fastUnavailable, 1);
  assert.equal(s.byMode.standard.leadShare, 0.2, 'an extra worker counts as worker');
  assert.deepEqual(s.findings.map((f) => f.kind).sort(), ['fast_without_checks', 'lead_overhead', 'startup_failures']);
  assert.deepEqual(s.findings.find((f) => f.kind === 'lead_overhead').runs, ['20261106-100000-000001']);
});

test('efficiency: --recent keeps only the newest runs and a torn last line is skipped', () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'orch-eff-'));
  runDir(root, '20261106-100000-000001', [started('quick'), finished('done', 10)]);
  runDir(root, '20261106-100000-000002', [started('quick'), finished('done', 20)]);
  fs.appendFileSync(path.join(root, '20261106-100000-000002', 'log.jsonl'), '{"type":"usa');
  const s = summarise(listRuns(root, { recent: 1 }));
  assert.equal(s.runs, 1);
  assert.equal(s.byMode.quick.medianWallMin, 0.3);
});
