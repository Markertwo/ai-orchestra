'use strict';
require('../scripts/test-sandbox').root();
// How the app finds its own Codex session log among many, and reads Claude's transcript.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { CodexWatcher, TranscriptStats } = require('../src/watchers');
// Waits until `cond` holds (or `ms` passes) instead of a fixed sleep: under load a fixed sleep can end before the thing happened.
const until = async (cond, ms = 15000) => { const t0 = Date.now(); while (!cond() && Date.now() - t0 < ms) await new Promise((r) => setTimeout(r, 30)); };

const line = (type, payload) => JSON.stringify({ type, payload }) + '\n';
const dayDir = (root, delta = 0) => {
  const d = new Date(Date.now() + delta * 86400000);
  const dir = path.join(root, String(d.getFullYear()), String(d.getMonth() + 1).padStart(2, '0'), String(d.getDate()).padStart(2, '0'));
  fs.mkdirSync(dir, { recursive: true });
  return dir;
};
const turnEnd = (text) => line('event_msg', { type: 'task_complete', turn_id: 't', root_turn_id: 't', last_agent_message: text });
const wait = (ms) => new Promise((r) => setTimeout(r, ms));

test('Codex streams only the current turn public activity and native plan, without private reasoning', () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'orch-progress-'));
  const file = path.join(dayDir(root), 'rollout-progress.jsonl');
  const w = new CodexWatcher({ sessionsRoot: root });
  const progress = [];
  w.on('progress', (p) => progress.push(p));
  try {
    w.expect('[orchestra:progress:worker:1]');
    fs.writeFileSync(file, line('response_item', { type: 'message', role: 'user', content: '[orchestra:progress:worker:1]' }) +
      line('event_msg', { type: 'task_started', turn_id: 't' }) +
      line('response_item', { type: 'function_call', name: 'functions.update_plan', arguments: JSON.stringify({ plan: [{ step: '修复', status: 'in_progress' }] }) }) +
      line('response_item', { type: 'function_call', name: 'functions.exec_command', arguments: '{"cmd":"secret"}' }) +
      line('response_item', { type: 'message', role: 'assistant', phase: 'analysis', content: [{ type: 'output_text', text: 'PRIVATE' }] }) +
      line('response_item', { type: 'message', role: 'assistant', phase: 'commentary', content: [{ type: 'output_text', text: '正在修复菜单' }] }) +
      turnEnd('done') + line('response_item', { type: 'function_call', name: 'functions.update_plan', arguments: '{"plan":[{"step":"LATE","status":"completed"}]}' }));
    w.tick();
    assert.equal(progress.length, 3);
    assert.equal(progress[0].plan[0].step, '修复');
    assert.equal(progress[1].text, '正在运行命令');
    assert.equal(progress[2].text, '正在修复菜单');
    // the command is only in the step (the lead's trail; the conductor never logs it), never in what is shown
    assert.deepEqual(progress[1].step, { kind: 'command', command: 'secret' });
    assert.doesNotMatch(JSON.stringify(progress.map(({ step, ...shown }) => shown)), /PRIVATE|secret|LATE/);
    assert.doesNotMatch(JSON.stringify(progress), /PRIVATE|LATE/);
  } finally { w.stop(); fs.rmSync(root, { recursive: true, force: true }); }
});

test('Claude transcript exposes TodoWrite updates and tools, not its private thinking', () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'orch-plan-'));
  const file = path.join(root, 'transcript.jsonl');
  try {
    fs.writeFileSync(file, JSON.stringify({ type: 'assistant', message: { content: [
      { type: 'thinking', thinking: 'PRIVATE' }, { type: 'tool_use', name: 'TodoWrite', input: { todos: [{ content: '验证修复', status: 'in_progress' }] } },
      { type: 'tool_use', name: 'Bash', input: { command: 'secret' } },
    ] } }) + '\n');
    const s = new TranscriptStats(file); s.update();
    assert.equal(s.progress[0].plan[0].step, '验证修复');
    assert.equal(s.progress[1].text, '正在运行命令');
    assert.deepEqual(s.progress[1].step, { kind: 'command', command: 'secret' });
    assert.doesNotMatch(JSON.stringify(s.progress.map(({ step, ...shown }) => shown)), /PRIVATE|secret/);
    assert.doesNotMatch(JSON.stringify(s.progress), /PRIVATE/);
  } finally { fs.rmSync(root, { recursive: true, force: true }); }
});

async function bind(root, marker) {
  const w = new CodexWatcher({ sessionsRoot: root, startedAt: Date.now() - 1000 });
  const turns = [];
  w.on('turn', (t) => turns.push(t.text));
  w.expect(marker);
  await until(() => turns.length);                       // both callers expect exactly one turn
  await wait(300);                                      // (a wrongly counted second turn would show by now)
  w.stop();
  return { w, turns };
}

test('codex watcher: our log is found among many, even when it is huge and our message is at its very end', async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'orch-codex-'));
  const dir = dayDir(root);
  // a big log of an earlier conversation (20 MB), another session's log, and ours
  const big = path.join(dir, 'rollout-big.jsonl');
  const chunk = line('response_item', { type: 'message', role: 'assistant', content: 'x'.repeat(100000) });
  for (let i = 0; i < 200; i++) fs.appendFileSync(big, chunk);
  fs.writeFileSync(path.join(dir, 'rollout-other.jsonl'), line('response_item', { type: 'message', role: 'user', content: 'another session [orchestra:zzz:lead:1]' }) + turnEnd('NOT OURS'));
  const ours = path.join(dir, 'rollout-ours.jsonl');
  fs.writeFileSync(ours, chunk.repeat(30) + line('response_item', { type: 'message', role: 'user', content: '中文 [orchestra:r1:lead:1] go' }) + turnEnd('OUR ANSWER 中文'));
  const t0 = Date.now();
  const { turns } = await bind(root, '[orchestra:r1:lead:1]');
  assert.deepEqual(turns, ['OUR ANSWER 中文']);
  assert.ok(Date.now() - t0 < 3000);
});

test('codex watcher: a marker whose line straddles the start of the read window (multi-byte text around it) is still found exactly', async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'orch-codex-'));
  const dir = dayDir(root);
  const file = path.join(dir, 'rollout-edge.jsonl');
  // pad so that the window start (512 KB from the end) falls inside multi-byte characters before our line
  const filler = line('response_item', { type: 'message', role: 'assistant', content: '汉字'.repeat(40000) });
  fs.writeFileSync(file, filler.repeat(3) + line('response_item', { type: 'message', role: 'user', content: '[orchestra:edge:lead:1]' }) + turnEnd('EDGE ANSWER'));
  const { turns } = await bind(root, '[orchestra:edge:lead:1]');
  assert.deepEqual(turns, ['EDGE ANSWER']);
});

test('codex watcher: logs of other days beyond yesterday/tomorrow are never looked at; yesterday\'s still works (a run across midnight)', async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'orch-codex-'));
  const old = path.join(dayDir(root, -40), 'rollout-old.jsonl');
  fs.writeFileSync(old, line('response_item', { type: 'message', role: 'user', content: '[orchestra:old:lead:1]' }) + turnEnd('FROM 40 DAYS AGO'));
  let { turns } = await bind(root, '[orchestra:old:lead:1]');
  assert.deepEqual(turns, [], 'the old folder is not even listed');
  const yesterday = path.join(dayDir(root, -1), 'rollout-y.jsonl');
  fs.writeFileSync(yesterday, line('response_item', { type: 'message', role: 'user', content: '[orchestra:y:lead:1]' }) + turnEnd('YESTERDAY LOG'));
  ({ turns } = await bind(root, '[orchestra:y:lead:1]'));
  assert.deepEqual(turns, ['YESTERDAY LOG']);
});

test('claude transcript: usage per message id (one message can span lines), model, and interruptions', () => {
  const f = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'orch-tr-')), 't.jsonl');
  const asst = (id, usage, model = 'claude-haiku-5-5') => JSON.stringify({ type: 'assistant', uuid: 'u' + Math.random(), message: { id, model, usage } }) + '\n';
  fs.writeFileSync(f,
    asst('m1', { input_tokens: 10, output_tokens: 5, cache_creation_input_tokens: 100, cache_read_input_tokens: 9000 }) +
    asst('m1', { input_tokens: 10, output_tokens: 5, cache_creation_input_tokens: 100, cache_read_input_tokens: 9000 }) +      // the same message, a second line
    asst('m2', { input_tokens: 1, output_tokens: 2 }, '<synthetic>') +
    JSON.stringify({ type: 'user', message: { role: 'user', content: [{ type: 'text', text: '[Request interrupted by user for tool use]' }] } }) + '\n');
  const s = new TranscriptStats(f);
  s.update();
  const { cost, unpriced, detail, measured, observations, availableFields, source, ...tokens } = s.totals();
  assert.equal(measured, true); assert.equal(observations, 1); assert.equal(source, 'claude-transcript');
  assert.deepEqual(availableFields, ['input', 'output', 'cacheRead', 'cacheWrite']);
  assert.deepEqual(tokens, { fresh: 10 + 100 + 5 + 1 + 2, output: 5 + 2, cacheRead: 9000 }, 'cache reads are not fresh work, duplicates are not counted twice');
  // the same split the way it is billed: tokens of every kind, and what each kind cost (the synthetic message is counted, not billed)
  assert.deepEqual([detail.input, detail.cacheRead, detail.cacheWrite, detail.output], [11, 9000, 100, 7]);
  assert.ok(Math.abs(detail.usd.cacheRead - 9000 * 0.01 / 1e6) < 1e-15 && Math.abs(detail.usd.cacheWrite - 100 * 0.125 / 1e6) < 1e-15, 'cache parts at their own rates');
  // Haiku 5.5: input 0.10, output 0.50, cache write 0.125, cache read 0.01 per MTok; the synthetic message is not billed
  assert.ok(Math.abs(cost - (10 * 0.1 + 5 * 0.5 + 100 * 0.125 + 9000 * 0.01) / 1e6) < 1e-12, `cost ${cost}`);
  assert.equal(unpriced, false);
  assert.equal(s.model, 'claude-haiku-5-5', 'a synthetic model name is ignored');
  assert.equal(s.interrupts, 1);
  fs.appendFileSync(f, asst('m3', { input_tokens: 4, output_tokens: 4 }));
  s.update();
  assert.equal(s.totals().fresh, 10 + 100 + 5 + 3 + 8, 'new lines are picked up incrementally');
});
