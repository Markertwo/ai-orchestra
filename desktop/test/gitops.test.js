'use strict';
require('../scripts/test-sandbox').root();
// What the app does to the workspace with git, and how it behaves when your git set-up gets in the way.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { execFileSync } = require('node:child_process');
const gitops = require('../src/gitops');
// Waits until `cond` holds (or `ms` passes) instead of a fixed sleep: under load a fixed sleep can end before the thing happened.
const until = async (cond, ms = 15000) => { const t0 = Date.now(); while (!cond() && Date.now() - t0 < ms) await new Promise((r) => setTimeout(r, 30)); };

const repo = () => {
  const ws = fs.mkdtempSync(path.join(os.tmpdir(), 'orch-git-'));
  return ws;
};
const git = (ws, ...a) => execFileSync('git', a, { cwd: ws, encoding: 'utf8' }).trim();

test('a repository is created with an initial commit; the app\'s folders are excluded from git, idempotently, without touching .gitignore', async () => {
  const ws = repo();
  fs.writeFileSync(path.join(ws, 'a.txt'), 'a');
  await gitops.ensureRepo(ws);
  await gitops.ensureRepo(ws);
  const exclude = fs.readFileSync(path.join(ws, '.git', 'info', 'exclude'), 'utf8');
  assert.equal(exclude.split(/\r?\n/).filter((l) => l.trim() === '.orchestra/').length, 1);
  assert.equal(exclude.split(/\r?\n/).filter((l) => l.trim() === '.tmp/').length, 1);
  fs.mkdirSync(path.join(ws, '.orchestra'));
  fs.writeFileSync(path.join(ws, '.orchestra', 'm.md'), 'msg');
  fs.mkdirSync(path.join(ws, '.tmp'));
  fs.writeFileSync(path.join(ws, '.tmp', 't'), 'x');
  assert.equal(git(ws, 'status', '--porcelain'), '', 'message files and TEMP are invisible to git');
  assert.match(git(ws, 'log', '--format=%s'), /initial state/);
  assert.equal(fs.existsSync(path.join(ws, '.gitignore')), false, 'no .gitignore is written into the project');
  fs.mkdirSync(path.join(ws, '__pycache__'));
  fs.writeFileSync(path.join(ws, '__pycache__', 'm.pyc'), 'x');
  assert.equal(git(ws, 'status', '--porcelain'), '', 'caches are kept out through the local exclude file');
});

test('an existing repository keeps its own .gitignore and history; uncommitted work is checkpointed on its own', async () => {
  const ws = repo();
  git(ws, 'init', '-q');
  git(ws, 'config', 'user.name', 'me'); git(ws, 'config', 'user.email', 'me@x');
  fs.writeFileSync(path.join(ws, '.gitignore'), 'secret.txt\n');
  fs.writeFileSync(path.join(ws, 'a.txt'), '1');
  git(ws, 'add', '-A'); git(ws, 'commit', '-qm', 'mine');
  await gitops.ensureRepo(ws);
  assert.equal(fs.readFileSync(path.join(ws, '.gitignore'), 'utf8'), 'secret.txt\n');
  assert.equal(await gitops.checkpointDirty(ws), null, 'a clean tree needs no checkpoint');
  fs.writeFileSync(path.join(ws, 'a.txt'), '2');
  fs.writeFileSync(path.join(ws, 'new.txt'), 'n');
  fs.writeFileSync(path.join(ws, 'secret.txt'), 'never committed');
  assert.equal(await gitops.checkpointDirty(ws), 2);
  assert.match(git(ws, 'log', '-1', '--format=%s'), /checkpoint of uncommitted changes/);
  assert.equal(git(ws, 'status', '--porcelain'), '');
  assert.ok(!git(ws, 'ls-files').includes('secret.txt'));
});

test('a failing pre-commit hook or forced signing does not make a commit vanish: the app commits without them and says so', async () => {
  const ws = repo();
  await gitops.ensureRepo(ws);
  const hook = path.join(ws, '.git', 'hooks', 'pre-commit');
  fs.writeFileSync(hook, '#!/bin/sh\necho "lint failed" >&2\nexit 1\n');
  try { fs.chmodSync(hook, 0o755); } catch { /* windows */ }
  git(ws, 'config', 'commit.gpgsign', 'true');
  git(ws, 'config', 'gpg.program', 'definitely-not-a-program');
  const base = git(ws, 'rev-parse', 'HEAD');
  fs.writeFileSync(path.join(ws, 'w.txt'), 'work');
  const c = await gitops.commitRound(ws, 1, 'Add w', base);
  assert.equal(c.bypassedHooks, true, 'the bypass is reported');
  assert.ok(c.sha, 'a commit was made');
  assert.notEqual(git(ws, 'rev-parse', 'HEAD'), base);
  assert.match(c.diff, /\+work/);
  assert.equal(git(ws, 'status', '--porcelain'), '');
});

test('a commit that fails for good is an error, never reported as "no changes"', async () => {
  const ws = repo();
  await gitops.ensureRepo(ws);
  const base = git(ws, 'rev-parse', 'HEAD');
  fs.writeFileSync(path.join(ws, 'w.txt'), 'work');
  fs.writeFileSync(path.join(ws, '.git', 'index.lock'), '');       // another git process "holds" the repository
  await assert.rejects(gitops.commitRound(ws, 1, 'x', base), /git (add|commit) .*failed/);
});

test('a long diff keeps its beginning and says what was cut; the stat lists every file', async () => {
  const ws = repo();
  await gitops.ensureRepo(ws);
  const base = git(ws, 'rev-parse', 'HEAD');
  fs.writeFileSync(path.join(ws, 'first.txt'), 'FIRST-FILE-MARKER\n' + 'x'.repeat(20000));
  fs.writeFileSync(path.join(ws, 'last.txt'), 'LAST-FILE-MARKER\n' + 'y'.repeat(20000));
  const c = await gitops.commitRound(ws, 1, 'big', base);
  assert.match(c.diff, /FIRST-FILE-MARKER/, 'the beginning is kept');
  assert.doesNotMatch(c.diff, /LAST-FILE-MARKER/);
  assert.match(c.diff, /\.\.\.\[diff truncated: \d+ more characters; the stat above lists every changed file\]\.\.\./);
  assert.match(c.stat, /first\.txt/);
  assert.match(c.stat, /last\.txt/, 'every changed file is listed, also the ones whose diff was cut');
  assert.equal(gitops.clipHead('short', 100), 'short');
});

test('snapshots see what changed; the worker\'s own commit is still part of the round diff', async () => {
  const ws = repo();
  await gitops.ensureRepo(ws);
  const before = await gitops.snapshot(ws);
  fs.writeFileSync(path.join(ws, 'a.txt'), 'a');
  fs.mkdirSync(path.join(ws, 'sub'));
  fs.writeFileSync(path.join(ws, 'sub', 'b.txt'), 'b');
  const after = await gitops.snapshot(ws);
  assert.deepEqual(gitops.changedBetween(before, after), ['a.txt', 'sub/b.txt']);
  assert.deepEqual(gitops.changedBetween(after, after), []);
  git(ws, 'add', '-A'); git(ws, 'commit', '-qm', 'worker did this itself');
  const c = await gitops.commitRound(ws, 1, 'round', before.head);
  assert.equal(c.changed === undefined ? Boolean(c.sha) : c.changed, true);
  assert.match(c.diff, /\+a/);
  assert.equal(await gitops.isAncestor(ws, before.head, c.head), true);
  assert.equal(await gitops.isAncestor(ws, c.head, before.head), false);
});

test('verify command: pass, fail, none; the end of long output is kept (that is where test summaries are)', async () => {
  const ws = repo();
  const none = await gitops.runVerify(ws, '');
  assert.equal(none.ok, null);
  assert.equal(none.output, '(no verify command configured)');
  assert.equal((await gitops.runVerify(ws, 'node -e "process.exit(0)"')).ok, true);
  const fail = await gitops.runVerify(ws, 'node -e "console.error(\'boom\'); process.exit(3)"');
  assert.equal(fail.ok, false);
  assert.match(fail.output, /boom/);
  const long = await gitops.runVerify(ws, 'node -e "console.log(\'x\'.repeat(9000) + \'FINAL-SUMMARY\')"');
  assert.match(long.output, /FINAL-SUMMARY/);
  assert.ok(long.output.length < 3100);
  assert.equal((await gitops.runVerify(ws, 'node -e "setTimeout(()=>{}, 5000)"', { timeout: 500 })).ok, false, 'a hanging command is cut off');
});

test('a file that was already modified and is modified AGAIN is noticed (git status alone would look the same)', async () => {
  const ws = repo();
  await gitops.ensureRepo(ws);
  fs.writeFileSync(path.join(ws, 'report.txt'), 'v1');
  git(ws, 'add', '-A'); git(ws, 'commit', '-qm', 'add report');
  fs.writeFileSync(path.join(ws, 'report.txt'), 'v2 written by the verify command');       // dirty before the "turn"
  fs.writeFileSync(path.join(ws, 'untracked.txt'), 'u1');
  const before = await gitops.snapshot(ws);
  assert.deepEqual(gitops.changedBetween(before, await gitops.snapshot(ws)), [], 'nothing happened: nothing is reported');
  await new Promise((r) => setTimeout(r, 30));
  fs.writeFileSync(path.join(ws, 'report.txt'), 'v3 written during the turn');
  fs.writeFileSync(path.join(ws, 'untracked.txt'), 'u2 is longer');
  const after = await gitops.snapshot(ws);
  assert.deepEqual(before.lines, after.lines, 'the status lines are identical...');
  assert.deepEqual(gitops.changedBetween(before, after), ['report.txt', 'untracked.txt'], '...but the writes are seen');
  fs.rmSync(path.join(ws, 'untracked.txt'));
  assert.deepEqual(gitops.changedBetween(after, await gitops.snapshot(ws)), ['untracked.txt'], 'a deletion is a change too');
});

test('paths with spaces, renames and non-ASCII names are tracked by their real path', async () => {
  const ws = repo();
  await gitops.ensureRepo(ws);
  fs.writeFileSync(path.join(ws, 'old name.txt'), 'a');
  fs.writeFileSync(path.join(ws, '中文.txt'), 'b');
  git(ws, 'add', '-A'); git(ws, 'commit', '-qm', 'files');
  const before = await gitops.snapshot(ws);
  git(ws, 'mv', 'old name.txt', 'new name.txt');
  fs.writeFileSync(path.join(ws, '中文.txt'), 'bb');
  const changed = gitops.changedBetween(before, await gitops.snapshot(ws));
  assert.ok(changed.includes('new name.txt'), JSON.stringify(changed));
  assert.ok(changed.includes('中文.txt'), JSON.stringify(changed));
});

test('verify command: the full output is kept apart from the short tail; a stop or a time-out takes down the whole process tree', async () => {
  const ws = repo();
  const big = await gitops.runVerify(ws, 'node -e "console.log(\'FIRST-LINE\'); console.log(\'x\'.repeat(9000)); console.log(\'LAST-LINE\')"');
  assert.match(big.full, /FIRST-LINE[\s\S]*LAST-LINE/, 'the attachment has everything');
  assert.doesNotMatch(big.output, /FIRST-LINE/, 'the tail for prompts does not');
  // a shell that started a child which hangs: the child must not survive
  const marker = path.join(ws, 'child.pid');
  const cmd = `node -e "require('fs').writeFileSync(process.argv[1], String(process.pid)); setInterval(()=>{}, 1000)" "${marker}"`;
  const ac = new AbortController();
  const running = gitops.runVerify(ws, cmd, { signal: ac.signal });
  for (let i = 0; i < 50 && !fs.existsSync(marker); i++) await new Promise((r) => setTimeout(r, 100));
  ac.abort();
  const r = await running;
  assert.equal(r.cancelled, true);
  assert.equal(r.ok, false);
  assert.match(r.full, /stopped because the run was stopped/);
  const pid = Number(fs.readFileSync(marker, 'utf8'));
  const alive = () => { try { process.kill(pid, 0); return true; } catch { return false; } };
  await until(() => !alive());
  assert.throws(() => process.kill(pid, 0), 'the grandchild process is gone too');
  const slow = await gitops.runVerify(ws, 'node -e "setInterval(()=>{}, 1000)"', { timeout: 600 });
  assert.equal(slow.timedOut, true);
  assert.match(slow.full, /stopped after 1 s|stopped after 0 s/);
});

// A workspace that holds several projects, each with its own .git: git add -A in the workspace cannot stage their files.
test('nested repositories: changes inside them are committed, reviewed, counted, and undone with the run', async () => {
  const ws = repo();
  const inner = path.join(ws, 'proj');
  fs.mkdirSync(inner);
  git(inner, 'init', '-q', '-b', 'main');                     // no identity configured in it: the app commits as itself
  fs.writeFileSync(path.join(inner, 'app.py'), 'print(1)\n');
  execFileSync('git', ['-c', 'user.name=me', '-c', 'user.email=me@x', 'commit', '-qm', 'mine', '--allow-empty'], { cwd: inner });
  git(inner, 'add', '-A');
  execFileSync('git', ['-c', 'user.name=me', '-c', 'user.email=me@x', 'commit', '-qm', 'app'], { cwd: inner });
  const empty = path.join(ws, 'fresh');                       // a nested repository without any commit
  fs.mkdirSync(empty);
  git(empty, 'init', '-q');
  fs.writeFileSync(path.join(empty, 'x.txt'), 'x');
  await gitops.ensureRepo(ws);
  assert.equal(git(ws, 'status', '--porcelain'), '', 'the initial commit took everything, nested repositories included');

  fs.writeFileSync(path.join(inner, 'app.py'), 'print(2)\n');   // already dirty when the run starts
  assert.equal(await gitops.checkpointDirty(ws), 1);
  assert.equal(git(ws, 'status', '--porcelain'), '');
  assert.equal(git(inner, 'status', '--porcelain'), '');
  const base = git(ws, 'rev-parse', 'HEAD');

  const before = await gitops.snapshot(ws);
  fs.writeFileSync(path.join(inner, 'app.py'), 'print(3)\n');
  fs.writeFileSync(path.join(inner, 'new.py'), 'NEW-INSIDE-NESTED\n');
  assert.deepEqual(gitops.changedBetween(before, await gitops.snapshot(ws)).filter((p) => !p.endsWith('/')), ['proj/app.py', 'proj/new.py']);
  const c = await gitops.commitRound(ws, 1, 'work inside proj', base, { runId: 'r1' });
  assert.ok(c.sha && c.fullSha, 'the round was committed');
  assert.match(c.diff, /NEW-INSIDE-NESTED/, 'the lead reviews the files inside the nested repository');
  assert.match(c.stat, /proj\/ \(nested repository\)[\s\S]*new\.py/);
  assert.equal(git(ws, 'status', '--porcelain'), '');
  assert.equal(git(inner, 'status', '--porcelain'), '');
  const final = git(ws, 'rev-parse', 'HEAD');
  assert.deepEqual((await gitops.numstat(ws, base, final)).map((f) => f.path).sort(), ['proj/app.py', 'proj/new.py']);
  assert.deepEqual((await gitops.changedFiles(ws, base, final)).map((f) => `${f.status} ${f.path}`).sort(), ['A proj/new.py', 'M proj/app.py']);

  // a round where nothing changed is not a failed commit; Python caches inside a nested project are not "changes"
  fs.mkdirSync(path.join(inner, '__pycache__'));
  fs.writeFileSync(path.join(inner, '__pycache__', 'app.cpython-312.pyc'), 'cache');
  const again = await gitops.commitRound(ws, 2, 'nothing', final);
  assert.equal(again.sha, '');
  assert.equal(again.fullSha, '');
  assert.deepEqual(await gitops.uncommitted(ws), []);
  assert.ok(!git(inner, 'ls-files').includes('pyc'), 'caches never enter the nested project\'s history');
});

test('commits and per-file line counts of a run', async () => {
  const ws = repo();
  await gitops.ensureRepo(ws);
  const base = git(ws, 'rev-parse', 'HEAD');
  fs.writeFileSync(path.join(ws, 'a.txt'), '1\n2\n3\n');
  git(ws, 'add', '-A'); git(ws, 'commit', '-qm', 'round 1: add a');
  fs.writeFileSync(path.join(ws, 'a.txt'), '1\n3\n');
  fs.writeFileSync(path.join(ws, 'b.bin'), Buffer.from([0, 1, 2, 0, 255]));
  git(ws, 'add', '-A'); git(ws, 'commit', '-qm', 'round 2: change a, add b');
  const final = git(ws, 'rev-parse', 'HEAD');
  assert.deepEqual((await gitops.commitsBetween(ws, base, final)).map((c) => c.subject), ['round 1: add a', 'round 2: change a, add b']);
  const ns = await gitops.numstat(ws, base, final);
  assert.deepEqual(ns.find((f) => f.path === 'a.txt'), { path: 'a.txt', added: 2, deleted: 0 });
  assert.deepEqual(ns.find((f) => f.path === 'b.bin'), { path: 'b.bin', added: null, deleted: null }, 'binary files have no line counts');
  assert.deepEqual(await gitops.commitsBetween(ws, final, final), []);
  assert.equal(await gitops.isClean(ws), true);
});

test('AT60: a workspace inside another repository commits only itself; a submodule (a .git FILE) is committed inside it; the parent is never touched', async () => {
  const me = ['-c', 'user.name=me', '-c', 'user.email=me@x'];
  const parent = repo();
  git(parent, 'init', '-q', '-b', 'main');
  fs.writeFileSync(path.join(parent, 'parent.txt'), 'p\n');
  git(parent, 'add', '-A');
  execFileSync('git', [...me, 'commit', '-qm', 'parent'], { cwd: parent });
  fs.writeFileSync(path.join(parent, 'parent.txt'), 'the parent\'s own unfinished work\n');
  const parentHead = git(parent, 'rev-parse', 'HEAD');

  const lib = repo();                                          // a separate project, added below as a submodule
  git(lib, 'init', '-q', '-b', 'main');
  fs.writeFileSync(path.join(lib, 'lib.js'), 'module.exports = 1;\n');
  git(lib, 'add', '-A');
  execFileSync('git', [...me, 'commit', '-qm', 'lib'], { cwd: lib });

  const ws = path.join(parent, 'sub');
  fs.mkdirSync(ws);
  fs.writeFileSync(path.join(ws, 'a.txt'), 'a\n');
  await gitops.ensureRepo(ws);
  assert.ok(fs.statSync(path.join(ws, '.git')).isDirectory(), 'the workspace gets its own repository, not the parent\'s');
  execFileSync('git', ['-c', 'protocol.file.allow=always', 'submodule', 'add', '-q', lib, 'lib'], { cwd: ws });
  execFileSync('git', [...me, 'commit', '-qm', 'add lib'], { cwd: ws });
  assert.ok(fs.statSync(path.join(ws, 'lib', '.git')).isFile(), 'a submodule has a .git FILE');
  const base = git(ws, 'rev-parse', 'HEAD');

  fs.writeFileSync(path.join(ws, 'a.txt'), 'b\n');
  fs.writeFileSync(path.join(ws, 'lib', 'lib.js'), 'module.exports = 2;\n');
  const c = await gitops.commitRound(ws, 1, 'change both', base, { runId: 'r-at60' });
  assert.ok(c.sha, 'the round was committed');
  assert.equal(git(ws, 'status', '--porcelain'), '', 'nothing left uncommitted in the workspace');
  assert.equal(git(path.join(ws, 'lib'), 'status', '--porcelain'), '', 'the submodule\'s change was committed inside it');
  assert.deepEqual((await gitops.changedFiles(ws, base, git(ws, 'rev-parse', 'HEAD'))).map((f) => f.path).sort(), ['a.txt', 'lib/lib.js']);
  assert.equal(git(parent, 'rev-parse', 'HEAD'), parentHead, 'the parent repository got no commit');
  assert.equal(git(parent, 'diff', '--name-only'), 'parent.txt', 'the parent\'s own change is still there');
  assert.equal(git(parent, 'diff', '--cached', '--name-only'), '', 'and nothing was staged in the parent');
});
