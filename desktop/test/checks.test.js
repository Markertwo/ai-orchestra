'use strict';
require('../scripts/test-sandbox').root();
// No verify command of the person's: the app offers the project's own test commands, the lead chooses among them by id, and the
// app runs the chosen ones itself after every task and on "done". Real PTYs with the fake agents (see helpers.js).
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { setup, fence, done, worker, CHECK_OK } = require('./helpers');

const T = { timeout: 120000 };
// a workspace whose own tests (python unittest in tests/) pass once ok.txt exists
const withProjectTests = (h) => {
  fs.mkdirSync(path.join(h.ws, 'tests'));
  fs.writeFileSync(path.join(h.ws, 'tests', 'test_flag.py'),
    'import os, unittest\nclass T(unittest.TestCase):\n    def test_flag(self):\n        self.assertTrue(os.path.exists("ok.txt"))\n');
};
const run = (name, opts, fn) => test(name, T, async () => {
  const h = await setup(opts);
  try { withProjectTests(h); await fn(h, await h.conductor.run()); } finally { h.cleanup(); }
});
const decide = (fields) => ({ reply: `Plan.\n${fence({ decision: 'delegate', summary: 'next', title: 'step', approved: false, ...fields })}` });
const prompts = (h, role) => h.prompts().filter((p) => p.role === role && p.prompt).map((p) => p.prompt);
const report = (h) => h.of('delivery_report')[0].report;

run('the lead chooses a check of the project, and the app runs it after the task and on done', {
  script: {
    lead: [decide({ task: 'Create ok.txt.', checks: ['c1'] }), done()],
    worker: [worker('Created ok.txt.', [{ tool: 'Write', path: 'ok.txt', content: 'ok' }])],
  },
  verify: '',
}, (h, outcome) => {
  assert.equal(outcome.status, 'done');
  const offered = h.of('run_started')[0].offered_checks;
  assert.deepEqual(offered.map((c) => [c.id, c.command]), [['c1', 'python -m unittest discover -s tests -q']]);
  assert.match(prompts(h, 'lead')[0], /CHECKS THE PROJECT DEFINES[\s\S]*- c1: python -m unittest discover -s tests -q/);
  const chosen = h.of('checks_chosen');
  assert.equal(chosen.length, 1);
  assert.deepEqual(chosen[0].checks.map((c) => c.id), ['c1']);
  assert.match(prompts(h, 'worker')[0], /Verification command \(run from this directory\): .*python -m unittest/, 'the worker knows what will be run');
  const runs = h.of('verify_result');
  assert.deepEqual(runs.map((v) => [v.phase, v.status]), [['initial', 'na'], ['after_executor', 'pass'], ['on_done', 'pass']]);
  // nothing changed after the passing check: the final one takes its result instead of running the suite again
  assert.deepEqual([runs[2].reused_from?.phase, runs[2].reused_from?.evidence_id], ['after_executor', runs[1].evidence_id]);
  assert.equal(h.of('verify_started').length, 2, 'the suite ran at the start and after the task only');
  assert.match(report(h).verify.last.reusedFrom ? 'reused' : '', /reused/);
  assert.match(prompts(h, 'lead')[1], /Verify: PASS/);
  const r = report(h);
  assert.equal(r.verdict.code, 'accepted');
  assert.match(r.verdict.title, /领导选的项目自带检查/);
  assert.equal(r.verify.chosenByLead, true);
});

run('a check dropped after it failed is named in the report, and an id that was not offered is ignored and said', {
  script: {
    lead: [decide({ task: 'Look around.', checks: ['zz', 'c1'] }), { reply: fence({ decision: 'done', summary: 'enough', task: '', title: '', approved: true, checks: [], checklist: [{ item: 'the goal', met: true, evidence: 'x' }] }) }],
    worker: [worker('Looked, changed nothing.', [{ tool: 'Write', path: 'notes.md', content: 'n' }])],
  },
  verify: '',
}, (h, outcome) => {
  assert.equal(outcome.status, 'done');
  assert.match(prompts(h, 'lead')[1], /`checks` named "zz", not among the checks the app offered \(c1\); ignored/);
  assert.match(prompts(h, 'lead')[1], /Verify: FAIL/);
  const chosen = h.of('checks_chosen');
  assert.deepEqual(chosen.map((e) => e.checks.map((c) => c.id)), [['c1'], []]);
  assert.deepEqual(chosen[1].dropped.map((d) => [d.id, d.last]), [['c1', 'fail']]);
  const r = report(h);
  assert.equal(r.verdict.code, 'reviewed');
  assert.ok(r.open.some((o) => /撤下了验收.*最后一次未通过/.test(o)), r.open.join('\n'));
});

run('a verify command of the person\'s wins: nothing is offered and `checks` changes nothing', {
  script: {
    lead: [decide({ task: 'Create ok.txt.', checks: ['c1'] }), done()],
    worker: [worker('Created ok.txt.', [{ tool: 'Write', path: 'ok.txt', content: 'ok' }])],
  },
}, (h, outcome) => {
  assert.equal(outcome.status, 'done');
  assert.deepEqual(h.of('run_started')[0].offered_checks, []);
  assert.doesNotMatch(prompts(h, 'lead')[0], /CHECKS THE PROJECT DEFINES/);
  assert.equal(h.of('checks_chosen').length, 0);
  assert.match(h.conductor.verify, new RegExp(path.basename(CHECK_OK)));
});

run('with the setting off, nothing is offered', {
  script: { lead: [decide({ task: 'Create ok.txt.' }), done()], worker: [worker('Created ok.txt.', [{ tool: 'Write', path: 'ok.txt', content: 'ok' }])] },
  verify: '', conductor: { autoChecks: false },
}, (h, outcome) => {
  assert.equal(outcome.status, 'done');
  assert.deepEqual(h.of('run_started')[0].offered_checks, []);
  assert.doesNotMatch(prompts(h, 'lead')[0], /CHECKS THE PROJECT DEFINES/);
});
