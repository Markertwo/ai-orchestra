'use strict';
require('../scripts/test-sandbox').root();
const { test, assert, fs, path, ok, leadPrompts, workerPrompts, decision, noteDuringRound1, delegate, done, worker, fence } = require('./turn-limit-test-helpers');

ok('the steps the app recorded are shown to the lead next to the worker\'s own report', {
  script: {
    lead: [delegate('Create ok.txt and run the tests.'), done()],
    worker: [worker('Created ok.txt; tests pass.', [{ tool: 'Write', path: 'ok.txt', content: 'x' }, { tool: 'Bash', command: 'python -m pytest -q' }], { trace: true })],
  },
}, (h, outcome) => {
  assert.equal(outcome.status, 'done');
  const toLead = leadPrompts(h)[1];
  assert.match(toLead, /Steps the app recorded during the worker's turn[^\n]*\n<<<UNTRUSTED steps ([0-9a-f]{8})>>>\n- edited: ok\.txt\n- ran: python -m pytest -q\n<<<END \1>>>/);
  assert.equal(h.of('executor_finished')[0].steps, 2);
});

// The run that started this work (20261020-112519): the person's long note waited behind a 20-minute worker turn and never
// arrived. While the worker works the lead's terminal is idle, so the note is read at once.

ok('a note written while the worker works reaches the lead at once; "continue" leaves the worker alone', {
  script: {
    lead: [delegate('Run the slow suite.'), { reply: fence({ decision: 'continue', summary: '好的，跑完这轮测试后再处理。' }) }, done()],
    worker: [worker('All suites pass.', [], { busyMs: 4000, tickMs: 300 })],
  },
  verify: '',
}, (h, outcome) => {
  assert.equal(outcome.status, 'done');
  assert.equal(h.of('user_note')[0].consult, true);
  const lead = leadPrompts(h);
  assert.match(lead[1], /MESSAGE FROM THE PERSON[^\n]*\n- 顺便把 README 也更新一下/);
  assert.match(lead[1], /while the worker is busy with the task of round 1/);
  assert.match(lead[1], /Run the slow suite\./);
  assert.deepEqual(h.of('lead_consult').map((e) => [e.decision, e.applied, e.summary]), [['continue', false, '好的，跑完这轮测试后再处理。']]);
  const f = h.of('executor_finished')[0];
  assert.equal(f.ok, true, 'the worker was not disturbed');
  assert.equal(f.report, 'All suites pass.');
  assert.ok(lead[1].indexOf('MESSAGE FROM THE PERSON') >= 0 && !/MESSAGE FROM THE PERSON/.test(lead[2]), 'delivered once, not again with the round result');
  assert.equal(h.of('notice').filter((n) => n.code === 'worker_wrap_up').length, 0);
}, noteDuringRound1('顺便把 README 也更新一下'));


ok('a note written while the lead is deciding is read when the worker starts, not after the worker\'s turn', {
  script: {
    lead: [delegate('Run the slow suite.', { step: { delay: 1500 } }), { reply: fence({ decision: 'continue', summary: '收到。' }) }, done()],
    worker: [worker('All suites pass.', [], { busyMs: 3000, tickMs: 300 })],
  },
  verify: '',
}, (h, outcome) => {
  assert.equal(outcome.status, 'done');
  assert.equal(h.of('user_note')[0].consult, false, 'the lead was busy: queued');
  assert.equal(h.of('lead_consult').length, 1);
  assert.match(leadPrompts(h)[1], /MESSAGE FROM THE PERSON[^\n]*\n- 别忘了中文文案/);
  const consulted = h.of('lead_consult')[0].seq;
  assert.ok(consulted < h.of('executor_finished')[0].seq, 'answered while the worker was still working');
}, (h) => h.conductor.on('event', (e) => { if (e.type === 'leader_started' && e.round === 1) setTimeout(() => h.conductor.addNote('别忘了中文文案'), 300); }));


ok('"redirect" after a note stops the worker\'s turn; it reports what it did, and the round is not counted as a failure', {
  script: {
    lead: [
      delegate('Build the parser and the UI.'),
      { reply: fence({ decision: 'redirect', summary: 'The person wants only the parser now.' }) },
      delegate('Only finish the parser.'),
      done(),
    ],
    worker: [
      worker('(never sent)', [{ tool: 'Write', path: 'ui.txt', content: 'half' }], { trace: true, stall: true }),
      worker('I had written ui.txt (half done); the parser was not started.'),
      worker('Parser done.', [{ tool: 'Write', path: 'parser.txt', content: 'ok' }]),
    ],
  },
  verify: '', conductor: { maxFailures: 1 },
}, (h, outcome) => {
  assert.equal(outcome.status, 'done', 'one stopped round with maxFailures 1 does not end the run');
  assert.deepEqual(h.of('lead_consult').map((e) => [e.decision, e.applied]), [['redirect', true]]);
  const f = h.of('executor_finished')[0];
  assert.equal(f.ok, false);
  assert.equal(f.redirected, true);
  assert.equal(f.late, true);
  assert.deepEqual(f.problems, ['stopped by the lead after a message from the person']);
  assert.match(f.report, /ui\.txt \(half done\)/);
  const wrap = h.of('notice').find((n) => n.code === 'worker_wrap_up');
  assert.equal(wrap.reason, 'redirect');
  assert.match(workerPrompts(h)[1], /STOP working on the task: the lead changed the plan after a message from the person\./);
  assert.match(workerPrompts(h)[1], /- edited: ui\.txt/);
  const lead = leadPrompts(h);
  assert.match(lead[2], /Worker status: STOPPED by you after the person's message \(your reason: The person wants only the parser now\.\)/);
  assert.match(lead[2], /Worker report \(written after you stopped it; the work is unfinished\)/);
  assert.equal(h.of('executor_started').length, 2, 'the redirect round and the new task');
  assert.equal(h.of('notice').filter((n) => n.code === 'no_progress').length, 0);
}, noteDuringRound1('先只做 parser，UI 以后再说'));


ok('what the person wrote to the lead is not lost when the run ends before the lead\'s next turn', {
  script: { lead: [delegate('Create ok.txt.')], worker: [worker('Created ok.txt.', [{ tool: 'Write', path: 'ok.txt', content: 'x' }], { delay: 2500 })] },
  conductor: { maxRounds: 1 },
}, (h, outcome) => {
  assert.equal(outcome.status, 'max_rounds');
  const n = h.of('notice').find((e) => e.code === 'notes_undelivered');
  assert.ok(n, 'said as a notice');
  assert.deepEqual(n.notes, ['也请顺便更新 README']);
  assert.deepEqual(h.of('run_finished')[0].undelivered_notes, ['也请顺便更新 README'], 'and handed back to the window');
  const report = fs.readFileSync(path.join(h.conductor.runDir, 'report.md'), 'utf8');
  assert.match(report, /写给领导的话没有送到/);
}, (h) => h.conductor.on('event', (e) => { if (e.type === 'commit') h.conductor.addNote('也请顺便更新 README'); }));   // after the worker's turn: no consult

