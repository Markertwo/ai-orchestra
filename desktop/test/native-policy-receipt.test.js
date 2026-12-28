'use strict';
require('../scripts/test-sandbox').root();
const test = require('node:test'), assert = require('node:assert/strict'), path = require('node:path'), { EventEmitter } = require('node:events');
const { CodexRpc } = require('../src/codex-rpc');
class Client extends EventEmitter { request(method, params) { return this.handler(method, params); } close() {} }
const launch = () => ({
  cwd: require('../scripts/test-sandbox').root(),
  rpc: { model: 'fixed-model-fixture', effort: 'low', policy: {
    type: 'workspaceWrite', networkAccess: false, writableRoots: [require('../scripts/test-sandbox').root()],
  } },
});
test('Codex native policy receipt acknowledges the exact turn request without relabeling bootstrap settings as observed effective policy', async () => {
  const client = new Client(), rpc = new CodexRpc(launch(), { client }), requests = [], events = [], policies = [], observed = []; rpc.threadId = 'thread';
  rpc.on('public_event', e => events.push(e)); rpc.on('turn_policy', e => policies.push(e)); rpc.on('observed', e => observed.push(e));
  rpc.recordSettings({ model: 'fixed-model-fixture', reasoningEffort: 'low', approvalPolicy: 'never', sandbox: { type: 'workspaceWrite', networkAccess: false } });
  client.handler = async (method, params) => { requests.push({ method, params }); return { turn: { id: 'turn-' + requests.length, status: 'inProgress' } }; };
  rpc.expect('readonly-marker'); await rpc.submit('PRIVATE_PROMPT_SENTINEL', { readOnly: true });
  assert.deepEqual(requests[0].params.sandboxPolicy, { type: 'readOnly' }); assert.equal(requests[0].params.model, 'fixed-model-fixture');
  assert.equal(rpc.lastPolicyReceipt.turnId, 'turn-1'); assert.equal(rpc.lastPolicyReceipt.threadId, 'thread'); assert.equal(rpc.lastPolicyReceipt.marker, 'readonly-marker');
  assert.equal(rpc.lastPolicyReceipt.acknowledged, true); assert.equal(rpc.lastPolicyReceipt.effectivePolicyObserved, false); assert.deepEqual(rpc.lastPolicyReceipt.requestedSandboxPolicy, { type: 'readOnly' });
  assert.equal(observed.length, 1); assert.equal(observed[0].sandbox, 'workspace-write', 'do not fabricate a native observation from request parameters');
  assert.equal(policies.length, 1); assert.equal(events.filter(e => e.kind === 'turn_policy_receipt').length, 0, 'App metadata must not alter the native event stream'); assert.equal(JSON.stringify(rpc.lastPolicyReceipt).includes('PRIVATE_PROMPT_SENTINEL'), false);
  rpc.onEvent('turn/completed', { threadId: 'thread', turn: { id: 'turn-1', status: 'completed', items: [] } });
  rpc.expect('write-marker'); await rpc.submit('next task'); assert.deepEqual(requests[1].params.sandboxPolicy, launch().rpc.policy, 'read-only override must not leak into a later ordinary W1 write turn'); assert.equal(rpc.lastPolicyReceipt.turnId, 'turn-2');
});
test('Codex late turn acknowledgement never replaces the current policy receipt', async () => {
  const client = new Client(), rpc = new CodexRpc(launch(), { client }), events = [], policies = []; rpc.threadId = 'thread'; rpc.on('public_event', e => events.push(e)); rpc.on('turn_policy', e => policies.push(e));
  let reply; client.handler = () => new Promise(resolve => { reply = resolve; });
  rpc.expect('old'); const pending = rpc.submit('old task', { readOnly: true }); rpc.expect('current'); reply({ turn: { id: 'old-turn', status: 'inProgress' } }); await pending;
  assert.equal(rpc.lastPolicyReceipt, undefined); assert.equal(events.some(e => e.kind === 'turn_policy_receipt'), false); assert.equal(policies.length, 0); assert.equal(rpc.turn.marker, 'current'); assert.equal(rpc.activeId, null);
});
test('Codex boundary facts retain the bootstrap scope and acknowledged read-only policy as different evidence', () => {
  const { Conductor } = require('../src/conductor'), events = [];
  const receipt = { requestedSandboxPolicy: { type: 'readOnly' }, acknowledged: true, effectivePolicyObserved: false, turnId: 'turn-1' };
  const session = { engine: 'codex', observed: { model: 'fixed-model-fixture', effort: 'low', approval: 'never', sandbox: 'workspace-write' }, rpc: { lastPolicyReceipt: receipt } };
  const owner = { sessions: { worker: session }, roles: { worker: { model: 'fixed-model-fixture', effort: 'low', expect: { sandbox: 'workspace-write', approval: 'never' } } }, lastCheck: {}, checked: new Set(), emitEvent: (type, value) => events.push({ type, ...value }) };
  assert.equal(Conductor.prototype.verifyObserved.call(owner, 'worker', session, 'worker-1', { readOnly: true }), 'ok');
  assert.equal(events[0].observation_scope, 'thread_bootstrap'); assert.equal(events[0].checks.find(c => c.name === 'sandbox').observed, 'workspace-write');
  assert.equal(events[0].native_policy_receipt.effectivePolicyObserved, false); assert.equal(session.observed.sandbox, 'workspace-write'); assert.equal(events[0].native_policy_receipt.requestedSandboxPolicy.type, 'readOnly');
});
