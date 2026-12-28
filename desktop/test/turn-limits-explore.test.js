'use strict';
require('../scripts/test-sandbox').root();
const { test, assert, fs, path, ok, leadPrompts, workerPrompts, decision, delegate, done, worker, fence } = require('./turn-limit-test-helpers');

ok('daily mode: the lead is told to keep it to one or two tasks', {
  script: { lead: [delegate('Create ok.txt.'), done()], worker: [worker('Created ok.txt.', [{ tool: 'Write', path: 'ok.txt', content: 'x' }])] },
  conductor: { mode: 'quick' },
}, (h, outcome) => {
  assert.equal(outcome.status, 'done');
  assert.match(leadPrompts(h)[0], /MODE: DAILY TASK/);
  assert.doesNotMatch(leadPrompts(h)[0], /MODE: EXPLORATION/);
  assert.equal(h.of('run_started')[0].work_mode, 'quick');
  assert.equal(h.of('run_started')[0].mode, 'terminal', 'the run type keeps its documented field');
  assert.equal(h.conductor.snapshot().settings.mode, 'quick');
});


ok('explore mode: a charter, a ledger shown back every round, a repeated hypothesis is sent back, and circling stops the run', {
  script: {
    lead: [
      decision({ decision: 'delegate', task: 'Measure what start-up reads from disk.', title: 'exp 1', brief: '先从缓存查起。',
        explore: { charter: { question: 'Why is start-up slow?', success: 'a measured cause', stop: '3 experiments without a new fact' }, hypothesis: 'the cache is cold on every start' } }),
      decision({ decision: 'delegate', task: 'Measure the cache again.', title: 'exp 2', explore: { hypothesis: 'The cache is cold on every start.', learned: 'start-up reads 40 MB from disk' } }),
      decision({ decision: 'delegate', task: 'Profile the parser.', title: 'exp 3', explore: { hypothesis: 'the parser is quadratic in file size', learned: 'nothing' } }),
    ],
    worker: [worker('Start-up reads 40 MB from disk.')],
  },
  verify: '', conductor: { mode: 'explore', maxStagnation: 2 },
}, (h, outcome) => {
  assert.equal(outcome.status, 'stagnation', JSON.stringify(h.of('notice')));
  const lead = leadPrompts(h);
  assert.match(lead[0], /MODE: EXPLORATION/);
  assert.match(lead[0], /You have 3 question\(s\) in this run/);
  assert.match(workerPrompts(h)[0], /This task is an experiment/);
  assert.match(lead[1], /EXPLORATION LEDGER[^\n]*\nQuestion: Why is start-up slow\?\nAnswered when: a measured cause\nStop when: 3 experiments without a new fact\n- Round 1: "the cache is cold on every start" -> \(result not reported yet\)/);
  assert.match(lead[2], /repeats the one tested in round 1 \("the cache is cold on every start"\), whose result was: start-up reads 40 MB from disk/);
  assert.equal(h.of('executor_started').length, 1, 'neither the repeat nor the circling round cost a worker turn');
  assert.deepEqual(h.of('notice').filter((n) => n.code.startsWith('explore_')).map((n) => n.code), ['explore_repeat']);
  assert.equal(h.of('lead_brief')[0].text, '先从缓存查起。');
  assert.equal(h.of('explore_charter')[0].question, 'Why is start-up slow?');
  const report = fs.readFileSync(path.join(h.conductor.runDir, 'report.md'), 'utf8');
  assert.match(report, /## 探索记录/);
  assert.match(report, /\| 1 \| the cache is cold on every start \| start-up reads 40 MB from disk \|/);
  assert.match(report, /自动化程度：探索/);
});

// a real run (20261020-213634): the worker refused the path of round 1's experiment, the lead sent the same hypothesis again, the app
// sent it back as a repeat, and the lead made up the opposite hypothesis to get past the rule

ok('explore mode: an experiment that never ran may be sent again once with retry; a second retry is a repeat', {
  script: {
    lead: [
      decision({ decision: 'delegate', task: 'Time a, b, c with a script in the scratchpad.', title: 'exp 1',
        explore: { charter: { question: 'Which is slowest?', success: 'timings', stop: '3 rounds' }, hypothesis: 'b is the slowest because its list concatenation is quadratic' } }),
      decision({ decision: 'delegate', task: 'Time a, b, c inline from the workspace.', title: 'exp 1 again',
        explore: { hypothesis: 'b is the slowest because its list concatenation is quadratic', learned: 'round 1 did not run: the worker refused the scratchpad path', retry: true } }),
      decision({ decision: 'delegate', task: 'Time them once more.', title: 'exp 1 third',
        explore: { hypothesis: 'b is the slowest because its list concatenation is quadratic', learned: 'b 0.3 s, c 0.001 s, a 0.0005 s', retry: true } }),
      done(),
    ],
    worker: [worker('I could not run it: the scratchpad is outside the workspace.'), worker('b 0.3 s, c 0.001 s, a 0.0005 s.')],
  },
  verify: '', conductor: { mode: 'explore', maxStagnation: 3 },
}, (h, outcome) => {
  assert.equal(outcome.status, 'done', JSON.stringify(h.of('notice')));
  assert.match(leadPrompts(h)[0], /may you send it once more, with "retry": true/);
  assert.equal(h.of('executor_started').length, 2, 'the retry reached the worker, the second one did not');
  assert.deepEqual(h.of('notice').filter((n) => n.code.startsWith('explore_')).map((n) => n.code), ['explore_retry', 'explore_repeat']);
  const back = leadPrompts(h)[3];
  assert.match(back, /repeats the one tested in round 1/);
  assert.doesNotMatch(back, /"retry": true/, 'no second retry is offered');
  assert.deepEqual(h.conductor.st.ledger.map((e) => [e.round, e.retryOf || null]), [[1, null], [2, 1]]);
  assert.match(leadPrompts(h)[2], /- Round 2 \(round 1 again\): "b is the slowest/);
});

// real runs (20261021, Codex and Claude leads): the experiment that answered the question had no result in the report, because a
// result is filed with the next decision and a "done" was never filed
for (const [how, final, expected] of [
  ['its learned', decision({ decision: 'done', approved: true, summary: 'b is slowest', checklist: [{ item: 'the goal', met: true, evidence: 'timings' }], explore: { learned: 'b 0.3 s, a 0.0005 s' } }), 'b 0.3 s, a 0.0005 s'],
  ['the answer itself when it gives none', done(), 'looks good'],
]) ok(`explore mode: the last experiment's result is filed with the accepted done (${how})`, {
  script: {
    lead: [
      decision({ decision: 'delegate', task: 'Time a and b.', title: 'exp 1', explore: { charter: { question: 'Which is slowest?', success: 'timings', stop: '2 rounds' }, hypothesis: 'b is quadratic' } }),
      final,
    ],
    worker: [worker('b 0.3 s, a 0.0005 s.')],
  },
  verify: '', conductor: { mode: 'explore' },
}, (h, outcome) => {
  assert.equal(outcome.status, 'done', JSON.stringify(h.of('notice')));
  assert.deepEqual(h.conductor.st.ledger.map((e) => e.result), [expected]);
  assert.match(fs.readFileSync(path.join(h.conductor.runDir, 'report.md'), 'utf8'), new RegExp(`\\| 1 \\| b is quadratic \\| ${expected.replace(/\./g, '\\.')} \\|`));
});


ok('explore mode: questions reach the person without being pushed back, up to the mode\'s budget', {
  script: {
    lead: [
      ...[1, 2, 3, 4].map((i) => decision({ decision: 'ask', question: `Q${i}?`, options: ['A', 'B'] })),
      done({ checklist: [{ item: 'the goal', met: true, evidence: 'answers' }] }),
    ],
    worker: [],
  },
  verify: '', conductor: { mode: 'explore' },
}, (h, outcome) => {
  assert.equal(outcome.status, 'done');
  assert.deepEqual(h.of('awaiting_answer').map((e) => e.question), ['Q1?', 'Q2?', 'Q3?'], 'no push-back in explore mode, at most 3');
  assert.equal(h.of('notice').filter((n) => n.code === 'ask_over_budget').length, 1);
  assert.match(leadPrompts(h)[4], /you have used the 3 question\(s\) this run allows/);
}, (h) => h.conductor.on('event', (e) => { if (e.type === 'awaiting_answer') setTimeout(() => h.conductor.answer('A'), 50); }));

