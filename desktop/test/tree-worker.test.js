'use strict';
require('../scripts/test-sandbox').root();
// Whole-tree manifests and copies run in a background thread per run (tree-worker.js).
const test = require('node:test'), assert = require('node:assert/strict'), fs = require('node:fs'), path = require('node:path');
const tree = require('../src/tree-worker'), lanes = require('../src/analysis-lanes');

function folder(name, files) {
  const root = fs.mkdtempSync(path.join(require('../scripts/test-sandbox').root(), name));
  for (const [file, text] of Object.entries(files)) { fs.mkdirSync(path.dirname(path.join(root, file)), { recursive: true }); fs.writeFileSync(path.join(root, file), text); }
  return root;
}

test('a manifest and a copy made in the background thread equal those made in place', async () => {
  const ws = folder('tree-src-', { 'a.txt': 'a\n', 'dir/b.txt': 'b\n', 'node_modules/x.js': 'skipped' });
  const run = { ac: new AbortController() };
  assert.deepEqual(await tree.manifest(run, ws, []), lanes.manifest(ws, []));
  const destination = path.join(path.dirname(ws), path.basename(ws) + '-copy');
  const copy = await tree.createAnalysisCopy(run, ws, destination, undefined);
  assert.equal(copy.kind, 'analysis_copy'); assert.equal(fs.readFileSync(path.join(destination, 'dir/b.txt'), 'utf8'), 'b\n');
  await assert.rejects(tree.createAnalysisCopy(run, ws, destination, undefined), /分析副本目标必须为空/, 'an error in the thread reaches the caller');
});

test('a run\'s stop ends its waiting work at once; another run\'s work goes on', async () => {
  const files = {}; for (let i = 0; i < 400; i++) files[`f${i}.txt`] = 'x'.repeat(2000);
  const ws = folder('tree-big-', files);
  const one = { ac: new AbortController() }, two = { ac: new AbortController() };
  const stopped = tree.manifest(one, ws), going = tree.manifest(two, ws);
  one.ac.abort();
  await assert.rejects(stopped, error => error.cancelled === true);
  assert.equal(Object.keys((await going).files).length, 400);
  await assert.rejects(tree.manifest(one, ws), error => error.cancelled === true, 'a stopped run starts no new work');
});

test('a project over the limit is refused with a code the Lead feedback recognizes', async () => {
  const ws = folder('tree-limit-', { 'a.txt': 'a' });
  const real = fs.statSync, big = (...args) => { const s = real(...args); return Object.assign(Object.create(Object.getPrototypeOf(s)), s, { size: 300 * 1024 * 1024 }); };
  fs.statSync = big;
  try { assert.throws(() => lanes.manifest(ws), error => error.code === 'tree_too_large'); } finally { fs.statSync = real; }
});
