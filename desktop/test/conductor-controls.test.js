'use strict';
require('../scripts/test-sandbox').root();
const { test, assert, fs, path, T, ok, types, writeOk, simple, setup, delegate, done, worker, fence, Conductor } = require('./conductor-test-helpers');

ok('max rounds ends the run', {
  script: { lead: [delegate('a'), delegate('b')], worker: [worker('r1'), worker('r2')] }, conductor: { maxRounds: 2 },
}, (h, outcome) => {
  assert.equal(outcome.status, 'max_rounds');
  assert.equal(h.of('run_finished')[0].rounds, 2);
});


ok('a worker that stalls is interrupted after the timeout; repeated failures end the run', {
  script: { lead: [delegate('a'), delegate('b')], worker: [worker('never'), worker('never')] },
  workerEnv: { FAKE_STALL: '1' }, conductor: { workerTimeoutMs: 1500, maxFailures: 2 },
}, (h, outcome) => {
  assert.equal(outcome.status, 'executor_failures', JSON.stringify(types(h)));
  const f = h.of('executor_finished');
  assert.equal(f.length, 2);
  assert.ok(f.every((e) => e.ok === false && /no activity for/.test(e.problems[0])));
  assert.match(h.sessions.worker.buffer, /interrupted/, 'the stalled turn was interrupted with Esc');
});


test('confirm mode: reject stops, approve dispatches', T, async () => {
  for (const approve of [false, true]) {
    const h = await setup({ script: simple(), conductor: { confirm: true } });
    try {
      h.conductor.on('event', (e) => { if (e.type === 'awaiting_confirmation') setTimeout(() => h.conductor.respond(approve), 50); });
      const outcome = await h.conductor.run();
      if (approve) { assert.equal(outcome.status, 'done'); assert.equal(h.of('awaiting_confirmation').length, 1); }
      else { assert.equal(outcome.status, 'stopped'); assert.equal(h.of('executor_started').length, 0); assert.ok(!fs.existsSync(path.join(h.ws, 'ok.txt'))); }
    } finally { h.cleanup(); }
  }
});


test('stop: the step in progress is interrupted, what it changed is committed, the run ends', T, async () => {
  const h = await setup({ script: simple() });
  try {
    h.conductor.on('event', (e) => { if (e.type === 'executor_started') h.conductor.stopGraceful(); });
    const t0 = Date.now();
    const outcome = await h.conductor.run();
    assert.equal(outcome.status, 'stopped');
    assert.equal(h.of('round_started').length, 1);
    assert.equal(h.of('leader_started').length, 1, 'the lead was not asked again');
    assert.equal(h.of('executor_finished')[0].ok, false, 'the worker turn was cut short');
    assert.equal(h.of('commit').length, 1, 'whatever the worker had changed was committed');
    assert.ok(Date.now() - t0 < 15000, 'stopping does not wait for the turn to end on its own');
    assert.equal(h.git('status', '--porcelain').trim(), '', 'nothing is left uncommitted');
  } finally { h.cleanup(); }
});

// ---- the terminals themselves ------------------------------------------------------------------

test('not ready: nothing is pasted into the terminal', T, async () => {
  const h = await setup({ script: simple(), leadEnv: { FAKE_NO_READY: '1' } });
  try {
    h.sessions.lead.readyTimeoutMs = 1500;
    const outcome = await h.conductor.run();
    assert.equal(outcome.status, 'transport_error');
    assert.match(outcome.text, /did not become ready/);
    assert.equal(h.prompts().filter((p) => p.prompt).length, 0, 'the fake never received any message');
  } finally { h.cleanup(); }
});


test('a turn the person types by hand does not end the app\'s turn', T, async () => {
  for (const engine of ['claude', 'codex']) {
    const h = await setup({ script: { lead: [{ reply: 'manual reply' }, { reply: 'the app turn reply' }], worker: [] }, lead: { engine } });
    try {
      const s = h.sessions.lead;
      await s.waitReady(10000);
      s.write('hello from the keyboard\r');
      await new Promise((r) => setTimeout(r, 1500));
      const res = await s.submit('[orchestra:test:lead:1]\nreal message', { marker: '[orchestra:test:lead:1]', timeoutMs: 10000 });
      assert.equal(res.text, 'the app turn reply', engine);
    } finally { h.cleanup(); }
  }
});

