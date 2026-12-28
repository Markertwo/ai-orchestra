'use strict';
require('../scripts/test-sandbox').root();
const { test, assert, fs, ok, leadPrompts, workerPrompts, decision, delegate, done, worker } = require('./turn-limit-test-helpers');

ok('a worker that keeps working is not cut off at its idle limit', {
  script: { lead: [delegate('Run the slow suite.'), done()], worker: [worker('All suites pass.', [], { busyMs: 4500, tickMs: 300 })] },
  verify: '', conductor: { workerTimeoutMs: 1500 },
}, (h, outcome) => {
  assert.equal(outcome.status, 'done', JSON.stringify(h.of('executor_finished')));
  const f = h.of('executor_finished')[0];
  assert.equal(f.ok, true, 'busy for 3x its idle limit, with activity, and still done');
  assert.equal(f.report, 'All suites pass.');
  assert.ok(f.seconds > 4, 'it really ran past the idle limit');
});


ok('a turn that never stops is cut off at the hard limit; the worker is then asked what it did, and the lead gets that', {
  script: {
    lead: [delegate('Run the whole gate.'), done()],
    worker: [
      worker('(never sent)', [{ tool: 'Bash', command: 'npm run check' }], { trace: true, busyMs: 60000, tickMs: 300 }),
      worker('Ran npm run check (pass). npm test was still running: 2 of 5 files passed when I was stopped.'),
    ],
  },
  verify: '', conductor: { workerTimeoutMs: 1000 },
}, (h, outcome) => {
  assert.equal(outcome.status, 'done');
  const f = h.of('executor_finished')[0];
  assert.equal(f.ok, false);
  assert.match(f.problems[0], /^still working after 4s, the limit for one turn$/, 'the hard limit (4 x idle), not the idle one');
  assert.equal(f.late, true);
  assert.match(f.report, /2 of 5 files passed/, 'the report written after the stop reaches the lead instead of nothing');
  assert.equal(h.of('notice').filter((n) => n.code === 'worker_wrap_up').length, 1);
  const asked = workerPrompts(h)[1];
  assert.match(asked, /STOP working on the task/, 'the second message to the worker asks for its report only');
  // a real Claude worker read its interrupted command as "rejected" and reported that nothing had happened (run 20261020-212615)
  assert.match(asked, /rejected or interrupted, that was the app/);
  assert.match(asked, /What the app recorded during your stopped turn[^\n]*\n<<<UNTRUSTED steps [0-9a-f]{8}>>>\n- ran: npm run check\n/, 'the facts go with the request');
  const toLead = leadPrompts(h)[1];
  assert.match(toLead, /written after the turn was stopped at its limit/);
  assert.match(toLead, /- ran: npm run check/, 'the steps the app saw are in the lead\'s message');
  assert.match(toLead, /- ran: npm test # still running/);
  assert.ok(h.conductor.st.seconds.worker > 3, 'the failed turn\'s time counts in the report');
});

