'use strict';
require('../scripts/test-sandbox').root();
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const gitops = require('../src/gitops');
const { FolderHistory } = require('../src/folder-history');
const { captureBaseline, folderBaseline } = require('../src/workspace-baseline');

// 2026-11-06 (run 20261106-194732-396000): a plain folder of 5,283 files took 1.7 s per listing, all in the App's main thread; the
// run's start held it about 7 s, node-pty's 5 s connect timer for the Lead terminal ran out and the Lead "exited" before it started.
// A plain folder's whole-tree work now runs in the tree thread: same answers, and the main thread keeps running meanwhile.
function bigFolder(files) {
  const ws = fs.mkdtempSync(path.join(os.tmpdir(), 'orch-folder-thread-'));
  for (let d = 0; d < files / 100; d++) {
    fs.mkdirSync(path.join(ws, 'data', `d${d}`), { recursive: true });
    for (let f = 0; f < 100; f++) fs.writeFileSync(path.join(ws, 'data', `d${d}`, `f${f}.txt`), `${d}/${f} `.repeat(400));
  }
  return ws;
}
async function stallDuring(work) {
  let last = Date.now(), worst = 0;
  const tick = setInterval(() => { const now = Date.now(); worst = Math.max(worst, now - last); last = now; }, 5);
  const t = Date.now();
  const value = await work();
  const took = Date.now() - t;
  worst = Math.max(worst, Date.now() - last);
  clearInterval(tick);
  return { value, took, worst };
}

test('a plain folder\'s baseline, status and snapshot are worked out off the main thread with the same answers', { timeout: 120000 }, async () => {
  const ws = bigFolder(1500);
  try {
    const ensured = await gitops.ensureWorkspace(ws);
    assert.equal(ensured.kind, 'filesystem_snapshot');
    assert.equal(ensured.head, new FolderHistory(ws).head());

    fs.writeFileSync(path.join(ws, 'data', 'd0', 'f0.txt'), 'changed');
    fs.writeFileSync(path.join(ws, 'new.txt'), 'new');
    const inline = new FolderHistory(ws).snapshot();
    const status = await stallDuring(() => gitops.snapshot(ws));
    assert.deepEqual(status.value, inline);
    assert.deepEqual(await gitops.uncommitted(ws), [{ code: ' M', path: 'data/d0/f0.txt' }, { code: '??', path: 'new.txt' }]);
    assert.equal(await gitops.isClean(ws), false);

    const base = await stallDuring(() => captureBaseline(ws));
    const expected = folderBaseline(ws);
    assert.deepEqual({ ...base.value, capturedAt: null }, { ...expected, capturedAt: null });

    const round = await gitops.commitRound(ws, 1, 'test', ensured.head, { runId: 'r1' });
    assert.match(round.stat, /M\tdata\/d0\/f0\.txt/);
    assert.equal(await gitops.isClean(ws), true);

    // the main thread kept running: no stall near the length of the work itself (in place, the stall WAS the whole work)
    for (const { took, worst } of [status, base]) if (took > 300) assert.ok(worst < took / 2, `main thread stalled ${worst} ms of ${took} ms`);
  } finally { fs.rmSync(ws, { recursive: true, force: true }); }
});
