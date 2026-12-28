'use strict';
require('../scripts/test-sandbox').root();
// The folders the person allows changes in (scope.js) and the guard's part of holding a Claude worker to them.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { normalizeScope, inScope } = require('../src/scope');
const { decide } = require('../src/hooks/guard');

test('scope: only plain folders inside the workspace are kept, each once, without the ones inside another', () => {
  assert.deepEqual(normalizeScope(['src\\ui\\', './docs', 'src', 'src/ui/x', ' docs/ ', 'C:\\x', '/etc', '../up', 'a/../b', '.git', '.orchestra/x', '.tmp', '', 3, null]), ['src', 'docs']);
  assert.deepEqual(normalizeScope('src'), [], 'not a list');
  assert.deepEqual(normalizeScope(['a//b']), ['a/b']);
  assert.equal(normalizeScope(Array.from({ length: 30 }, (_, i) => `d${i}`)).length, 20);
});

test('scope: a file is inside when it is the folder or below it, never a folder that merely starts the same', () => {
  assert.equal(inScope([], 'anything/at/all'), true, 'no scope: the whole workspace');
  assert.equal(inScope(['src'], 'src/a.js'), true);
  assert.equal(inScope(['src'], 'src'), true);
  assert.equal(inScope(['src'], 'src2/a.js'), false);
  assert.equal(inScope(['src'], 'README.md'), false);
  assert.equal(inScope(['desktop/src'], 'desktop\\src\\x.js'), true);
  if (process.platform === 'win32') assert.equal(inScope(['Src'], 'src/a.js'), true, 'Windows paths ignore case');
});

test('guard: with a scope file, the worker\'s file edits go only into the chosen folders and .tmp/; a broken file refuses', () => {
  const ws = fs.mkdtempSync(path.join(os.tmpdir(), 'orch-scope-'));
  try {
    const worker = { role: 'worker', workspace: ws, network: false };
    const v = (file) => decide(worker, 'Write', { file_path: path.join(ws, file) }, ws)[0];
    assert.equal(v('README.md'), 'allow', 'no scope file: the whole workspace');
    fs.mkdirSync(path.join(ws, '.orchestra'));
    fs.writeFileSync(path.join(ws, '.orchestra', 'scope.json'), JSON.stringify({ runId: 'r', folders: ['src', 'docs/api'] }));
    assert.equal(v('src/a.js'), 'allow');
    assert.equal(v('docs/api/x.md'), 'allow');
    assert.equal(v('.tmp/measure.py'), 'allow', 'throwaway files');
    assert.equal(v('README.md'), 'deny');
    assert.equal(v('docs/other.md'), 'deny');
    assert.equal(v('src2/a.js'), 'deny');
    assert.match(decide(worker, 'Edit', { file_path: path.join(ws, 'README.md') }, ws)[1], /only in src\/, docs\/api\/ \(and \.tmp\/\)/);
    fs.writeFileSync(path.join(ws, '.orchestra', 'scope.json'), '{broken');
    assert.throws(() => v('src/a.js'), 'the hook turns this into a refusal (fail closed)');
  } finally { fs.rmSync(ws, { recursive: true, force: true }); }
});
