'use strict';
require('../scripts/test-sandbox').root();
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { setup, v2delegate, v2finish, reviewMet, worker } = require('./helpers');
const { TerminalManager } = require('../src/terminal-manager');
const T = { timeout: 120000 };
const write = name => ({ tool: 'Write', path: name, content: 'x' });
const managerOf = h => Object.assign(Object.create(TerminalManager.prototype), {
  sessions: h.sessions, conductor: h.conductor, running: true,
});

test('AT41: pause allows the current batch and review, holds the next dispatch, then replans after reconciliation', T, async () => {
  const h = await setup({ script: {
    lead: [v2delegate('Create ok.txt.'), v2delegate('Create stale.txt.', { first: false, review: reviewMet() }),
      v2delegate('Create final.txt after inspecting current files.', { first: false }), v2finish()],
    worker: [worker('First result.', [write('ok.txt')]), worker('Fresh result.', [write('final.txt')])],
  } });
  const m = managerOf(h);
  let resume;
  let humanError;
  let held = 0;
  h.conductor.on('event', event => {
    if (event.type === 'executor_started' && h.of('executor_started').length === 1) {
      m.orchestrationControl(h.conductor.runId, 'pause');
    }
    if (event.type === 'workspace_change') h.conductor.resolveWorkspaceChange(event.change_id, 'keep');
    if (event.type !== 'orchestration_pause' || event.state !== 'held') return;
    held++;
    resume = (async () => {
      assert.equal(h.of('executor_finished').length, 1, 'the running Worker is collected before the boundary pause');
      assert.equal(h.of('leader_decision').length, 2, 'the Lead reviews the completed batch before pausing');
      assert.equal(h.conductor.model.m.batches.length, 1, 'a held task is never sealed or published');
      await assert.rejects(m.orchestrationControl(h.conductor.runId, 'resume', 'stale', event.revision), /过期/);
      fs.writeFileSync(path.join(h.ws, 'person.txt'), 'person bytes');
      assert.equal(await m.orchestrationControl(h.conductor.runId, 'resume', event.pauseId, event.revision), true);
    })().catch(error => { humanError = error; h.conductor.stopGraceful(); });
  });
  try {
    assert.equal((await h.conductor.run()).status, 'done');
    if (resume) await resume;
    if (humanError) throw humanError;
    assert.equal(held, 1);
    assert.equal(h.of('executor_started').length, 2);
    assert.equal(h.of('batch_round').length, 2);
    assert.equal(fs.existsSync(path.join(h.ws, 'stale.txt')), false, 'the discarded pre-pause task never executes');
    assert.equal(fs.readFileSync(path.join(h.ws, 'final.txt'), 'utf8'), 'x');
    assert.equal(fs.readFileSync(path.join(h.ws, 'person.txt'), 'utf8'), 'person bytes');
    assert.ok(h.of('workspace_change').some(e => e.at === 'after_orchestration_pause'));
  } finally { h.cleanup(); }
});

test('AT41: stop releases a held pause without sending any Worker task; pause state survives a saved snapshot', T, async () => {
  const h = await setup({ script: { lead: [v2delegate('Create ok.txt.')], worker: [worker('Must not run.', [write('ok.txt')])] } });
  const m = managerOf(h);
  try {
    assert.throws(() => m.orchestrationControl('old-run', 'pause'), /过期/);
    const request = m.orchestrationControl(h.conductor.runId, 'pause');
    h.conductor.on('event', event => {
      if (event.type !== 'orchestration_pause' || event.state !== 'held') return;
      const saved = JSON.parse(fs.readFileSync(path.join(h.conductor.runDir, 'state.json'), 'utf8'));
      assert.equal(saved.orchestrationPause.pauseId, request.pauseId);
      assert.equal(saved.orchestrationPause.state, 'held');
      h.conductor.stopGraceful();
    });
    assert.equal((await h.conductor.run()).status, 'stopped');
    assert.equal(h.of('executor_started').length, 0);
    assert.equal(h.conductor.model.m.batches.length, 0);
    assert.equal(fs.existsSync(path.join(h.ws, 'ok.txt')), false);
    assert.equal(h.conductor.pauseWaiters.size, 0);
  } finally { h.cleanup(); }
});

test('AT41: crash recovery retains the pause and rejects the previous native epoch resume token', T, async () => {
  const h = await setup({ script: { lead: [v2delegate('Create ok.txt.')], worker: [] } });
  const m = managerOf(h);
  let saved;
  try {
    m.orchestrationControl(h.conductor.runId, 'pause');
    h.conductor.on('event', event => {
      if (event.type !== 'orchestration_pause' || event.state !== 'held') return;
      saved = JSON.parse(fs.readFileSync(path.join(h.conductor.runDir, 'state.json'), 'utf8'));
      h.conductor.stopGraceful();
    });
    assert.equal((await h.conductor.run()).status, 'stopped');
    const { Conductor } = require('../src/conductor');
    const resumed = new Conductor({
      workspace: h.ws, goal: h.conductor.goal, sessions: h.sessions, roles: h.conductor.roles,
      runsDir: path.dirname(h.conductor.runDir), resume: saved, autoChecks: false,
    });
    await resumed.prepareResume();
    m.conductor = resumed;
    const old = saved.orchestrationPause;
    const fresh = resumed.snapshot().orchestrationPause;
    assert.ok(fresh);
    assert.notEqual(fresh.pauseId, old.pauseId);
    assert.equal(fresh.revision, old.revision + 1);
    await assert.rejects(m.orchestrationControl(resumed.runId, 'resume', old.pauseId, old.revision), /过期/);
    assert.equal(resumed.model.m.batches.length, 0);
    assert.equal(h.of('executor_started').length, 0);
  } finally { h.cleanup(); }
});
