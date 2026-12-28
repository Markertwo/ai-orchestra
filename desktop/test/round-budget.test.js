'use strict';
require('../scripts/test-sandbox').root();
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { setup, v2delegate, v2checks, v2finish, reviewMet, delegate, worker } = require('./helpers');
const { extendRounds } = require('../src/round-controls');
const { normalizeRunOptions } = require('../src/run-config');
const T = { timeout: 120000 };
const write = (name, content = 'x') => ({ tool: 'Write', path: name, content });
const readReport = h => JSON.parse(fs.readFileSync(path.join(h.conductor.runDir, 'report.json'), 'utf8'));

test('AT35: mode presets use 4/10/24 while preserving an explicit user limit', () => {
  for (const [mode, limit] of [['quick', 4], ['standard', 10], ['explore', 24]]) {
    assert.equal(normalizeRunOptions({ goal: 'x', mode }).maxRounds, limit);
    assert.equal(normalizeRunOptions({ goal: 'x', mode, maxRounds: 2 }).maxRounds, 2);
  }
});

test('AT37: the last permitted batch is checked and reviewed even after a separate check request', T, async () => {
  const h = await setup({
    conductor: { maxRounds: 1 },
    script: {
      lead: [v2delegate('Create ok.txt with x.'),
        v2checks(['verify'], { review: reviewMet({ status: 'not_met', evidenceRefs: [] }) }),
        v2finish('succeeded', { review: { ...reviewMet(), batchId: 'b-001' } })],
      worker: [worker('Created ok.txt.', [write('ok.txt')])],
    },
  });
  try {
    assert.equal((await h.conductor.run()).status, 'done');
    assert.equal(h.of('executor_started').length, 1);
    assert.equal(h.of('leader_started').length, 3);
    assert.equal(h.of('batch_round').length, 1);
    assert.equal(h.conductor.maxRounds, 1, 'a check request never raises the actual batch cap');
    assert.equal(h.of('run_finished')[0].rounds, 1);
    assert.equal(readReport(h).rounds, 1);
    assert.equal(readReport(h).gate.pass, true);
  } finally { h.cleanup(); }
});

test('AT36/37: a second delegation after a one-batch cap cannot create or execute another assignment', T, async () => {
  const h = await setup({
    conductor: { maxRounds: 1 },
    script: {
      lead: [v2delegate('Create ok.txt with x.'),
        v2delegate('Create extra.txt.', { first: false, review: reviewMet() })],
      worker: [worker('Created ok.txt.', [write('ok.txt')]), worker('Must not run.', [write('extra.txt')])],
    },
  });
  try {
    assert.equal((await h.conductor.run()).status, 'max_rounds');
    assert.equal(h.of('leader_started').length, 2, 'the final batch received a review turn');
    assert.equal(h.of('executor_started').length, 1);
    assert.equal(h.conductor.model.m.batches.length, 1);
    assert.equal(fs.existsSync(path.join(h.ws, 'extra.txt')), false);
    assert.equal(readReport(h).rounds, 1);
  } finally { h.cleanup(); }
});

test('AT37: only an explicit user increase permits a second batch and preserves both limits', T, async () => {
  const h = await setup({
    conductor: { maxRounds: 1 },
    script: {
      lead: [v2delegate('Create ok.txt with x.'),
        v2delegate('Create extra.txt.', { first: false, review: reviewMet() }), v2finish()],
      worker: [worker('Created ok.txt.', [write('ok.txt')]), worker('Created extra.txt.', [write('extra.txt')])],
    },
  });
  let increased = false;
  try {
    h.conductor.on('event', event => {
      if (event.type !== 'executor_finished' || increased) return;
      assert.throws(() => extendRounds(h.conductor, '1'));
      assert.equal(h.conductor.maxRounds, 1);
      increased = true;
      extendRounds(h.conductor, 1);
    });
    assert.equal((await h.conductor.run()).status, 'done');
    assert.equal(h.of('executor_started').length, 2);
    assert.equal(h.of('batch_round').length, 2);
    const receipt = h.conductor.st.roundLimitHistory[0];
    assert.deepEqual([receipt.previous, receipt.next], [1, 2]);
    assert.ok(receipt.messageId && receipt.evidence);
    assert.equal(readReport(h).rounds, 2);
  } finally { h.cleanup(); }
});

test('AT36: a later legacy block cannot reset a protocol-2 run to the old budget', T, async () => {
  const h = await setup({
    conductor: { maxRounds: 1 },
    script: { lead: [v2delegate('Create ok.txt with x.'), delegate('Create extra.txt.')],
      worker: [worker('Created ok.txt.', [write('ok.txt')]), worker('Must not run.', [write('extra.txt')])] },
  });
  try {
    assert.equal((await h.conductor.run()).status, 'max_rounds');
    assert.equal(h.conductor.st.roundAccounting, 'worker_batches');
    assert.equal(h.of('executor_started').length, 1);
    assert.equal(fs.existsSync(path.join(h.ws, 'extra.txt')), false);
  } finally { h.cleanup(); }
});
