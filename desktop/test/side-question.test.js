'use strict';
// "/btw": a side question answered in a throwaway read-only fork of the Lead's native conversation, never in the conversation itself.
const test = require('node:test');
const assert = require('node:assert/strict');
const { EventEmitter } = require('node:events');
const { CodexRpc } = require('../src/codex-rpc');
const { sideQuestion, claudeSideArgs, askClaude, SIDE_RULES } = require('../src/side-question');

function fakeClient({ status = 'completed', answer = '卡在第 2 轮的验收。' } = {}) {
  const client = new EventEmitter();
  client.calls = [];
  client.responses = [];
  client.respond = (id, result, error) => client.responses.push({ id, result, error });
  client.request = async (method, params) => {
    client.calls.push([method, params]);
    if (method === 'thread/fork') return { thread: { id: 'fork-1' } };
    if (method === 'turn/start') {
      setImmediate(() => {
        const n = (method, p) => client.emit('notification', method, { threadId: 'fork-1', ...p });
        n('thread/tokenUsage/updated', { tokenUsage: { total: { inputTokens: 51000, cachedInputTokens: 40000, outputTokens: 300 }, last: { inputTokens: 1000, cachedInputTokens: 0, outputTokens: 300 } } });
        n('item/completed', { item: { type: 'agentMessage', phase: 'commentary', text: 'looking' } });
        n('item/completed', { item: { type: 'agentMessage', text: answer } });
        n('turn/completed', { turn: { id: 't-side', status, error: status === 'failed' ? { message: 'boom' } : null } });
      });
      return { turn: { id: 't-side', status: 'inProgress' } };
    }
    return {};
  };
  return client;
}

test('codex: the side question runs in an ephemeral read-only fork, the main thread never sees it, and the fork is let go', async () => {
  const client = fakeClient();
  const rpc = new CodexRpc({ rpc: { model: 'gpt-5.5' }, sideChannel: {} }, { client });
  rpc.threadId = 'main-1';
  const mainEvents = [];
  rpc.on('public_event', (e) => mainEvents.push(e));
  rpc.on('turn', (e) => mainEvents.push(e));
  const r = await rpc.side('现在卡在哪？', { rules: SIDE_RULES, timeoutMs: 5000 });
  assert.equal(r.answer, '卡在第 2 轮的验收。');
  assert.ok(r.cost === null || r.cost > 0, 'priced from the fork\'s own requests only');
  const [fork, start] = client.calls;
  assert.equal(fork[0], 'thread/fork');
  assert.deepEqual({ threadId: fork[1].threadId, ephemeral: fork[1].ephemeral, sandbox: fork[1].sandbox, approvalPolicy: fork[1].approvalPolicy }, { threadId: 'main-1', ephemeral: true, sandbox: 'read-only', approvalPolicy: 'never' });
  assert.match(fork[1].developerInstructions, /Read only/);
  assert.equal(start[0], 'turn/start');
  assert.equal(start[1].threadId, 'fork-1');
  assert.deepEqual(start[1].sandboxPolicy, { type: 'readOnly' });
  assert.ok(client.calls.some(([m, p]) => m === 'thread/unsubscribe' && p.threadId === 'fork-1'));
  assert.ok(!client.calls.some(([, p]) => p && p.threadId === 'main-1' && p !== fork[1]), 'nothing is sent to the main thread');
  assert.deepEqual(mainEvents, [], 'the fork\'s events are not the main turn\'s');
  assert.equal(rpc.sideThreads.size, 0);
});

test('codex: a side question that fails says so, and a fork\'s question or approval request is answered without the person', async () => {
  const client = fakeClient({ status: 'failed' });
  const rpc = new CodexRpc({ rpc: {}, sideChannel: {} }, { client });
  rpc.threadId = 'main-1';
  const dialogs = [];
  rpc.on('dialog', (d) => dialogs.push(d));
  const pending = rpc.side('q', { rules: SIDE_RULES, timeoutMs: 5000 });
  await new Promise((r) => setImmediate(r));
  rpc.onRequest({ id: 7, method: 'item/tool/requestUserInput', params: { threadId: 'fork-1', questions: [{ id: 'a', question: 'which?' }] } });
  rpc.onRequest({ id: 8, method: 'item/commandExecution/requestApproval', params: { threadId: 'fork-1' } });
  await assert.rejects(pending, /没有答完（failed）：boom/);
  assert.deepEqual(dialogs, [], 'no question reaches the main terminal\'s dialog');
  assert.deepEqual(client.responses.map((r) => r.result), [{ answers: {} }, { decision: 'decline' }]);
  await assert.rejects(new CodexRpc({ rpc: {}, sideChannel: {} }, { client: fakeClient() }).side('q', { rules: '', timeoutMs: 100 }), /还没有开始/);
});

test('claude: a forked print-mode session that is not saved, with read tools only and the Lead\'s model', async () => {
  const launch = { file: 'claude.exe', cwd: 'C:\\w', env: { A: '1' }, sessionId: 'sess-1', args: ['--session-id', 'sess-1', '--model', 'opus'] };
  const args = claudeSideArgs(launch, '为什么用这个方案？');
  for (const flag of ['--fork-session', '--no-session-persistence']) assert.ok(args.includes(flag), flag);
  assert.equal(args[args.indexOf('--resume') + 1], 'sess-1');
  assert.equal(args[args.indexOf('--allowedTools') + 1], 'Read,Grep,Glob');
  assert.match(args[args.indexOf('--disallowedTools') + 1], /Bash.*Write.*Edit/);
  assert.equal(args[args.indexOf('--model') + 1], 'opus');
  assert.match(args[1], /为什么用这个方案？$/);
  const child = Object.assign(new EventEmitter(), { stdout: new EventEmitter(), stderr: new EventEmitter(), pid: 0 });
  let spawned;
  const answer = askClaude(launch, 'q', { spawnFn: (file, a, o) => { spawned = { file, o }; return child; }, timeoutMs: 5000 });
  child.stdout.emit('data', JSON.stringify({ type: 'result', is_error: false, result: ' 因为更稳。 ', total_cost_usd: 0.012 }) + '\n');
  child.emit('exit', 0);
  const r = await answer;
  assert.deepEqual({ answer: r.answer, cost: r.cost, engine: r.engine }, { answer: '因为更稳。', cost: 0.012, engine: 'claude' });
  assert.deepEqual(spawned.o.cwd, 'C:\\w');
  await assert.rejects(askClaude({ ...launch, sessionId: null }, 'q'), /还没有开始/);
});

test('the question itself: empty and oversized questions are refused', () => {
  assert.throws(() => sideQuestion('  '), /写下想问的问题/);
  assert.throws(() => sideQuestion('x'.repeat(4001)), /太长/);
  assert.equal(sideQuestion('  hi  '), 'hi');
});
