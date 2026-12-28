'use strict';
require('../scripts/test-sandbox').root();
// Conductor.turn() with stand-in sessions (no terminals): notes survive a failed journal write; a stop is not a failure.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { Conductor } = require('../src/conductor');

function conductor(t, submit) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'orch-turn-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const session = () => ({ usage: {}, observed: {}, submit });
  const c = new Conductor({ workspace: root, goal: 'test', runsDir: root, sessions: { lead: session(), worker: session() }, roles: { lead: {}, worker: {} } });
  c.initUsage();
  return c;
}

test('a note taken for the lead is put back when its message cannot be recorded', async (t) => {
  let submitted = 0;
  const c = conductor(t, async () => { submitted++; return { text: 'ok' }; });
  c.addNote('use port 8080');
  c.store.append = () => { throw new Error('disk full'); };
  await assert.rejects(c.turn('lead', 'task\n{{MARKER}}', 1000), (e) => e.storage === true);
  assert.equal(submitted, 0, 'nothing was dispatched');
  assert.deepEqual(c.st.notes.map((n) => n.text), ['use port 8080']);
  assert.equal(c.snapshot().saveError !== null, true);
});

test('notes added meanwhile keep their order behind the restored ones', async (t) => {
  const c = conductor(t, async () => ({ text: 'ok' }));
  c.addNote('first');
  c.store.append = () => { throw new Error('disk full'); };
  await assert.rejects(c.turn('lead', 'task\n{{MARKER}}', 1000));
  c.addNote('second');
  assert.deepEqual(c.st.notes.map((n) => n.text), ['first', 'second']);
});

test('a turn the person stopped counts as cancelled, not failed; other errors still fail', async (t) => {
  const outcomes = [() => Object.assign(new Error('x'), { cancelled: true }), () => new Error('boom'), 'stop'];
  let i = 0;
  const c = conductor(t, async () => {
    const o = outcomes[i++];
    if (o === 'stop') { c.stopRequested = true; throw new Error('interrupted'); }
    throw o();
  });
  for (let k = 0; k < 3; k++) await assert.rejects(c.turn('worker', 'task {{MARKER}}', 1000));
  const m = c.st.metrics.turns.worker;
  assert.deepEqual({ calls: m.calls, completed: m.completed, failed: m.failed, cancelled: m.cancelled }, { calls: 3, completed: 0, failed: 1, cancelled: 2 });
  assert.equal(c.st.metrics.turns.lead.cancelled, 0);
});

test('a resumed run saved before cancelled existed gets the counter', (t) => {
  const c = conductor(t, async () => ({}));
  const old = JSON.parse(JSON.stringify(c.st));
  for (const r of ['lead', 'worker']) delete old.metrics.turns[r].cancelled;
  const root = path.dirname(c.runDir);
  const resumed = new Conductor({ workspace: root, goal: 'test', runsDir: root, resume: old, sessions: {}, roles: {} });
  assert.equal(resumed.st.metrics.turns.lead.cancelled, 0);
  assert.equal(resumed.st.metrics.turns.worker.cancelled, 0);
});
