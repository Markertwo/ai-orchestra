'use strict';
require('../scripts/test-sandbox').root();
const test = require('node:test');
const assert = require('node:assert/strict');
// ---- Codex (app-server): a timed-out turn is interrupted, and only a backend that does not confirm it is stopped -------------
const fs = require('node:fs');
const path = require('node:path');
const { EventEmitter } = require('node:events');
const { CodexRpc } = require('../src/codex-rpc');
const { AgentSession } = require('../src/pty-session');
const wait = (ms) => new Promise((r) => setTimeout(r, ms));
class Client extends EventEmitter { request(method, params) { return this.handler(method, params); } close() {} }
function rpcSession({ confirm }) {
  const client = new Client();
  const fixtureRoot = require('../scripts/test-sandbox').fixturePath('fixtures');
  fs.mkdirSync(fixtureRoot, { recursive: true });
  const fixture = fs.mkdtempSync(path.join(fixtureRoot, 'turn-limits-rpc-'));
  const rpc = new CodexRpc({ cwd: fixture, env: {}, expect: {}, sideChannel: { kind: 'codex', fast: false }, rpc: { model: 'm', policy: { type: 'workspaceWrite' } } }, { client });
  rpc.threadId = 'thread';
  rpc.start = async () => ({ endpoint: 'unused', token: 't', threadId: 'thread' });
  rpc.stop = () => { rpc.stopping = true; };
  const calls = [];
  client.handler = async (method, params) => {
    calls.push(method);
    if (method === 'turn/interrupt' && confirm) setTimeout(() => rpc.onEvent('turn/completed', { threadId: 'thread', turn: { id: 'turn', status: 'interrupted' } }), 20);
    return method === 'turn/start' ? { turn: { id: 'turn', status: 'inProgress' } } : {};
  };
  const s = new AgentSession({ role: 'worker', engine: 'codex', launch: { cwd: fixture, env: {}, expect: {}, sideChannel: { kind: 'codex', fast: false }, rpc: {} }, rpcFactory: () => rpc, settleMs: 0, clearLooks: 1, acceptMs: 25, abortFallbackMs: 150 });
  s.startPty = () => s.markReady();
  s.start();
  return { s, rpc, calls, fixture };
}

test('Codex ordinary MCP completion is a measured Worker step with its native status and full public source', async () => {
  const { s, rpc, fixture } = rpcSession({ confirm: true });
  const progress = [], published = []; rpc.on('progress', e => progress.push(e)); rpc.on('public_event', e => published.push(e));
  try {
    const pending = s.submit('read note', { marker: 'ordinary-mcp', timeoutMs: 3000 }); await wait(30);
    const item = { id: 'mcp-1', type: 'mcpToolCall', server: 'docs', tool: 'read_note', status: 'completed', arguments: { note: 'public' }, result: { content: [{ type: 'text', text: 'NATIVE_NOTE' }] } };
    rpc.onEvent('item/started', { threadId: 'thread', turnId: 'turn', item: { ...item, status: 'inProgress' } });
    rpc.onEvent('item/completed', { threadId: 'thread', turnId: 'turn', item });
    rpc.onEvent('turn/completed', { threadId: 'thread', turn: { id: 'turn', status: 'completed', items: [{ type: 'agentMessage', text: 'note read' }] } });
    await pending;
    assert.deepEqual(progress.filter(e => e.step?.kind === 'tool').map(e => e.step), [{ kind: 'tool', tool: 'mcp__docs__read_note', status: 'completed' }]);
    assert.equal(published.filter(e => e.kind === 'tool_call').length, 2); assert.deepEqual(published.find(e => e.phase === 'completed').item, item);
    assert.equal(progress.some(e => JSON.stringify(e.step || {}).includes('NATIVE_NOTE')), false, 'the bounded step does not copy the full result');
    rpc.turn = { id: 'turn-two', text: '' };
    rpc.onEvent('item/completed', { threadId: 'thread', turnId: 'turn-two', item: { ...item, id: 'mcp-failed', status: 'failed' } });
    assert.equal(progress.at(-1).step.status, 'failed', 'an observed failure never becomes a successful call');
  } finally { s.kill(); fs.rmSync(fixture, { recursive: true, force: true }); }
});

test('codex: a turn past its limit is interrupted; once the backend confirms, it is a timeout and the session stays usable', async () => {
  const { s, rpc, calls, fixture } = rpcSession({ confirm: true });
  try {
    const err = await s.submit('task', { marker: 'm', timeoutMs: 120 }).catch((e) => e);
    assert.equal(err.code, 'timeout');
    assert.equal(err.confirmed, true);
    assert.ok(!err.infrastructure, 'not a transport failure: the run goes on and the worker can be asked what it did');
    assert.ok(calls.includes('turn/interrupt'));
    assert.ok(!rpc.stopping, 'the backend was not stopped');
    assert.equal(s.transportFailure, undefined);
    await wait(200);
    assert.ok(!rpc.stopping, 'and the fallback did not stop it later either');
  } finally { s.kill(); fs.rmSync(fixture, { recursive: true, force: true }); }
});

test('codex: a backend that does not confirm the interruption is stopped, as before', async () => {
  const { s, rpc, fixture } = rpcSession({ confirm: false });
  try {
    const err = await s.submit('task', { marker: 'm', timeoutMs: 120 }).catch((e) => e);
    assert.equal(err.code, 'timeout');
    assert.ok(!err.confirmed);
    assert.equal(err.infrastructure, true, 'its state is unknown: the run ends as a transport failure, nothing is resent');
    assert.ok(rpc.stopping, 'the backend was stopped');
  } finally { s.kill(); fs.rmSync(fixture, { recursive: true, force: true }); }
});

test('AT11/61: current-turn output refreshes idle time and hard protection warns visibly before interrupting', async () => {
  const { s, rpc, calls, fixture } = rpcSession({ confirm: true });
  const receipts = [], warnings = [];
  s.on('receipt', r => receipts.push(r)); s.on('limit_warning', w => warnings.push(w));
  let pulse, complete;
  try {
    const task = s.submit('task', { marker: 'activity-marker', timeoutMs: 350, hardTimeoutMs: 1800 });
    pulse = setInterval(() => rpc.onEvent('item/commandExecution/outputDelta', { threadId: 'thread', turnId: 'turn', delta: 'running' }), 100);
    complete = setTimeout(() => rpc.onEvent('turn/completed', { threadId: 'thread', turn: { id: 'turn', status: 'completed', items: [{ type: 'agentMessage', text: 'finished' }] } }), 1600);
    assert.equal((await task).text, 'finished');
    assert.equal(receipts.length, 1); assert.equal(receipts[0].nativeTurnId, 'turn'); assert.equal(receipts[0].nativeSessionId, 'thread');
    assert.equal(warnings.length, 1); assert.equal(warnings[0].hardMs, 1800); assert.ok(warnings[0].remainingMs > 0);
    assert.ok(!calls.includes('turn/interrupt'), 'real activity survives well past the idle deadline');
  } finally { clearInterval(pulse); clearTimeout(complete); s.kill(); fs.rmSync(fixture, { recursive: true, force: true }); }
});

test('only same-turn output can refresh activity; old turn output cannot hide an idle task', async () => {
  const { s, rpc, fixture } = rpcSession({ confirm: true });
  let pulse;
  try {
    pulse = setInterval(() => rpc.onEvent('item/commandExecution/outputDelta', { threadId: 'thread', turnId: 'older-turn', delta: 'stale' }), 20);
    await assert.rejects(s.submit('task', { marker: 'idle', timeoutMs: 150 }), e => e.code === 'timeout' && e.limit === 'idle');
  } finally { clearInterval(pulse); s.kill(); fs.rmSync(fixture, { recursive: true, force: true }); }
});

test('adapter marks a pre-submit readiness failure notSent and never labels possible RPC delivery safe to replay', async () => {
  const { s, rpc, calls, fixture } = rpcSession({ confirm: true });
  try {
    const ready = s.waitReady.bind(s);
    s.waitReady = async () => { throw new Error('readiness failed before submission'); };
    await assert.rejects(s.submit('task', { marker: 'no-send', timeoutMs: 500 }), e => e.notSent === true && !e.deliveryUnknown);
    assert.equal(calls.length, 0);
    s.waitReady = ready;
    rpc.client.handler = async () => { throw Object.assign(new Error('RPC acknowledgement lost'), { infrastructure: true, deliveryUnknown: true }); };
    await assert.rejects(s.submit('task', { marker: 'uncertain', timeoutMs: 500 }), e => e.deliveryUnknown === true && !e.notSent);
  } finally { s.kill(); fs.rmSync(fixture, { recursive: true, force: true }); }
});

// 2026-11-16: a Codex worker "exited" with -1 and an empty screen 20-25 s after it was opened, and nothing anywhere said why. That
// is this path: the Codex backend did not come up, so the visible terminal was never opened. Its error is now kept.
test('a Codex backend that never comes up leaves its error as the terminal\'s exit evidence', async () => {
  const fixtureRoot = require('../scripts/test-sandbox').fixturePath('fixtures');
  fs.mkdirSync(fixtureRoot, { recursive: true });
  const fixture = fs.mkdtempSync(path.join(fixtureRoot, 'backend-start-'));
  const launch = { cwd: fixture, env: {}, expect: {}, sideChannel: { kind: 'codex', fast: false }, rpc: {}, guardConfig: path.join(fixture, 'guard.json') };
  const rpc = new EventEmitter();
  rpc.start = () => Promise.reject(Object.assign(new Error('Codex backend did not become ready: database is locked'), { infrastructure: true }));
  rpc.stop = () => {};
  const s = new AgentSession({ role: 'worker', engine: 'codex', launch, rpcFactory: () => rpc, settleMs: 0, clearLooks: 1, acceptMs: 25 });
  const seen = [];
  s.on('unexpected_exit', (x) => seen.push(x));
  const ready = s.waitReady(5000).then(() => null, (e) => e);
  s.start();
  const err = await ready;
  assert.match(err.message, /database is locked/);
  assert.equal(seen.length, 1);
  assert.equal(seen[0].cause, 'codex_backend');
  assert.match(seen[0].backend, /did not become ready: database is locked/);
  assert.equal(JSON.parse(fs.readFileSync(path.join(fixture, 'exit.json'), 'utf8')).cause, 'codex_backend');
  s.kill();
});

test('a Codex backend start the app cancelled itself is not reported as an unexpected end', async () => {
  const fixtureRoot = require('../scripts/test-sandbox').fixturePath('fixtures');
  const fixture = fs.mkdtempSync(path.join(fixtureRoot, 'backend-cancel-'));
  const launch = { cwd: fixture, env: {}, expect: {}, sideChannel: { kind: 'codex', fast: false }, rpc: {}, guardConfig: path.join(fixture, 'guard.json') };
  const rpc = new EventEmitter();
  let fail;
  rpc.start = () => new Promise((resolve, reject) => { fail = reject; });
  rpc.stop = () => {};
  const s = new AgentSession({ role: 'worker', engine: 'codex', launch, rpcFactory: () => rpc, settleMs: 0, clearLooks: 1, acceptMs: 25 });
  const seen = [];
  s.on('unexpected_exit', (x) => seen.push(x));
  s.start();
  s.kill();
  fail(new Error('Codex connection closed'));
  await wait(50);
  assert.deepEqual(seen, []);
  assert.equal(fs.existsSync(path.join(fixture, 'exit.json')), false);
});
