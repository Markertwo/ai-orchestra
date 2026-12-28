'use strict';
// Everything the app itself does to the workspace: git snapshots / commits and the verify command.
// The agents never do these; that is what lets the app measure what really happened.
const { execFile, spawn } = require('node:child_process');
const fs = require('node:fs');
const path = require('node:path');
const { withRepoLock, commonDir } = require('./repo-lock');
const { FolderHistory, isFolderRef } = require('./folder-history');
const { pinProcessAsync: pinProcess, terminateOwned } = require('./owned-process');

const tail = (text, n) => {
  const t = String(text || '').trim();
  return t.length <= n ? t : '...[truncated]...\n' + t.slice(-n);
};

// A long diff keeps its BEGINNING (a reviewer reading the end only would approve code it never saw) and says what was cut;
// the stat line above it always lists every changed file.
const clipHead = (text, n) => (text.length <= n ? text : text.slice(0, n) + `\n...[diff truncated: ${text.length - n} more characters; the stat above lists every changed file]...`);

function git(ws, args, { timeout = 60000 } = {}) {
  // A selected ordinary subfolder must never silently discover and mutate its parent repository.
  if (!fs.existsSync(path.join(ws, '.git')) && !args.includes('--version') && args[0] !== 'init') return Promise.resolve({ code: 1, out: '', err: 'selected folder has no own Git repository; use filesystem snapshots' });
  return withRepoLock(ws, () => new Promise((resolve) => {
    execFile('git', ['-c', 'core.quotepath=off', ...args], { cwd: ws, timeout, windowsHide: true, maxBuffer: 32 * 1024 * 1024, encoding: 'utf8' },
      (err, stdout, stderr) => resolve({ code: err ? (typeof err.code === 'number' ? err.code : 1) : 0, out: stdout || '', err: stderr || '' }));
  }));
}

// For queries whose answer decides something (is the tree clean? what changed? may we reset?): a failing git command is an
// error, never an empty answer. A broken index read as "nothing changed" would let a boundary check or an undo pass.
async function gitStrict(ws, args, opts) {
  const r = await git(ws, args, opts);
  if (r.code !== 0) throw Object.assign(new Error(`git ${args.filter((a) => !a.startsWith('-c')).slice(0, 2).join(' ')} failed: ${tail(r.err || r.out, 300) || `exit code ${r.code}`}`), { gitFailed: true });
  return r.out;
}

// The app's own commits must not depend on your git set-up: a failing pre-commit hook or forced signing would make a commit
// fail, and a failed commit would be reported as "no changes". So hooks and signing are skipped for these commits (and it is
// said so); if it still fails, that is an error, never silence.
// A repository without a configured identity (a nested one, say: only the workspace gets one written) commits as the app.
async function commitAll(ws, message, extra = []) {
  const base = ['-c', 'commit.gpgsign=false', '-c', 'tag.gpgsign=false'];
  for (const [key, val] of [['user.name', 'ai-orchestra'], ['user.email', 'ai-orchestra@localhost']]) {
    if (!(await git(ws, ['config', '--get', key])).out.trim()) base.push('-c', `${key}=${val}`);
  }
  let r = await git(ws, [...base, 'commit', '-m', message, ...extra]);
  let bypassedHooks = false;
  if (r.code !== 0) { r = await git(ws, [...base, 'commit', '--no-verify', '-m', message, ...extra]); bypassedHooks = true; }
  if (r.code !== 0) throw new Error(`git commit failed: ${tail(r.err || r.out, 300)}`);
  return { bypassedHooks };
}

async function ensureRepo(ws) {
  const version = await git(ws, ['--version']);
  if (version.code !== 0) throw new Error('git was not found on PATH. The app commits every round with git; install Git for Windows and restart the app');
  if (!fs.existsSync(path.join(ws, '.git'))) await git(ws, ['init', '-b', 'main']);
  for (const [key, val] of [['user.name', 'ai-orchestra'], ['user.email', 'ai-orchestra@localhost']]) {
    if (!(await git(ws, ['config', '--get', key])).out.trim()) await git(ws, ['config', key, val]);
  }
  await excludeAppFolders(ws);
  // Caches and scratch folders the checks and the Worker leave behind. They go to the local exclude file, never to a .gitignore:
  // a .gitignore the App wrote was committed as "your uncommitted changes" and stayed after an undo (real App 2026-10-29).
  try { await addExcludes(ws, SCRATCH_EXCLUDES); } catch { /* only noise in `git status`; the run does not depend on it */ }
  await excludeInNested(ws);
  if ((await git(ws, ['rev-parse', '--verify', 'HEAD'])).code !== 0) await commitTree(ws, 'initial state', ['--allow-empty']);
}

async function ensureWorkspace(ws) {
  if (isRepoDir(ws)) { await ensureRepo(ws); return { kind: 'git', commonDir: commonDir(ws) }; }
  return require('./tree-worker').folder('ensure', ws);
}

// The nested repositories of `ws` (recorded ones and new ones) get the app's exclude patterns; one that cannot is left as it is.
async function excludeInNested(ws, depth = 0) {
  if (depth >= MAX_NESTING) return;
  const recorded = (await git(ws, ['ls-files', '--stage', '-z'])).out.split('\0').filter((l) => l.startsWith('160000 ')).map((l) => l.split('\t').slice(1).join('\t'));
  const fresh = (await git(ws, ['status', '--porcelain=v2', '-z', '--untracked-files=all'])).out.split('\0')
    .filter((r) => r.startsWith('? ') && r.endsWith('/')).map((r) => r.slice(2, -1));
  for (const sub of new Set([...recorded, ...fresh])) {
    const dir = path.join(ws, sub);
    if (!isRepoDir(dir)) continue;
    try { await addExcludes(dir, NESTED_EXCLUDES); await excludeInNested(dir, depth + 1); } catch { /* not a usable repository */ }
  }
}

// ---- nested repositories --------------------------------------------------------------------
// A project folder with its own .git inside the workspace is, for the workspace repository, ONE entry that points at a commit:
// `git add -A` cannot stage the files inside it, and `git status` still calls it modified. So the app commits inside such a
// repository first (deepest first) and the workspace commit then records where it now points; snapshots, file lists and diffs
// look inside them too. Without this a workspace that holds several projects could never be committed.
const MAX_NESTING = 3;
const ZERO = /^0+$/;
const EMPTY_TREE = '4b825dc642cb6eb9a060e54bf8d69288fbee4904';
const isRepoDir = (dir) => fs.existsSync(path.join(dir, '.git'));

// The nested repositories of `ws` with something to commit (changed or untracked files inside, or no commit yet), as paths.
async function nestedToCommit(ws) {
  const recs = (await gitStrict(ws, ['status', '--porcelain=v2', '-z', '--untracked-files=all'])).split('\0');
  const subs = [];
  for (let i = 0; i < recs.length; i++) {
    const rec = recs[i];
    if (rec.startsWith('2 ')) { i++; continue; }                 // a rename: its original path is the next record
    if (rec.startsWith('1 ')) {
      const f = rec.split(' ');
      if (f[2][0] === 'S' && (f[2][2] === 'M' || f[2][3] === 'U')) subs.push(f.slice(8).join(' '));
    } else if (rec.startsWith('? ') && rec.endsWith('/') && isRepoDir(path.join(ws, rec.slice(2, -1)))) {
      subs.push(rec.slice(2, -1));
    }
  }
  return subs;
}

// Commits everything in `ws`, nested repositories first. Whether to commit is decided by what is STAGED: a nested repository
// with changes inside makes `git status` non-empty without anything to stage, and committing then would fail.
async function commitTree(ws, message, extra = [], depth = 0) {
  let bypassedHooks = false;
  if (depth < MAX_NESTING) {
    for (const sub of await nestedToCommit(ws)) {
      if ((await commitTree(path.join(ws, sub), message, [], depth + 1)).bypassedHooks) bypassedHooks = true;
    }
  }
  if (depth > 0) { try { await addExcludes(ws, NESTED_EXCLUDES); } catch { /* commit it as it is */ } }
  await gitStrict(ws, ['add', '-A']);
  const hasHead = (await git(ws, ['rev-parse', '--verify', '-q', 'HEAD'])).code === 0;
  const staged = !hasHead || (await git(ws, ['diff', '--cached', '--quiet'])).code !== 0;
  if (!staged && !extra.includes('--allow-empty')) return { committed: false, bypassedHooks };
  const r = await commitAll(ws, message, hasHead || extra.includes('--allow-empty') ? extra : [...extra, '--allow-empty']);
  return { committed: true, bypassedHooks: bypassedHooks || r.bypassedHooks };
}

// The nested repositories a range of the workspace history moved: [{ path, old, new }] (old/new are commits of that repository;
// all zeros when it was added or removed in the range).
async function nestedChanges(ws, base, final) {
  if (!base || !final || base === final) return [];
  const recs = (await gitStrict(ws, ['diff', '--raw', '--no-abbrev', '--no-renames', '-z', base, final])).split('\0');
  const out = [];
  for (let i = 0; i + 1 < recs.length; i += 2) {
    const [srcMode, dstMode, oldSha, newSha] = recs[i].replace(/^:/, '').split(' ');
    if (srcMode === '160000' || dstMode === '160000') out.push({ path: recs[i + 1], old: srcMode === '160000' ? oldSha : '0'.repeat(40), new: dstMode === '160000' ? newSha : '0'.repeat(40) });
  }
  return out;
}

// A per-file listing of a range (`list(dir, base, final)` -> [{ path, ... }]) that also looks inside every nested repository the
// range moved; paths are relative to `ws`. A nested repository that cannot be read keeps its single entry.
async function acrossNested(ws, base, final, list, prefix = '', depth = 0) {
  if (!base || !final || base === final) return [];
  const own = await list(ws, base, final);
  const nested = depth < MAX_NESTING ? await nestedChanges(ws, base, final) : [];
  const out = [];
  const opened = new Set();
  const inner = [];
  for (const n of nested) {
    if (ZERO.test(n.new) || !isRepoDir(path.join(ws, n.path))) continue;
    try {
      inner.push(...await acrossNested(path.join(ws, n.path), ZERO.test(n.old) ? EMPTY_TREE : n.old, n.new, list, `${prefix}${n.path}/`, depth + 1));
      opened.add(n.path);
    } catch { /* not readable: its single entry stays */ }
  }
  for (const f of own) if (!opened.has(f.path)) out.push({ ...f, path: prefix + f.path });
  return [...out, ...inner];
}

const numstatOf = async (ws, base, final) => (await gitStrict(ws, ['diff', '--numstat', '--no-renames', base, final])).split('\n').filter(Boolean).map((l) => {
  const [a, d, ...p] = l.split('\t');
  return { path: p.join('\t'), added: a === '-' ? null : Number(a), deleted: d === '-' ? null : Number(d) };
});
const nameStatusOf = async (ws, base, final) => (await gitStrict(ws, ['diff', '--name-status', '--no-renames', base, final])).split('\n').filter(Boolean).map((l) => {
  const [status, ...p] = l.split('\t');
  return { status, path: p.join('\t') };
});

// Every file a range changed, nested repositories included: [{ status, path }].
const changedFiles = (ws, base, final) => acrossNested(ws, base, final, nameStatusOf);

// `git diff --stat` of a range, followed by the stat of every nested repository it moved.
async function diffStat(ws, base, final) {
  let stat = (await git(ws, ['diff', '--stat', base, final])).out.trim();
  for (const n of await nestedChanges(ws, base, final)) {
    if (ZERO.test(n.new) || !isRepoDir(path.join(ws, n.path))) continue;
    const s = (await git(path.join(ws, n.path), ['diff', '--stat', ZERO.test(n.old) ? EMPTY_TREE : n.old, n.new])).out.trim();
    if (s) stat += `\n\n${n.path}/ (nested repository):\n${s}`;
  }
  return stat;
}

// The patch of a range; the changes inside nested repositories are shown as ordinary file diffs.
async function diffText(ws, base, final) {
  return (await git(ws, ['diff', '--submodule=diff', base, final])).out;
}

// App-owned folders inside the workspace (the worker's TEMP, and the message files the roles are pointed to) stay out of every
// commit and out of `git status`, without touching your .gitignore. Git is asked where the exclude file is: in a linked worktree
// `.git` is a file and the exclude file lives in the main repository. If the folders cannot be excluded, the run does not start:
// the app's own messages would otherwise look like the lead changing the workspace, or end up in a commit.
const APP_FOLDERS = ['.tmp/', '.orchestra/'];
// Inside a nested repository the workspace's .gitignore does not apply: Python's caches (made by any verify command) and the
// app's folders would end up in that project's history. They are kept out the same way, through its local exclude file.
const NESTED_EXCLUDES = [...APP_FOLDERS, '__pycache__/', '*.pyc'];
const SCRATCH_EXCLUDES = ['__pycache__/', '*.pyc', 'tmp*/'];

async function addExcludes(ws, patterns) {
  let exclude = (await gitStrict(ws, ['rev-parse', '--git-path', 'info/exclude'])).trim();
  if (!path.isAbsolute(exclude)) exclude = path.resolve(ws, exclude);
  fs.mkdirSync(path.dirname(exclude), { recursive: true });
  let current = fs.existsSync(exclude) ? fs.readFileSync(exclude, 'utf8') : '';
  const before = current;
  for (const pattern of patterns) {
    const present = current.split(/\r?\n/).some((l) => l.trim() === pattern || l.trim() === '/' + pattern);
    if (!present) current += (current && !current.endsWith('\n') ? '\n' : '') + pattern + '\n';
  }
  if (current !== before) fs.writeFileSync(exclude, current);
  return exclude;
}

async function excludeAppFolders(ws) {
  let exclude = 'info/exclude';
  try {
    exclude = await addExcludes(ws, APP_FOLDERS);
  } catch (e) {
    throw new Error(`could not keep the app's folders (.orchestra, .tmp) out of git (${exclude}): ${e.message}`);
  }
  for (const pattern of APP_FOLDERS) {
    const probe = pattern + 'probe';
    if ((await git(ws, ['check-ignore', '-q', '--no-index', probe])).code !== 0) {
      throw new Error(`git does not ignore ${pattern} in this workspace even after adding it to ${exclude}; the run cannot keep its own files out of the commits`);
    }
  }
}

// Uncommitted work that was already there before the run. It is committed on its own so that every round commit
// contains only what the agents did (and nothing of yours is lost or mixed in).
async function checkpointDirty(ws, { message = 'orchestra: checkpoint of uncommitted changes before the run' } = {}) {
  const dirty = await uncommitted(ws);
  if (!dirty.length) return null;
  await commitTree(ws, message);
  return dirty.length;
}

// `git status` only says "modified", so a file that was ALREADY modified and is modified again looks unchanged. Each dirty
// file therefore also gets a signature (size and modification time), which changes whenever something writes to it.
function pathOfStatusLine(line) {
  let p = line.slice(3);
  const arrow = p.indexOf(' -> ');
  if (arrow >= 0) p = p.slice(arrow + 4);                      // a rename: the new name
  return p.replace(/^"|"$/g, '');
}

// The uncommitted entries of `ws` and of the nested repositories in it: [{ code, path, sig, repo }]. A nested repository is an
// entry of its own (its signature is its HEAD, so a commit made inside it is seen) followed by the files changed inside it.
async function statusEntries(ws, prefix = '', depth = 0) {
  const lines = (await gitStrict(ws, ['status', '--porcelain', '--untracked-files=all'])).split('\n').filter(Boolean);
  const out = [];
  for (const line of lines) {
    const code = line.slice(0, 2);
    const p = pathOfStatusLine(line);
    const dir = path.join(ws, p.replace(/\/$/, ''));
    if (depth < MAX_NESTING && isRepoDir(dir)) {
      const rel = `${prefix}${p.replace(/\/$/, '')}/`;
      let inner = [];
      try { inner = await statusEntries(dir, rel, depth + 1); } catch { /* unreadable: the entry alone */ }
      const head = (await git(dir, ['rev-parse', 'HEAD'])).out.trim() || 'no commit';
      out.push({ code, path: rel, sig: `${code}|repo@${head}`, repo: true, inner: inner.length }, ...inner);
      continue;
    }
    let st = 'gone';
    try { const s = fs.statSync(path.join(ws, p)); st = `${s.size}:${Math.round(s.mtimeMs)}`; } catch { /* deleted */ }
    out.push({ code, path: prefix + p, sig: `${code}|${st}` });
  }
  return out;
}

async function snapshot(ws) {
  const head = (await gitStrict(ws, ['rev-parse', 'HEAD'])).trim();
  const entries = await statusEntries(ws);
  const sig = {};
  for (const e of entries) sig[e.path] = e.sig;
  return { head, lines: entries.map((e) => `${e.code} ${e.path}`).sort(), sig };
}

// Paths whose state differs between two snapshots (the working tree or HEAD moved, or a dirty file was written again).
function changedBetween(before, after) {
  const out = new Set();
  const a = before.sig || {};
  const b = after.sig || {};
  for (const p of new Set([...Object.keys(a), ...Object.keys(b)])) if (a[p] !== b[p]) out.add(p);
  return [...out].sort();
}

async function isAncestor(ws, older, newer) {
  return (await git(ws, ['merge-base', '--is-ancestor', older, newer])).code === 0;
}

// Every commit the app makes for a run names the run in a trailer. That, not the subject line (which any run shares), is how a
// resumed run recognises the one commit it may have made just before it was interrupted.
const RUN_TRAILER = 'Orchestra-Run';
const runTrailer = (runId) => `${RUN_TRAILER}: ${runId}`;

// Commit whatever the worker changed. `baseHead` is HEAD before the worker ran, so the diff also covers any
// commit the worker made on its own. Returns sha '' when nothing changed; `fullSha` is the app's own commit, if it made one.
async function commitRound(ws, rnd, title, baseHead, { runId = '' } = {}) {
  const subject = `round ${rnd}: ${String(title || '').trim().replace(/\s+/g, ' ').slice(0, 60) || 'worker changes'}`;
  const { committed, bypassedHooks } = await commitTree(ws, runId ? `${subject}\n\n${runTrailer(runId)}` : subject);
  const head = (await gitStrict(ws, ['rev-parse', 'HEAD'])).trim();
  const fullSha = committed ? head : '';
  if (head === baseHead) return { sha: '', fullSha, stat: 'no file changes', diff: '', head, bypassedHooks };
  const sha = (await git(ws, ['rev-parse', '--short', 'HEAD'])).out.trim();
  const stat = await diffStat(ws, baseHead, 'HEAD');
  const diff = await diffText(ws, baseHead, 'HEAD');
  return { sha, fullSha, stat: `${sha} ${(await git(ws, ['log', '-1', '--format=%s'])).out.trim()}\n${stat}`, diff: clipHead(diff, 12000), head, bypassedHooks };
}

// The commits between two points, newest first, with what is needed to judge who made them: [{ sha, parents, subject, body }].
async function commitDetails(ws, base, final) {
  if (!base || !final || base === final) return [];
  const out = await gitStrict(ws, ['log', '--format=%H%x00%P%x00%s%x00%B%x1e', `${base}..${final}`]);
  return out.split('\x1e').map((r) => r.replace(/^\s+/, '')).filter(Boolean).map((r) => {
    const [sha, parents, subject, body] = r.split('\x00');
    return { sha, parents: parents.split(' ').filter(Boolean), subject, body: body || '' };
  });
}

// Uncommitted changes, as [{ code, path }] (code is git's two-letter status, '??' for an untracked file). Inside a nested
// repository the files are listed; the repository itself only when nothing inside it is (it moved to another commit).
async function uncommitted(ws) {
  return (await statusEntries(ws)).filter((e) => !e.repo || !e.inner).map((e) => ({ code: e.code, path: e.path }));
}

// TEMP/TMP inside the workspace: the Windows "unelevated" Codex sandbox cannot write to the system temp dir.
function workspaceTmpEnv(ws, base = process.env) {
  const d = path.join(ws, '.tmp');
  fs.mkdirSync(d, { recursive: true });
  return { ...base, TEMP: d, TMP: d };
}

// Kill a process and everything it started. On Windows a shell's children (the test runner it launched) survive a plain
// kill of the shell, so the whole tree is taken down.
function killTree(child) {
  if (!child || !child.pid) return;
  if (process.platform === 'win32') {
    return terminateOwned(child);
  } else {
    try { process.kill(-child.pid, 'SIGKILL'); } catch { try { child.kill('SIGKILL'); } catch { /* gone */ } }
  }
}

// Runs the verify command. Returns { ok: true|false|null, output (the end, for prompts and the UI), full (everything, kept as an
// attachment of the run), code, timedOut, cancelled }; ok null means no verify command is configured.
// `signal` stops it (with its whole process tree) when the run is stopped; a command that hangs is stopped after `timeout`.
function runVerify(ws, cmd, { timeout = 300000, signal, maxChars = 5 * 1024 * 1024, onOutput = null } = {}) {
  if (!cmd) return Promise.resolve({ ok: null, output: '(no verify command configured)', full: '', code: null });
  if (signal && signal.aborted) return Promise.resolve({ ok: false, cancelled: true, output: '(not run: the run was stopped)', full: '', code: null });
  return new Promise((resolve) => {
    const child = spawn(cmd, { cwd: ws, shell: true, windowsHide: true, env: workspaceTmpEnv(ws), detached: process.platform !== 'win32' });
    pinProcess(child);
    let full = '';
    let cut = false;
    const add = (d) => { if (onOutput) onOutput(String(d)); const room = Math.max(0, maxChars - full.length); if (d.length > room) cut = true; if (room) full += d.slice(0, room); };
    child.stdout.setEncoding('utf8');
    child.stderr.setEncoding('utf8');
    child.stdout.on('data', add);
    child.stderr.on('data', add);
    let why = null;
    const timer = setTimeout(() => { why = 'timeout'; killTree(child); }, timeout);
    const onAbort = () => { why = 'cancelled'; killTree(child); };
    if (signal) signal.addEventListener('abort', onAbort, { once: true });
    child.on('error', (e) => { add(`\n${e.message}`); });
    child.on('close', async (code) => {
      await child.ownedCleanup;
      clearTimeout(timer);
      if (signal) signal.removeEventListener('abort', onAbort);
      const note = why === 'timeout' ? `\n[the verify command was stopped after ${Math.round(timeout / 1000)} s]`
        : why === 'cancelled' ? '\n[the verify command was stopped because the run was stopped]' : '';
      if (onOutput && note) onOutput(note);
      const text = full + (cut ? (onOutput ? '\n[preview cut at 5 MB; complete output archived]' : '\n[output cut at 5 MB]') : '') + note;
      resolve({ ok: why ? false : code === 0, code, timedOut: why === 'timeout', cancelled: why === 'cancelled', output: tail(text, 3000), full: text });
    });
  });
}

// The commits a run made, oldest first: [{ sha, subject }].
async function commitsBetween(ws, base, final) {
  if (!base || !final || base === final) return [];
  const out = await gitStrict(ws, ['log', '--reverse', '--format=%h%x09%s', `${base}..${final}`]);
  return out.split('\n').filter(Boolean).map((l) => { const [sha, ...rest] = l.split('\t'); return { sha, subject: rest.join('\t') }; });
}

// Lines added / deleted per file between two commits, nested repositories included: [{ path, added, deleted }] (null for binary files).
const numstat = (ws, base, final) => acrossNested(ws, base, final, numstatOf);

async function isClean(ws) { return !(await gitStrict(ws, ['status', '--porcelain'])).trim(); }

// The content hash of each path at `rev` (null: not there): what binds a piece of evidence to the files it was about (evidence-gate.js).
async function blobsAt(ws, rev, paths) {
  const out = Object.fromEntries(paths.map((p) => [p, null]));
  if (!paths.length) return out;
  const r = await git(ws, ['ls-tree', '-r', '-z', rev, '--', ...paths]);
  if (r.code !== 0) return out;
  for (const entry of r.out.split('\0')) {
    const m = /^\d+ blob ([0-9a-f]+)\t(.+)$/s.exec(entry);
    if (m && m[2] in out) out[m[2]] = m[1];
  }
  return out;
}

// The paths a range of commits touched.
async function touchedPaths(ws, base, final) {
  const r = await git(ws, ['diff', '--name-only', '-z', '--no-renames', base, final]);
  return r.code === 0 ? r.out.split('\0').filter(Boolean) : [];
}

const api = {
  git, gitStrict, tail, clipHead, commitAll, commitTree, ensureRepo, excludeAppFolders, checkpointDirty, snapshot, changedBetween, isAncestor, commitRound,
  workspaceTmpEnv, runVerify, killTree, commitsBetween, commitDetails, numstat, changedFiles, diffStat, diffText, nestedChanges, isClean, uncommitted,
  isRepoDir, runTrailer, RUN_TRAILER, ZERO, blobsAt, touchedPaths,
};
const folder = ws => new FolderHistory(ws);
const fileApi = {
  snapshot: ws => folder(ws).snapshot(),
  checkpointDirty: (ws, { message = 'original dirty folder baseline' } = {}) => { const n = Object.keys(folder(ws).snapshot().sig).length; if (n) folder(ws).commit(message); return n || null; },
  commitRound: (ws, rnd, title, base, { runId = '' } = {}) => {
    const h = folder(ws), r = h.commit(`round ${rnd}: ${title}`, { body: runId ? runTrailer(runId) : '' });
    return { kind: 'filesystem_snapshot', head: r.head, sha: r.head === base ? '' : r.head, fullSha: r.committed ? r.head : '', stat: h.changes(base, r.head).map(f => `${f.status}\t${f.path}`).join('\n') || 'no file changes', diff: clipHead(h.diff(base, r.head), 12000), bypassedHooks: false };
  },
  isAncestor: (ws, a, b) => { try { folder(ws).details(a, b); return true; } catch { return false; } },
  changedFiles: (ws, a, b) => a === b ? [] : folder(ws).changes(a, b),
  touchedPaths: (ws, a, b) => a === b ? [] : folder(ws).changes(a, b).map(f => f.path),
  diffStat: (ws, a, b) => folder(ws).changes(a, b).map(f => `${f.status}\t${f.path}`).join('\n'),
  diffText: (ws, a, b) => folder(ws).diff(a, b),
  commitDetails: (ws, a, b) => folder(ws).details(a, b),
  commitsBetween: (ws, a, b) => folder(ws).details(a, b).reverse().map(({ sha, subject }) => ({ sha, subject, kind: 'filesystem_snapshot' })),
  numstat: (ws, a, b) => folder(ws).changes(a, b).map(({ path: name }) => {
    const count = bytes => !bytes ? 0 : bytes.includes(0) ? null : bytes.toString('utf8').split('\n').length;
    return { path: name, added: count(folder(ws).content(b, name)), deleted: count(folder(ws).content(a, name)), method: 'complete before/after line counts' };
  }),
  uncommitted: ws => folder(ws).snapshot().lines.map(line => ({ code: line.slice(0, 2), path: line.slice(3) })),
  isClean: ws => Object.keys(folder(ws).snapshot().sig).length === 0,
  blobsAt: (ws, ref, names) => Object.fromEntries(names.map(name => [name, folder(ws).read(ref).files[name] || null])),
  nestedChanges: () => [],
  ensure: ws => folder(ws).ensure(),
};
// The file API calls that list and hash the whole folder run in the tree thread (see tree-worker.js), not in the App's main thread.
const WALKS_TREE = new Set(['snapshot', 'checkpointDirty', 'commitRound', 'isClean', 'uncommitted']);
const folderOperation = (name, [ws, ...args]) => fileApi[name](ws, ...args);
for (const name of ['commitAll', 'commitTree', 'ensureRepo', 'excludeAppFolders', 'checkpointDirty', 'snapshot', 'commitRound', 'isClean', 'uncommitted', 'blobsAt', 'touchedPaths', 'changedFiles', 'diffStat', 'diffText', 'commitDetails', 'commitsBetween', 'numstat', 'nestedChanges', 'isAncestor']) {
  const original = api[name];
  api[name] = (ws, ...args) => withRepoLock(ws, () => !(fileApi[name] && (!isRepoDir(ws) || args.some(isFolderRef))) ? original(ws, ...args)
    : WALKS_TREE.has(name) ? require('./tree-worker').folder(name, ws, args) : fileApi[name](ws, ...args));
}
module.exports = { ...api, ensureWorkspace, withRepoLock, commonDir, folderOperation };
