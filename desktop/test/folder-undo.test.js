'use strict';
const { fixturePath } = require('../scripts/test-sandbox');
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const git = require('../src/gitops');
const { FolderHistory } = require('../src/folder-history');
const { TerminalManager } = require('../src/terminal-manager');

async function fixture() {
  const root = fs.mkdtempSync(path.join(fixturePath('folder-undo'), 'case-'));
  const workspace = path.join(root, 'project');
  const runsDir = path.join(root, 'runs');
  const runId = '20261023-120000-000001';
  fs.mkdirSync(workspace);
  fs.writeFileSync(path.join(workspace, 'original.txt'), 'original bytes');
  await git.ensureWorkspace(workspace);
  const history = new FolderHistory(workspace);
  const base = history.head();
  fs.writeFileSync(path.join(workspace, 'original.txt'), 'worker change');
  fs.writeFileSync(path.join(workspace, 'new.txt'), 'worker output');
  const { head: final } = await git.commitRound(workspace, 1, 'worker change', base, { runId });
  const events = [
    { type: 'run_started', workspace, base_head: base },
    { type: 'run_finished', final_head: final },
  ];
  fs.mkdirSync(path.join(runsDir, runId), { recursive: true });
  fs.writeFileSync(path.join(runsDir, runId, 'log.jsonl'), events.map(JSON.stringify).join('\n') + '\n');
  const manager = new TerminalManager({ runsDir, sessionsDir: path.join(root, 'sessions') });
  return { workspace, manager, runId, history, base, final };
}

test('T15 folder undo restores measured original bytes without git init and retains the final snapshot', async () => {
  const f = await fixture();
  fs.mkdirSync(path.join(f.workspace, '.tmp'));
  fs.writeFileSync(path.join(f.workspace, '.tmp/kept.txt'), 'ignored scratch stays');
  const result = await f.manager.undoRun(f.runId);
  assert.equal(result.resetTo, f.base);
  assert.equal(fs.readFileSync(path.join(f.workspace, 'original.txt'), 'utf8'), 'original bytes');
  assert.equal(fs.existsSync(path.join(f.workspace, 'new.txt')), false);
  assert.equal(fs.existsSync(path.join(f.workspace, '.git')), false);
  assert.equal(f.history.content(f.final, 'new.txt').toString(), 'worker output');
  assert.equal(await git.isClean(f.workspace), true);
  assert.equal(fs.readFileSync(path.join(f.workspace, '.tmp/kept.txt'), 'utf8'), 'ignored scratch stays');
});

test('T15 folder undo refuses external edits and later snapshots without discarding their bytes', async () => {
  for (const commit of [false, true]) {
    const f = await fixture();
    fs.writeFileSync(path.join(f.workspace, 'original.txt'), 'human bytes');
    if (commit) f.history.commit('human snapshot');
    await assert.rejects(f.manager.undoRun(f.runId), /外来改动|新的快照/);
    assert.equal(fs.readFileSync(path.join(f.workspace, 'original.txt'), 'utf8'), 'human bytes');
    assert.equal(f.history.content(f.final, 'new.txt').toString(), 'worker output');
  }
});

test('T15 folder undo refuses hardlinks, junctions and nested Git before writing', async () => {
  for (const kind of ['hardlink', 'junction', 'git']) {
    const f = await fixture();
    const outside = fixturePath('undo-outside-' + kind);
    const outsideFile = path.join(outside, 'source.txt');
    fs.writeFileSync(outsideFile, 'outside bytes');
    if (kind === 'hardlink') {
      fs.unlinkSync(path.join(f.workspace, 'original.txt'));
      fs.linkSync(outsideFile, path.join(f.workspace, 'original.txt'));
    } else if (kind === 'junction') {
      fs.symlinkSync(outside, path.join(f.workspace, 'alias'), process.platform === 'win32' ? 'junction' : 'dir');
    } else {
      const nested = path.join(f.workspace, 'nested');
      fs.mkdirSync(nested);
      await git.gitStrict(nested, ['init', '-b', 'main']);
    }
    await assert.rejects(f.manager.undoRun(f.runId), /链接|junction|嵌套/);
    assert.equal(fs.readFileSync(outsideFile, 'utf8'), 'outside bytes');
    assert.equal(f.history.head(), f.final);
  }
});

test('T15 folder undo rejects corrupted original blobs before any live path changes', async () => {
  const f = await fixture();
  const hash = f.history.read(f.base).files['original.txt'];
  fs.writeFileSync(f.history.file('blobs/' + hash), 'corrupted object');
  await assert.rejects(f.manager.undoRun(f.runId), /校验/);
  assert.equal(fs.readFileSync(path.join(f.workspace, 'original.txt'), 'utf8'), 'worker change');
  assert.equal(fs.readFileSync(path.join(f.workspace, 'new.txt'), 'utf8'), 'worker output');
});

// 20261027-032120-348000: a Worker made a Python .venv in a plain folder and 900 library files became the round's changes
test('a plain folder\'s snapshot leaves out virtual environments and tool caches but keeps the project files', async () => {
  const root = fs.mkdtempSync(path.join(fixturePath('folder-undo'), 'skip-'));
  const workspace = path.join(root, 'project');
  fs.mkdirSync(workspace);
  fs.writeFileSync(path.join(workspace, 'app.py'), 'print(1)\n');
  await git.ensureWorkspace(workspace);
  const history = new FolderHistory(workspace);
  const base = history.head();
  for (const dir of ['.venv/Lib/site-packages/idna', 'venv/Scripts', '__pycache__', 'pkg/__pycache__', '.pytest_cache']) {
    fs.mkdirSync(path.join(workspace, dir), { recursive: true });
    fs.writeFileSync(path.join(workspace, dir, 'x.py'), 'generated\n');
  }
  fs.writeFileSync(path.join(workspace, 'pkg', 'mod.py'), 'real\n');
  const { head: final } = await git.commitRound(workspace, 1, 'worker change', base, { runId: '20261027-032120-348000' });
  assert.deepEqual(history.changes(base, final).map((c) => c.path), ['pkg/mod.py']);
});
