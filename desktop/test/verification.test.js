'use strict';
require('../scripts/test-sandbox').root();
const test = require('node:test');
const assert = require('node:assert/strict');
const { normalizeChecks, runChecks, describeChecks } = require('../src/verification');
const { normalizeRunOptions } = require('../src/run-config');

test('every gate is required: a later success cannot mask an earlier failure and failed evidence remains visible', async () => {
  const checks = normalizeChecks('', [{ name: 'unit', command: 'unit-secret' }, { name: 'build', command: 'build-secret', timeoutMs: 15000 }]);
  const seen = [], results = [];
  const r = await runChecks('workspace', checks, { timeoutMs: 5000, onResult: (c) => results.push(c), execute: async (ws, command, options) => {
    seen.push({ ws, command, timeout: options.timeout });
    const ok = command === 'build-secret';
    return { ok, code: ok ? 0 : 7, output: ok ? 'x'.repeat(3000) : 'meaningful failure', full: ok ? 'build pass' : 'unit failed' };
  } });
  assert.equal(r.ok, false); assert.equal(r.code, 7);
  assert.deepEqual(seen.map((s) => s.timeout), [5000, 15000]);
  assert.deepEqual(r.checks.map((c) => c.status), ['fail', 'pass']);
  assert.match(r.output, /meaningful failure/); assert.match(r.full, /unit failed/);
  assert.doesNotMatch(JSON.stringify(results), /unit-secret|build-secret/, 'lifecycle records never copy hidden commands');
});

test('stopping a suite never starts a later check and timeout remains a failed gate', async () => {
  const checks = normalizeChecks('', [{ name: 'one', command: 'one' }, { name: 'two', command: 'two' }]);
  const ac = new AbortController(); let calls = 0;
  const r = await runChecks('', checks, { signal: ac.signal, execute: async () => { calls++; ac.abort(); return { ok: false, code: null, timedOut: true, output: 'timeout', full: 'timeout' }; } });
  assert.equal(calls, 1); assert.equal(r.cancelled, true);
  const timeout = await runChecks('', checks.slice(0, 1), { execute: async () => ({ ok: false, code: null, timedOut: true, full: 'timeout', output: 'timeout' }) });
  assert.equal(timeout.ok, false); assert.equal(timeout.timedOut, true);
  assert.equal(timeout.code, null, 'a killed command never acquires a successful exit code');
  assert.equal(timeout.checks[0].status, 'fail');
});

test('legacy single commands preserve their output and an empty suite is explicitly unverified', async () => {
  const checks = normalizeChecks(' old command ');
  assert.equal(describeChecks(checks), 'old command');
  const r = await runChecks('', checks, { execute: async () => ({ ok: true, code: 0, full: 'full', output: 'tail' }) });
  assert.equal(r.full, 'full'); assert.equal(r.output, 'tail'); assert.equal(r.ok, true);
  assert.equal((await runChecks('', [])).ok, null);
});

test('check result carries a stable hash of exact command and effective timeout without command text', async () => {
  const { createHash } = require('node:crypto');
  const checks = normalizeChecks('', [{ name: 'private check', command: 'npm run secret-check', timeoutMs: 45000 }]);
  const result = await runChecks('', checks, { timeoutMs: 60000, execute: async () => ({ ok: true, code: 0, full: 'ok', output: 'ok' }) });
  const expected = createHash('sha256').update(JSON.stringify({ version: 1, command: 'npm run secret-check', timeoutMs: 45000 })).digest('hex');
  assert.equal(result.checks[0].checkDefinitionHash, expected);
  assert.equal(result.checks[0].timeoutMs, 45000);
  assert.doesNotMatch(JSON.stringify(result.checks[0]), /secret-check/);
  const fallback = await runChecks('', normalizeChecks('', [{ name: 'fallback timeout', command: 'npm test' }]), { timeoutMs: 12345, execute: async () => ({ ok: true, code: 0, full: 'ok', output: 'ok' }) });
  assert.equal(fallback.checks[0].checkDefinitionHash, createHash('sha256').update(JSON.stringify({ version: 1, command: 'npm test', timeoutMs: 12345 })).digest('hex'));
});

test('invalid checks and numeric inputs are rejected before terminal launch; units survive normalization', () => {
  const cfg = { goal: 'build an app', verify: '', verifyChecks: [{ name: 'build', command: 'npm run build', timeoutMs: 120000 }], verifyTimeoutSec: 20 };
  const r = normalizeRunOptions(cfg);
  assert.equal(r.verifyTimeoutMs, 20000); assert.equal(r.workerTimeoutMs, 1200000);
  assert.equal(r.verifyChecks[0].timeoutMs, 120000);
  assert.equal(r.hideVerify, false);
  assert.equal(normalizeRunOptions({ goal: 'x', verifyChecks: [{ command: 'go' }] }).verifyChecks[0].name, '验收 1');
  assert.throws(() => normalizeRunOptions({ ...cfg, maxRounds: 'NaN' }), /有限数值/);
  assert.throws(() => normalizeRunOptions({ ...cfg, goal: '   ' }), /目标/);
  for (const bad of [null, {}, [{ name: 'bad', command: '' }], [{ name: 'bad\nname', command: 'go' }], [{ name: 'bad', command: 'go', timeoutMs: 0 }], Array.from({ length: 13 }, () => ({ name: 'x', command: 'y' }))]) {
    assert.throws(() => normalizeChecks('', bad));
  }
});
