'use strict';
require('../scripts/test-sandbox').root();
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { execFileSync } = require('node:child_process');
const { assertExternal, createSandbox, enforceQuota, fixturePath, bytesIn } = require('../scripts/test-sandbox');

test('fixture directory in the source repository is refused before Git can discover a parent', async () => {
  const directory = path.resolve(__dirname, '../../.tmp/h-forbidden-fixture');
  fs.mkdirSync(directory, { recursive: true });
  try {
    assert.throws(() => assertExternal(directory), /inside the source repository are forbidden/);
    await assert.rejects(require('./helpers').setup({ fixtureRoot: directory, script: {} }), /source repository are forbidden/);
    assert.equal(fs.readdirSync(directory).length, 0);
  } finally {
    fs.rmdirSync(directory);
  }
});

test('external fixtures own their Git repository and successful sandboxes are deleted', () => {
  const sandbox = createSandbox('H-git');
  const workspace = path.join(sandbox.directory, 'workspace');
  fs.mkdirSync(workspace);
  execFileSync('git', ['init', '-b', 'main'], { cwd: workspace, windowsHide: true, stdio: 'ignore' });
  const top = execFileSync('git', ['rev-parse', '--show-toplevel'], { cwd: workspace, encoding: 'utf8' }).trim();
  assert.equal(fs.realpathSync(top), fs.realpathSync(workspace));
  sandbox.finish(true);
  assert.equal(fs.existsSync(sandbox.directory), false);
});

test('failed sandboxes retain original bytes', () => {
  const sandbox = createSandbox('H-retention');
  fs.writeFileSync(path.join(sandbox.directory, 'failure.txt'), 'original failure');
  sandbox.finish(false);
  assert.equal(fs.readFileSync(path.join(sandbox.directory, 'failure.txt'), 'utf8'), 'original failure');
  assert.equal(JSON.parse(fs.readFileSync(path.join(sandbox.directory, '.orchestra-test.json'))).status, 'failed');
  sandbox.finish(true);
});

test('quota cleanup removes the oldest passed sandbox and retains failed evidence', () => {
  const base = fixturePath('quota-order');
  for (const [name, status, finishedAt] of [
    ['old-passed', 'passed', '2026-10-21'],
    ['new-passed', 'passed', '2026-10-22'],
    ['failed', 'failed', '2026-10-20'],
  ]) {
    const directory = path.join(base, name);
    fs.mkdirSync(directory);
    fs.writeFileSync(path.join(directory, '.orchestra-test.json'), JSON.stringify({ status, finishedAt }));
    fs.writeFileSync(path.join(directory, 'data'), 'kept original bytes');
  }
  const oldestBytes = bytesIn(path.join(base, 'old-passed'));
  enforceQuota(base, bytesIn(base) - oldestBytes);
  assert.equal(fs.existsSync(path.join(base, 'old-passed')), false);
  assert.equal(fs.existsSync(path.join(base, 'new-passed')), true);
  assert.equal(fs.readFileSync(path.join(base, 'failed/data'), 'utf8'), 'kept original bytes');
});

test('quota refuses new work when only failed evidence exceeds the limit', () => {
  const base = fixturePath('quota-refusal');
  const failed = path.join(base, 'failed');
  fs.mkdirSync(failed);
  fs.writeFileSync(path.join(failed, '.orchestra-test.json'), JSON.stringify({ status: 'failed' }));
  fs.writeFileSync(path.join(failed, 'data'), 'original failure');
  assert.throws(() => enforceQuota(base, 1), /failed evidence was preserved/);
  assert.equal(fs.readFileSync(path.join(failed, 'data'), 'utf8'), 'original failure');
});
