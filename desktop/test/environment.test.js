'use strict';
require('../scripts/test-sandbox').root();
// The worker's environment as the app measured it before the run (PRD §10.3-1, AT59): when the person starts anyway in a sandbox
// that cannot start programs with pipes, the run records it and both agents are told, so the worker reports such a failure
// instead of retrying it. (The measurement itself runs the real `codex sandbox` and is checked in the windows-real evidence.)
const test = require('node:test');
const assert = require('node:assert/strict');
const protocol = require('../src/protocol');
const { setup, worker, v2delegate, v2finish } = require('./helpers');

const T = { timeout: 120000 };
const EPERM = { pipes: 'eperm', detail: 'a child started with pipes inside the sandbox failed: EPERM', acknowledged: true };

test('prompts: the measured limit is said to the lead and to the worker, and nothing is said when there is none', () => {
  const lead = protocol.leadFirst({ marker: 'm', goal: 'g', verifyShown: 'v', feedback: '', network: false, environment: EPERM });
  assert.match(lead, /ENVIRONMENT \(measured by the app\): In the worker's sandbox a program cannot start another program WITH PIPES/);
  assert.match(lead, /the app runs the checks itself, outside that sandbox/);
  const task = protocol.workerMessage({ marker: 'm', task: 'do it', verifyShown: '', first: false, environment: EPERM });
  assert.match(task, /If a command fails with EPERM \/ spawn EPERM, do not retry it/);
  for (const environment of [null, { pipes: 'ok' }, { pipes: 'unknown' }]) {
    assert.doesNotMatch(protocol.leadFirst({ marker: 'm', goal: 'g', verifyShown: 'v', feedback: '', environment }), /ENVIRONMENT/);
    assert.doesNotMatch(protocol.workerMessage({ marker: 'm', task: 't', verifyShown: '', first: true, environment }), /ENVIRONMENT/);
  }
  assert.match(protocol.WORKER_RULES, /NEEDS THE PERSON:/, 'work outside the workspace goes to the person with the exact command');
  assert.match(protocol.WORKER_RULES, /Do not start sub-agents/);
});

test('a run started knowingly in a pipe-limited sandbox records it, says so once, and the agents get the fact', T, async () => {
  const h = await setup({
    script: { lead: [v2delegate('Create ok.txt.'), v2finish()], worker: [worker('Created ok.txt.', [{ tool: 'Write', path: 'ok.txt', content: 'x' }])] },
    conductor: { environment: EPERM },
  });
  try {
    const outcome = await h.conductor.run();
    assert.equal(outcome.status, 'done');
    assert.deepEqual(h.of('run_started')[0].environment, EPERM);
    assert.equal(h.of('notice').filter((n) => n.code === 'environment_limited').length, 1);
    const sent = h.of('message_sent');
    assert.ok(sent.find((m) => m.role === 'lead').text.includes('ENVIRONMENT (measured by the app)'));
    assert.ok(sent.find((m) => m.role === 'worker').text.includes('spawn EPERM, do not retry'));
  } finally { h.cleanup(); }
});
