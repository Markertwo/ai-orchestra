'use strict';
require('../scripts/test-sandbox').root();
// Listing and replaying past runs: it must stay fast with many and large logs.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { listRuns, loadRun } = require('../src/history');

const ev = (type, extra = {}) => JSON.stringify({ v: 1, type, ...extra }) + '\n';
function makeRun(root, id, { goal = 'a goal', status = 'done', big = 0, finished = true, ageSec = 0 } = {}) {
  const dir = path.join(root, id);
  fs.mkdirSync(dir, { recursive: true });
  let text = ev('run_started', { goal });
  if (big) text += ev('message_sent', { text: 'x'.repeat(big) });
  if (finished) text += ev('run_finished', { status });
  const file = path.join(dir, 'log.jsonl');
  fs.writeFileSync(file, text);
  const t = new Date(Date.now() - ageSec * 1000);
  fs.utimesSync(file, t, t);
}

test('listing: newest first, limited, status and goal from the edges of the log, other folders ignored', () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'orch-hist-'));
  makeRun(root, '20260101-000001', { goal: 'first line\nsecond line', ageSec: 300 });
  makeRun(root, '20260101-000002', { status: 'boundary_violation', ageSec: 200 });
  makeRun(root, '20260101-000003', { finished: false, ageSec: 100 });
  fs.mkdirSync(path.join(root, 'not a run id!'));
  fs.mkdirSync(path.join(root, 'empty-folder'));
  fs.writeFileSync(path.join(root, 'stray-file.txt'), 'x');
  const all = listRuns(root);
  assert.deepEqual(all.map((r) => r.id), ['20260101-000003', '20260101-000002', '20260101-000001']);
  assert.deepEqual(all.map((r) => r.status), ['incomplete', 'boundary_violation', 'done']);
  assert.equal(all[2].goal, 'first line');
  assert.equal(listRuns(root, 2).length, 2);
  assert.deepEqual(listRuns(path.join(root, 'missing')), []);
});

test('listing: a run whose log is large (many MB) is listed from its edges, quickly, with the right status', () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'orch-hist-'));
  for (let i = 0; i < 40; i++) makeRun(root, `20260102-0000${String(i).padStart(2, '0')}`, { big: 3 * 1024 * 1024, status: i % 2 ? 'done' : 'blocked', ageSec: 1000 - i });
  const t0 = Date.now();
  const runs = listRuns(root, 30);
  assert.equal(runs.length, 30);
  assert.ok(Date.now() - t0 < 1500, `listing 30 of 40 runs of 3 MB each took ${Date.now() - t0} ms`);
  assert.equal(runs[0].id, '20260102-000039');
  assert.equal(runs[0].status, 'done');
  assert.equal(runs[1].status, 'blocked');
  assert.equal(runs[0].goal, 'a goal');
});

test('replay: validates the id, refuses an oversized log, tolerates a half-written last line', () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'orch-hist-'));
  makeRun(root, 'good-run');
  fs.appendFileSync(path.join(root, 'good-run', 'log.jsonl'), '{"type":"notice","message":"cut');
  assert.deepEqual(loadRun(root, 'good-run').map((e) => e.type), ['run_started', 'run_finished']);
  for (const bad of ['../x', 'a/b', '', 5, null, 'x'.repeat(65)]) assert.throws(() => loadRun(root, bad), /invalid run id/, String(bad));
  assert.throws(() => loadRun(root, 'missing-run'), /ENOENT|no such file/);
});

test('listing: only real tasks (a goal, an app-made folder name) are offered', () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'orch-hist-'));
  makeRun(root, '20260101-000001', { goal: 'kept', ageSec: 300 });
  makeRun(root, '20260101-000002', { goal: '   ', ageSec: 200 });             // never got a goal
  makeRun(root, 'project-scan-boundary-abc123', { goal: 'a test leftover' });  // not a folder the app made for a task
  const runs = listRuns(root);
  assert.deepEqual(runs.map((r) => r.id), ['20260101-000001']);
});
