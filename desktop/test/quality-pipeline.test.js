'use strict';
require('../scripts/test-sandbox').root();
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { setup, delegate, done, worker } = require('./helpers');
const { readState, runSettings } = require('../src/history');
const { STATE_VERSION } = require('../src/run-store');
const T = { timeout: 120000 };
const command = (code) => `"${process.execPath}" -e "${code}"`;

test('the real collaboration loop requires all acceptance gates and persists per-check evidence and turn metrics', T, async () => {
  const extra = command("console.log('QUALITY_OK')");
  const h = await setup({ script: { lead: [delegate('Create ok.txt.'), done()], worker: [worker('created', [{ tool: 'Write', path: 'ok.txt', content: 'x' }])] },
    conductor: { verifyChecks: [{ name: 'build', command: extra, timeoutMs: 10000 }], verifyTimeoutMs: 20000, hideVerify: true } });
  try {
    assert.equal((await h.conductor.run()).status, 'done');
    const events = h.of('verify_result');
    assert.deepEqual(events.map((v) => v.checks.map((c) => c.status)), [['fail', 'pass'], ['pass', 'pass'], ['pass', 'pass']]);
    // the final check reuses the passing one of the same files after the Worker: its two checks run twice, not three times
    assert.equal(h.of('verify_check_result').length, 4); assert.equal(events[2].reused_from.phase, 'after_executor');
    const st = readState(path.join(h.tmp, 'runs'), h.conductor.runId);
    assert.equal(st.v, STATE_VERSION); assert.equal(st.metrics.turns.lead.completed, 2); assert.equal(st.metrics.turns.worker.completed, 1);
    assert.equal(st.metrics.turns.worker.failed, 0);
    assert.ok(fs.existsSync(path.join(h.conductor.runDir, 'state.json.bak')));
    const saved = runSettings(path.join(h.tmp, 'runs'), h.conductor.runId);
    assert.equal(saved.verifyTimeoutMs, 20000); assert.equal(saved.verifyChecks[0].timeoutMs, 10000);
    const report = JSON.parse(fs.readFileSync(path.join(h.conductor.runDir, 'report.json'), 'utf8'));
    assert.equal(report.verdict.code, 'accepted'); assert.equal(report.verify.command, null);
    assert.equal(report.verify.last.checks.length, 2);
    assert.match(fs.readFileSync(path.join(h.conductor.runDir, 'report.md'), 'utf8'), /\| build \| 通过/);
    assert.ok(h.prompts().filter((p) => p.prompt).every((p) => !p.prompt.includes(extra)), 'hidden commands do not enter prompts');
  } finally { h.cleanup(); }
});

test('done cannot pass when an earlier acceptance gate fails and the last command succeeds', T, async () => {
  const h = await setup({ verify: '', script: { lead: [done()], worker: [] }, conductor: { maxRounds: 1,
    verifyChecks: [{ name: 'unit', command: command('process.exit(3)') }, { name: 'build', command: command("console.log('pass')") }] } });
  try {
    assert.equal((await h.conductor.run()).status, 'max_rounds');
    assert.ok(h.of('verify_result').every((v) => v.status === 'fail'));
    assert.equal(h.of('notice').filter((n) => n.code === 'done_verify_failed').length, 1);
    assert.equal(h.of('run_finished')[0].verdict.code, 'not_done');
  } finally { h.cleanup(); }
});

test('a checkpoint failure before delegation stops dispatch and never counts as worker failure', T, async () => {
  const h = await setup({ script: { lead: [delegate('Create ok.txt.')], worker: [worker('must not run', [{ tool: 'Write', path: 'ok.txt', content: 'x' }])] } });
  const save = h.conductor.saveState.bind(h.conductor); let injected = false;
  h.conductor.saveState = () => {
    if (!injected && h.conductor.st.phase === 'worker') { injected = true; fs.mkdirSync(path.join(h.conductor.runDir, 'state.json.tmp')); }
    return save();
  };
  try {
    assert.equal((await h.conductor.run()).status, 'storage_error');
    assert.equal(h.conductor.st.fails, 0);
    assert.equal(h.conductor.st.metrics.turns.worker.calls, 0);
    assert.equal(fs.existsSync(path.join(h.ws, 'ok.txt')), false);
    assert.equal(h.of('notice').filter((n) => n.code === 'state_save_failed').length, 1);
    assert.equal(readState(path.join(h.tmp, 'runs'), h.conductor.runId).status, 'finished', 'durable finish receipt closes the stale checkpoint');
  } finally { h.cleanup(); }
});

test('a failed message journal write never reaches the agent', T, async () => {
  const h = await setup({ script: { lead: [done()], worker: [] } });
  const append = h.conductor.store.append.bind(h.conductor.store);
  h.conductor.store.append = (event) => { if (event.type === 'message_sent') throw new Error('disk write failed'); return append(event); };
  try {
    assert.equal((await h.conductor.run()).status, 'storage_error');
    assert.equal(h.prompts().filter((p) => p.prompt).length, 0);
    assert.equal(h.of('notice').filter((n) => n.code === 'log_save_failed').length, 1);
  } finally { h.cleanup(); }
});
