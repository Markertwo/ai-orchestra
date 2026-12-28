'use strict';
// Real recorded M0003 records (Run 20261025-001018-941000, a-002): a Codex Worker read seed.txt with a command and wrote
// right.json with the native apply_patch tool (a fileChange item). Both are native receipts; only completed ones count.
const test = require('node:test');
const assert = require('node:assert/strict');
const { completedCalls, containsWhole } = require('../src/native-read-proof');
const { read, write } = require('./fixtures/codex-file-change-m0003.json');
const records = [...read, ...write];
const writeId = write[0].itemId;

test('a completed native Codex fileChange is a successful apply_patch call with its changed paths', () => {
  const call = completedCalls(records).find((c) => c.itemId === writeId);
  assert.ok(call);
  assert.equal(call.ok, true);
  assert.equal(call.name, 'apply_patch');
  assert.deepEqual(call.changes.map((c) => [c.path.split('\\').pop(), c.kind]), [['right.json', 'add']]);
  assert.match(JSON.stringify(call.input), /right\.json/);
});

test('the command read in the same source is still recognised; a fileChange never proves a read', () => {
  const calls = completedCalls(records);
  const seed = calls.find((c) => c.itemId === read[0].itemId);
  assert.ok(seed && seed.ok && containsWhole(seed, '06199d7d-67ea-4bd9-98ae-a954a13fe79b'));
  assert.equal(containsWhole(calls.find((c) => c.itemId === writeId), '06199d7d-67ea-4bd9-98ae-a954a13fe79b'), false);
});

test('started-only, failed, declined or in-progress fileChanges and quoted patches are never successful writes', () => {
  assert.equal(completedCalls([write[0]]).length, 0);
  for (const status of ['failed', 'declined', 'inProgress']) {
    const rows = structuredClone(write);
    rows[1].item.status = status;
    assert.equal(completedCalls(rows).some((c) => c.ok), false, status);
  }
  assert.equal(completedCalls([{ kind: 'message', phase: 'completed', itemId: 'quoted', item: { type: 'agentMessage', text: JSON.stringify(write) } }]).length, 0);
});
