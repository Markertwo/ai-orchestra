'use strict';
require('../scripts/test-sandbox').root();
const test = require('node:test');
const assert = require('node:assert/strict');
const { createProgress, reduceProgress, remaining, normalizePlan } = require('../src/shared/progress');
const { parseDialog, AgentSession } = require('../src/pty-session');
const { parseDecision } = require('../src/protocol');

const at = (s) => new Date(1800000000000 + s * 1000).toISOString();
const event = (type, seconds = 0, fields = {}) => ({ type, ts: at(seconds), ...fields });
const now = (s) => Date.parse(at(s));
const plan = [
  { step: '读取项目', status: 'completed' },
  { step: '实现功能', status: 'in_progress', estimated_minutes: 80 },
  { step: '验收和审查', status: 'pending', estimated_minutes: 3 },
];
const start = () => reduceProgress(createProgress(), event('run_started'));

test('Claude trust menu without numbers exposes both answers, including the selected exit', () => {
  const d = parseDialog('Claude Code\nSecurity guide\n❯ No, exit\n  Yes, I trust this folder\nEnter to confirm · Esc to cancel\n');
  assert.deepEqual(d.options, [{ n: 1, label: 'No, exit' }, { n: 2, label: 'Yes, I trust this folder' }]);
  assert.equal(d.selected, 1);
  assert.equal(d.canEnter, false);
  assert.equal(parseDialog('I will describe a trust menu:\nNo, exit\nYes, I trust this folder\n› Ask Codex to do anything'), null);
});

test('a generic Enter cannot accidentally select exit on a trust menu', async () => {
  const s = Object.create(AgentSession.prototype);
  s.state = 'starting'; s.screenText = () => '❯ No, exit\n  Yes, I trust this folder\nEnter to confirm · Esc to cancel';
  let keys = ''; s.pty = { write: (key) => { keys += key; } };
  await assert.rejects(s.answerDialog('enter'), /直接按 Enter 可能选中退出/);
  assert.equal(keys, '');
});

test('plan estimates are real remaining work, never round / maximum-round fractions', () => {
  const p = reduceProgress(start(), event('leader_decision', 0, { plan, decision: 'delegate' }));
  assert.equal(remaining(p, now(0)).text, '1h23m');
  assert.equal(remaining(p, now(60)).text, '1h22m');
  reduceProgress(p, event('round_started', 60, { round: 19, max_rounds: 20 }));
  assert.equal(remaining(p, now(60)).text, '1h22m');
  assert.equal(p.plan.filter((s) => s.status === 'completed').length, 1);
  assert.equal(remaining(p, now(6000)).text, '重新估算中', 'never counts down to a false completion');
});

test('overlapping terminal and human waits pause ETA exactly once, including plan revisions while paused', () => {
  const p = reduceProgress(start(), event('leader_decision', 0, { plan }));
  reduceProgress(p, event('terminal_attention', 60, { role: 'lead', on: true }));
  reduceProgress(p, event('awaiting_confirmation', 80));
  reduceProgress(p, event('terminal_attention', 90, { role: 'lead', on: false }));
  assert.deepEqual(remaining(p, now(5000)), { text: '1h22m', paused: true });
  reduceProgress(p, event('executor_started', 600));
  assert.equal(remaining(p, now(660)).text, '1h21m');
  reduceProgress(p, event('awaiting_answer', 660));
  reduceProgress(p, event('leader_decision', 700, { plan }));
  assert.equal(remaining(p, now(800)).text, '1h23m');
  reduceProgress(p, event('person_answered', 800));
  assert.equal(remaining(p, now(860)).text, '1h22m');
});

test('incomplete estimates stay unknown; rejected work and stopped runs retain unfinished steps', () => {
  const p = reduceProgress(start(), event('leader_decision', 0, { plan: [{ step: '实现', status: 'pending' }] }));
  assert.equal(remaining(p, now(100)).text, '估算中');
  reduceProgress(p, event('leader_decision', 100, { decision: 'done' }));
  assert.equal(p.plan[0].status, 'pending', 'a lead declaration is not app acceptance');
  reduceProgress(p, event('run_finished', 110, { status: 'error' }));
  assert.equal(p.plan[0].status, 'pending');
  assert.equal(remaining(p).text, '已结束');
  reduceProgress(p, event('terminal_attention', 120, { role: 'lead', on: true }));
  assert.equal(p.pausedAt, null, 'exited terminals cannot leave an ended run waiting');
});

test('replay and serialized snapshots restore the same progress; resume discards an outdated ETA', () => {
  const events = [event('run_started'), event('leader_decision', 10, { plan }), event('executor_started', 20),
    event('agent_progress', 50, { role: 'worker', text: '正在修改文件', plan: [{ step: '修复输入框', status: 'in_progress' }] })];
  const p = events.reduce((v, e) => reduceProgress(v, e), createProgress());
  const snapshot = JSON.parse(JSON.stringify(p));
  assert.deepEqual(remaining(snapshot, now(100)), remaining(p, now(100)));
  assert.equal(snapshot.taskPlan[0].step, '修复输入框');
  reduceProgress(snapshot, event('run_resumed', 80000));
  assert.equal(remaining(snapshot, now(80001)).text, '估算中');
  assert.equal(snapshot.plan.length, 3);
  reduceProgress(snapshot, event('run_finished', 80002, { status: 'done', verdict: { code: 'accepted' } }));
  assert.ok(snapshot.plan.every((s) => s.status === 'completed'));
});

test('untrusted plan fields are bounded and invalid estimates do not become false ETAs', () => {
  const parsed = parseDecision('```orchestra\n' + JSON.stringify({ decision: 'delegate', task: 'work', plan: [
    { step: '<script>x</script>', status: 'in_progress', estimated_minutes: -1 },
    { step: 'test', status: 'pending', estimated_minutes: '60' }, { step: 'bad', status: 'whatever' }, null,
  ] }) + '\n```');
  assert.equal(parsed.ok, true);
  assert.deepEqual(parsed.decision.plan.map((s) => s.estimated_minutes), [null, null]);
  assert.equal(normalizePlan(Array.from({ length: 1000 }, () => ({ step: 'x'.repeat(5000), status: 'pending' }))).length, 40);
});

test('the sidebar shares the final verdict with the rest of the app', () => {
  const p = reduceProgress(start(), event('leader_decision', 0, { plan }));
  reduceProgress(p, event('run_finished', 10, { status: 'done', verdict: { code: 'not_done' } }));
  assert.equal(p.plan[1].status, 'in_progress');
  assert.equal(remaining(p).text, '已结束');
  assert.equal(p.conclusion.label, '未完成');
});
test('a bare done without a report cannot complete the plan or turn the sidebar green', () => {
  const p = reduceProgress(start(), event('leader_decision', 0, { plan }));
  reduceProgress(p, event('run_finished', 10, { status: 'done', outcome: 'claimed passing check without report' }));
  assert.equal(p.plan[1].status, 'in_progress'); assert.equal(p.conclusion.tone, 'warn');
  assert.equal(p.conclusion.label, '完成但未核验');
});
