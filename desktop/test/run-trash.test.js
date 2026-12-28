'use strict';
require('../scripts/test-sandbox').root();
// Deleting a conversation: its runs move to runs/.trash/ and leave the list; nothing is erased, other conversations stay.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { listThreads, runsForThread } = require('../src/history');
const { trashRuns, trashDir } = require('../src/run-trash');

const ev = (type, extra = {}) => JSON.stringify({ v: 1, type, ...extra }) + '\n';
function makeRun(root, id, thread, goal) {
  fs.mkdirSync(path.join(root, id), { recursive: true });
  fs.writeFileSync(path.join(root, id, 'log.jsonl'), ev('run_started', { goal, thread_id: thread, workspace: root }) + ev('run_finished', { status: 'done' }));
  fs.writeFileSync(path.join(root, id, 'report.md'), `# ${goal}`);
}

test('a deleted conversation moves all its runs to .trash and leaves the list; the others stay', () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'orch-trash-'));
  try {
    makeRun(root, '20260101-000001', '20260101-000001', 'first request');
    makeRun(root, '20260101-000002', '20260101-000001', 'follow-up in the same conversation');
    makeRun(root, '20260101-000003', '20260101-000003', 'another conversation');
    assert.equal(listThreads(root).length, 2);
    const ids = runsForThread(root, '20260101-000001').map((r) => r.id).sort();
    assert.deepEqual(ids, ['20260101-000001', '20260101-000002']);
    const r = trashRuns(root, ids);
    assert.deepEqual(r, { moved: ids, failed: [] });
    assert.deepEqual(listThreads(root).map((t) => t.id), ['20260101-000003'], 'only the other conversation is listed');
    for (const id of ids) {
      assert.equal(fs.existsSync(path.join(root, id)), false);
      assert.equal(fs.readFileSync(path.join(trashDir(root), id, 'report.md'), 'utf8').startsWith('# '), true, 'kept, not erased');
    }
  } finally { fs.rmSync(root, { recursive: true, force: true }); }
});

test('trash never overwrites an earlier deletion and refuses anything that is not a run id', () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'orch-trash-'));
  try {
    makeRun(root, '20260101-000001', '20260101-000001', 'one');
    trashRuns(root, ['20260101-000001']);
    makeRun(root, '20260101-000001', '20260101-000001', 'same id again');
    assert.deepEqual(trashRuns(root, ['20260101-000001']).moved, ['20260101-000001']);
    assert.deepEqual(fs.readdirSync(trashDir(root)).sort(), ['20260101-000001', '20260101-000001~2']);
    const bad = trashRuns(root, ['..', '../x', '.trash', 'a/b']);
    assert.deepEqual(bad.moved, []);
    assert.equal(bad.failed.length, 4);
    assert.equal(fs.existsSync(trashDir(root)), true, 'the trash itself is untouched');
    assert.deepEqual(trashRuns(root, ['20260101-000009']), { moved: [], failed: [] }, 'a run already gone is not an error');
  } finally { fs.rmSync(root, { recursive: true, force: true }); }
});
