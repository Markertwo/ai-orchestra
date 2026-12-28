'use strict';
require('../scripts/test-sandbox').root();
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { EventEmitter } = require('node:events');
const { WebSocketServer } = require('ws');
const { RpcClient, CodexRpc, transportError } = require('../src/codex-rpc');
const { AgentSession } = require('../src/pty-session');
const { ClaudeWatcher, CodexWatcher } = require('../src/watchers');
const { setup, delegate, done } = require('./helpers');
const wait = (ms) => new Promise(r => setTimeout(r, ms));
const line = (type, payload) => JSON.stringify({ type, payload }) + '\n';
const launch = () => ({ cwd: os.tmpdir(), env: {}, expect: {}, sideChannel: { kind: 'codex', fast: false }, rpc: { model: 'gpt-6.1-sol', policy: { type: 'readOnly' } } });
class Client extends EventEmitter {
  request(method, params) { return this.handler(method, params); }
  close() {}
  respond(id, result, error) { this.response = { id, result, error }; }
}

test('RPC acknowledges the returned turn before compaction and ignores late or unrelated completions', async () => {
  const client = new Client();
  const rpc = new CodexRpc(launch(), { client });
  rpc.threadId = 'thread';
  const prompts = [], turns = [], phases = [];
  rpc.on('prompt', x => prompts.push(x)); rpc.on('turn', x => turns.push(x)); rpc.on('activity', x => phases.push(x.phase));
  client.handler = async () => {
    // Notifications may beat the response. They must be associated with its returned id, never the next turn.
    rpc.onEvent('turn/started', { threadId: 'thread', turn: { id: 'ours' } });
    rpc.onEvent('item/started', { threadId: 'thread', turnId: 'ours', item: { type: 'contextCompaction' } });
    rpc.onEvent('turn/completed', { threadId: 'thread', turn: { id: 'old', status: 'completed', items: [] } });
    return { turn: { id: 'ours', status: 'inProgress' } };
  };
  rpc.expect('[orchestra:test:worker:1]'); await rpc.submit('task');
  assert.equal(prompts.length, 1); assert.equal(prompts[0].turnId, 'ours'); assert.ok(phases.includes('compacting')); assert.equal(turns.length, 0);
  rpc.onEvent('turn/completed', { threadId: 'elsewhere', turn: { id: 'ours', status: 'completed' } });
  assert.equal(turns.length, 0);
  rpc.onEvent('item/completed', { threadId: 'thread', turnId: 'ours', item: { type: 'agentMessage', text: 'done' } });
  rpc.onEvent('turn/completed', { threadId: 'thread', turn: { id: 'ours', status: 'completed' } });
  assert.equal(turns[0].text, 'done'); assert.equal(rpc.activeId, null);
});

test('RPC cancellation while turn/start is pending interrupts exactly the acknowledged turn', async () => {
  const client = new Client(); const rpc = new CodexRpc(launch(), { client }); rpc.threadId = 'thread';
  let acknowledge; const calls = [];
  client.handler = (method, params) => { calls.push({ method, params }); return method === 'turn/start' ? new Promise(r => { acknowledge = r; }) : Promise.resolve({}); };
  rpc.expect('marker'); const submitted = rpc.submit('task'); const cancelled = rpc.interrupt();
  assert.equal(calls.length, 1);
  acknowledge({ turn: { id: 'exact-turn', status: 'inProgress' } });
  await Promise.all([submitted, cancelled]);
  assert.equal(calls[1].method, 'turn/interrupt'); assert.equal(calls[1].params.turnId, 'exact-turn');
});

test('RPC handles native questions and never silently approves an unexpected permission request', () => {
  const client = new Client(); const rpc = new CodexRpc(launch(), { client }); const dialogs = [];
  rpc.on('dialog', d => dialogs.push(d));
  rpc.onRequest({ id: 9, method: 'item/tool/requestUserInput', params: { questions: [{ id: 'q', question: 'Choose', options: [{ label: 'A' }, { label: 'B' }] }] } });
  assert.equal(dialogs[0].question, 'Choose'); rpc.answerQuestion(2);
  assert.deepEqual(client.response.result, { answers: { q: { answers: ['B'] } } }); assert.equal(dialogs.at(-1), null);
  rpc.onRequest({ id: 10, method: 'item/commandExecution/requestApproval', params: {} });
  assert.equal(client.response.result.decision, 'decline');
  rpc.onRequest({ id: 11, method: 'item/tool/requestUserInput', params: { questions: [{ id: 'free', question: 'Folder?' }] } });
  rpc.answerQuestion({ text: 'my-folder' });
  assert.deepEqual(client.response.result, { answers: { free: { answers: ['my-folder'] } } });
});

test('resumed protocol usage excludes historical tokens, pricing and reasoning and ignores repeated totals', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'orch-usage-resume-')); const file = path.join(dir, 'rollout.jsonl');
  fs.writeFileSync(file, line('event_msg', { type: 'token_count', info: { total_token_usage: { input_tokens: 1000, cached_input_tokens: 500, output_tokens: 100, reasoning_output_tokens: 70 } } }));
  const client = new Client(); const rpc = new CodexRpc({ ...launch(), resumed: true, resumeFile: file }, { client }); const usages = [];
  rpc.on('usage', u => usages.push(u));
  try {
    rpc.onUsage({ total: { inputTokens: 1000, cachedInputTokens: 500, outputTokens: 100, reasoningOutputTokens: 70 }, last: { inputTokens: 1000, outputTokens: 100 } });
    assert.equal(usages.at(-1).fresh, 0); assert.equal(usages.at(-1).cost, 0); assert.equal(usages.at(-1).detail.reasoning, 0);
    const next = { total: { inputTokens: 1300, cachedInputTokens: 700, outputTokens: 140, reasoningOutputTokens: 100 }, last: { inputTokens: 300, cachedInputTokens: 200, outputTokens: 40 } };
    rpc.onUsage(next); const cost = usages.at(-1).cost; rpc.onUsage(next);
    assert.equal(usages.at(-1).cost, cost); assert.equal(usages.at(-1).fresh, 140); assert.equal(usages.at(-1).detail.reasoning, 30);
  } finally { fs.rmSync(file); fs.rmdirSync(dir); }
});

test('real WebSocket RPC correlates responses, reports rejection, and never retries uncertain delivery', async () => {
  const server = new WebSocketServer({ host: '127.0.0.1', port: 0 });
  await new Promise(r => server.once('listening', r)); let received = 0;
  server.on('connection', (socket, req) => {
    assert.equal(req.headers.authorization, 'Bearer private-token');
    socket.on('message', data => {
      const msg = JSON.parse(String(data));
      if (msg.id === undefined) return;
      received++;
      if (msg.method === 'lost') return;
      socket.send(JSON.stringify({ id: msg.id, ...(msg.method === 'reject' ? { error: { code: -32600, message: 'rejected' } } : { result: {} }) }));
    });
  });
  const client = new RpcClient({ requestMs: 80 });
  try {
    await client.connect(`ws://127.0.0.1:${server.address().port}`, 'private-token');
    await assert.rejects(client.request('reject', {}), e => e.rpcCode === -32600 && e.notSent);
    await assert.rejects(client.request('lost', {}), e => e.deliveryUnknown && e.infrastructure);
    assert.equal(received, 3, 'initialize + one rejected + one uncertain, no automatic resend');
  } finally { client.close(); for (const socket of server.clients) socket.terminate(); await new Promise(r => server.close(r)); }
});

test('a real AgentSession waits through compaction past acceptMs and pauses execution timeout for native questions', async () => {
  const client = new Client(); const rpc = new CodexRpc(launch(), { client }); rpc.threadId = 'thread';
  rpc.start = async () => ({ endpoint: 'unused', token: 'test', threadId: 'thread' });
  rpc.stop = () => { rpc.stopping = true; client.close(); };
  client.handler = async () => ({ turn: { id: 'turn', status: 'inProgress' } });
  const s = new AgentSession({ role: 'worker', engine: 'codex', launch: launch(), rpcFactory: () => rpc, settleMs: 0, clearLooks: 1, acceptMs: 25 });
  s.startPty = () => s.markReady();
  try {
    s.start();
    const submitted = s.submit('task', { marker: 'marker', timeoutMs: 220 });
    await wait(50);
    rpc.onEvent('item/started', { threadId: 'thread', turnId: 'turn', item: { type: 'contextCompaction' } });
    assert.equal(s.pending.accepted, true); assert.equal(s.activity.phase, 'compacting');
    rpc.onRequest({ id: 5, method: 'item/tool/requestUserInput', params: { questions: [{ id: 'q', question: 'Choose', options: [{ label: 'A' }] }] } });
    await wait(260);
    assert.ok(s.pending, 'a person taking time to answer is not an execution timeout');
    await s.answerDialog(1);
    rpc.onEvent('turn/completed', { threadId: 'thread', turn: { id: 'turn', status: 'completed', items: [{ type: 'agentMessage', text: 'done' }] } });
    assert.equal((await submitted).text, 'done');
  } finally { s.kill(); }
});

test('resumed legacy Codex acknowledges task_started before the prompt marker is written', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'orch-lifecycle-'));
  const file = path.join(dir, 'rollout-old.jsonl'); fs.writeFileSync(file, line('event_msg', { type: 'task_complete', turn_id: 'old' }));
  const watcher = new CodexWatcher({ sessionsRoot: dir, knownFile: file }); const prompts = [], turns = [];
  watcher.on('prompt', p => prompts.push(p)); watcher.on('turn', p => turns.push(p));
  try {
    watcher.expect('new-marker'); watcher.submitted();
    fs.appendFileSync(file, line('event_msg', { type: 'task_started', turn_id: 'new' })); watcher.tick();
    assert.equal(prompts.length, 1); assert.equal(prompts[0].marker, 'new-marker');
    fs.appendFileSync(file, line('event_msg', { type: 'task_complete', turn_id: 'old', last_agent_message: 'late' })); watcher.tick(); assert.equal(turns.length, 0);
    fs.appendFileSync(file, line('event_msg', { type: 'task_complete', turn_id: 'new', last_agent_message: 'ok' })); watcher.tick(); assert.equal(turns[0].text, 'ok');
  } finally { watcher.stop(); fs.rmSync(file); fs.rmdirSync(dir); }
});

test('Claude lifecycle rejects stale/foreign stops, exposes compaction and preserves native error details', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'orch-hooks-')); const events = path.join(dir, 'events'); const audit = path.join(dir, 'audit');
  fs.writeFileSync(events, ''); const watcher = new ClaudeWatcher({ events, audit, sessionId: 'session' }); const turns = [], failures = [], phases = [];
  watcher.on('turn', x => turns.push(x)); watcher.on('failure', x => failures.push(x)); watcher.on('activity', x => phases.push(x.phase));
  const event = e => fs.appendFileSync(events, JSON.stringify({ session_id: 'session', ...e }) + '\n');
  try {
    watcher.expect('marker'); event({ hook_event_name: 'Stop', last_assistant_message: 'stale' }); watcher.tick(); assert.equal(turns.length, 0);
    event({ hook_event_name: 'UserPromptSubmit', prompt: 'marker', turn_id: 'ours' });
    event({ hook_event_name: 'PreCompact', turn_id: 'ours' }); event({ hook_event_name: 'PostCompact', turn_id: 'ours' });
    event({ hook_event_name: 'Stop', session_id: 'foreign', last_assistant_message: 'wrong' }); watcher.tick();
    assert.deepEqual(phases, ['running', 'compacting', 'running']); assert.equal(turns.length, 0);
    event({ hook_event_name: 'StopFailure', turn_id: 'ours', error: 'authentication_failed', error_details: 'expired token' }); watcher.tick();
    assert.equal(failures[0].message, 'expired token');
  } finally { watcher.stop(); fs.rmSync(events); fs.rmdirSync(dir); }
});

// Run 20261122-064312-353000, Worker round 2: the Worker ran two commands in the background. Claude delivered each result as a
// <task-notification> prompt inside the same turn (UserPromptSubmit without the App's marker, no turn_id), then ended with its
// report (Stop). The notification cleared ownership, the Stop was ignored, and the App waited 20 min for the idle limit.
test('Claude background task notifications inside the App turn keep the turn the App\'s own', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'orch-hooks-')); const events = path.join(dir, 'events'); const audit = path.join(dir, 'audit');
  fs.writeFileSync(events, ''); const watcher = new ClaudeWatcher({ events, audit, sessionId: 'session' }); const turns = [];
  watcher.on('turn', t => turns.push(t.text));
  const event = e => fs.appendFileSync(events, JSON.stringify({ session_id: 'session', ...e }) + '\n');
  const notice = id => `<task-notification>\n<task-id>${id}</task-id>\n<tool-use-id>toolu_${id}</tool-use-id>\n<output-file>x</output-file>\n<status>completed</status>\n</task-notification>`;
  try {
    watcher.expect('[orchestra:r:worker:2]');
    event({ hook_event_name: 'UserPromptSubmit', prompt: '[orchestra:r:worker:2] Your instructions are in .orchestra/r-worker-2.md' });
    event({ hook_event_name: 'UserPromptSubmit', prompt: notice('bkbmfhdes') });
    event({ hook_event_name: 'UserPromptSubmit', prompt: notice('bavqecgch') });
    event({ hook_event_name: 'Stop', last_assistant_message: '5 个漏提都修好了' }); watcher.tick();
    assert.deepEqual(turns, ['5 个漏提都修好了']);

    // with turn ids, the Stop may belong to the notification's turn: still the App's work
    watcher.expect('[m:3]');
    event({ hook_event_name: 'UserPromptSubmit', prompt: '[m:3] go', turn_id: 't3' });
    event({ hook_event_name: 'UserPromptSubmit', prompt: notice('b1'), turn_id: 't3b' });
    event({ hook_event_name: 'Stop', turn_id: 't3b', last_assistant_message: 'done 3' }); watcher.tick();
    assert.deepEqual(turns.slice(1), ['done 3']);

    // a notification before the App's message was seen does not make a turn the App's
    watcher.expect('[m:4]');
    event({ hook_event_name: 'UserPromptSubmit', prompt: notice('b2') });
    event({ hook_event_name: 'Stop', last_assistant_message: 'not ours' }); watcher.tick();
    assert.equal(turns.length, 2);
    // and any other prompt typed during the App's turn still ends ownership, as before
    event({ hook_event_name: 'UserPromptSubmit', prompt: '[m:4] go' });
    event({ hook_event_name: 'UserPromptSubmit', prompt: 'something a person typed' });
    event({ hook_event_name: 'Stop', last_assistant_message: 'person' }); watcher.tick();
    assert.equal(turns.length, 2);
  } finally { watcher.stop(); fs.rmSync(events); fs.rmdirSync(dir); }
});

// Run 20261028-230615-127000: at Claude's "Resume this conversation?" question a new conversation was chosen in the Worker's
// terminal; the Worker's message ran there, was never recognised, and the turn was interrupted after 45 s.
test('a new conversation chosen in the terminal while nothing is pending is followed; one started during a turn is not', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'orch-hooks-')); const events = path.join(dir, 'events'); const audit = path.join(dir, 'audit');
  fs.writeFileSync(events, ''); const watcher = new ClaudeWatcher({ events, audit, sessionId: 'old' });
  const switches = [], prompts = [], turns = [];
  watcher.on('session_switch', w => switches.push(w)); watcher.on('prompt', p => prompts.push(p.prompt)); watcher.on('turn', t => turns.push(t.text));
  const event = e => fs.appendFileSync(events, JSON.stringify(e) + '\n');
  try {
    event({ hook_event_name: 'SessionStart', source: 'resume', session_id: 'old' });
    event({ hook_event_name: 'SessionEnd', session_id: 'old' });
    event({ hook_event_name: 'SessionStart', source: 'clear', session_id: 'new' }); watcher.tick();
    assert.deepEqual(switches, [{ from: 'old', to: 'new', source: 'clear' }]); assert.equal(watcher.sessionId, 'new');
    watcher.expect('[m:1]');
    event({ hook_event_name: 'UserPromptSubmit', prompt: '[m:1] go', session_id: 'new', turn_id: 't1' });
    event({ hook_event_name: 'Stop', session_id: 'new', turn_id: 't1', last_assistant_message: 'done in the new one' }); watcher.tick();
    assert.deepEqual(prompts, ['[m:1] go']); assert.deepEqual(turns, ['done in the new one']);
    // a conversation that starts while a message of the App is pending is not taken over
    watcher.expect('[m:2]');
    event({ hook_event_name: 'SessionStart', source: 'startup', session_id: 'other' });
    event({ hook_event_name: 'UserPromptSubmit', prompt: '[m:2] go', session_id: 'other' }); watcher.tick();
    assert.equal(watcher.sessionId, 'new'); assert.equal(switches.length, 1); assert.deepEqual(prompts, ['[m:1] go']);
    // events of another session that are not a session start never switch, even when idle
    watcher.expected = null;
    event({ hook_event_name: 'UserPromptSubmit', prompt: 'x', session_id: 'third' }); event({ hook_event_name: 'Stop', session_id: 'third', last_assistant_message: 'no' }); watcher.tick();
    assert.equal(watcher.sessionId, 'new'); assert.deepEqual(turns, ['done in the new one']);
  } finally { watcher.stop(); fs.rmSync(events); fs.rmdirSync(dir); }
});

test('Claude startup hook alone does not allow typing before the resumed composer is ready', () => {
  const s = new AgentSession({ role: 'lead', engine: 'claude', launch: { sideChannel: { kind: 'claude' } } });
  s.startupHookSeen = true;
  let screen = 'Claude Code\nResuming conversation…'; s.screenText = () => screen;
  try {
    s.lastScreen = screen; s.stableSince = Date.now() - 3000; s.tickScreen(); assert.equal(s.state, 'starting');
    screen = 'Claude Code\n❯ Try a task\n? for shortcuts'; s.lastScreen = screen; s.stableSince = Date.now() - 3000;
    s.tickScreen(); assert.equal(s.state, 'ready');
  } finally { s.release(); }
});

test('startup timeout pauses while a real terminal confirmation waits for the person', async () => {
  const s = new AgentSession({ role: 'lead', engine: 'claude', launch: { sideChannel: { kind: 'claude' } } });
  try {
    s.hookAttention = true; s.updateAttention();
    const ready = s.waitReady(40);
    await wait(100); // longer than the startup deadline, but no permission is answered on its behalf
    s.hookAttention = false; s.updateAttention(); s.markReady();
    await ready;
    assert.equal(s.listenerCount('attention'), 0);
  } finally { s.release(); }
});

test('native authentication failures stop without replanning or retrying a task', { timeout: 30000 }, async () => {
  const h = await setup({ script: { lead: [{ ...delegate('task'), failure: 'authentication_failed' }], worker: [] } });
  try {
    const result = await h.conductor.run();
    assert.equal(result.status, 'account_error'); assert.equal(h.of('leader_started').length, 1); assert.equal(h.of('executor_started').length, 0);
  } finally { h.cleanup(); }
});

test('a transport failure ends the run immediately without asking the lead to replan or losing partial changes', { timeout: 40000 }, async () => {
  const h = await setup({ script: { lead: [delegate('task'), done()], worker: [] } });
  h.sessions.worker.submit = async () => { fs.writeFileSync(path.join(h.ws, 'partial.txt'), 'partial'); throw transportError('connection lost'); };
  try {
    const outcome = await h.conductor.run();
    assert.equal(outcome.status, 'transport_error'); assert.equal(h.of('leader_started').length, 1); assert.equal(h.of('executor_started').length, 1);
    assert.equal(h.conductor.st.fails, 0); assert.ok(h.of('commit').some(e => e.changed));
  } finally { h.cleanup(); }
});

test('native account readiness precedes remote TUI attachment, does not refresh login, and never exports account data', async () => {
  const client = new Client(), rpc = new CodexRpc(launch(), { client }), calls = [], events = [];
  client.handler = async (method, params) => { calls.push({ method, params }); return { account: { email: 'PRIVATE_ACCOUNT_FIXTURE', planType: 'private-plan' }, requiresOpenaiAuth: true }; };
  rpc.on('observed', e => events.push(e)); rpc.on('activity', e => events.push(e));
  assert.equal(await rpc.checkAccountReady(), undefined);
  assert.deepEqual(calls, [{ method: 'account/read', params: { refreshToken: false } }]);
  assert.doesNotMatch(JSON.stringify(events), /PRIVATE_ACCOUNT_FIXTURE|private-plan/);
  client.handler = async () => { throw new Error('workspace routing discovery timed out'); };
  await assert.rejects(rpc.checkAccountReady(), e => e.notSent === true && e.deliveryUnknown === false && e.message.includes('account/read bootstrap failed') && /routing discovery timed out/.test(e.message));
});

test('AT17: more than 512 pre-ack public events are replayed fully; private reasoning is excluded', async () => {
  const client = new Client(), rpc = new CodexRpc(launch(), { client }); rpc.threadId = 'thread';
  const events = []; rpc.on('public_event', e => events.push(e));
  client.handler = async () => {
    for (let i = 0; i < 800; i++) rpc.onEvent('item/commandExecution/outputDelta', { threadId: 'thread', turnId: 'ours', itemId: 'cmd', delta: 'PUBLIC_' + i });
    rpc.onEvent('item/started', { threadId: 'thread', turnId: 'ours', item: { id: 'private', type: 'reasoning', text: 'PRIVATE_REASONING_FIXTURE' } });
    return { turn: { id: 'ours', status: 'inProgress' } };
  };
  rpc.expect('m'); await rpc.submit('task');
  assert.equal(events.length, 800); assert.equal(events[0].text, 'PUBLIC_0'); assert.equal(events.at(-1).text, 'PUBLIC_799');
  assert.doesNotMatch(JSON.stringify(events), /PRIVATE_REASONING_FIXTURE/);
});
