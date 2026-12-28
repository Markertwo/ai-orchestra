'use strict';
// The person's "clean up" button for what multi-Worker runs leave behind: read-only analysis copies, write-lane worktrees,
// candidate copies (workspaces/orchestra-lanes/<runId>/) and the orchestra/<runId>/* branches in the project. Only for runs
// that ended: a run going on, or an interrupted one that can still continue, keeps everything. The archived evidence (patches,
// reports, the run log) stays in the run folder; a lanes-cleaned.json there says what was removed.
const fs = require('node:fs'), path = require('node:path');
const git = require('./gitops');
const { commonDir } = require('./repo-lock');
const { ID_PATTERN, STATE_FILE, readRunState, atomicWrite } = require('./run-store');
const { TRASH } = require('./run-trash');

const laneRoot = runsDir => path.join(path.dirname(runsDir), 'workspaces', 'orchestra-lanes');
// <lanes>/.cleaning/<id>.json: the repositories of a run being cleaned, written BEFORE anything is removed and dropped only once its
// folder and branches are all gone. A cleanup interrupted half way, or one that had to keep a branch, is found by the next scan.
// (".cleaning" is not a run id, so it is never taken for a run's folder.)
const intentFile = (runsDir, id) => path.join(laneRoot(runsDir), '.cleaning', id + '.json');
function intentRepos(runsDir, id) {
  try { const repos = JSON.parse(fs.readFileSync(intentFile(runsDir, id), 'utf8')); return Array.isArray(repos) ? repos : []; } catch { return []; }
}

async function sizeOf(dir) {
  let bytes = 0, files = 0; const pending = [dir];
  while (pending.length) {
    const at = pending.pop(); let entries = [];
    try { entries = await fs.promises.readdir(at, { withFileTypes: true }); } catch { continue; }
    for (const e of entries) {
      const full = path.join(at, e.name);
      if (e.isDirectory()) pending.push(full);
      else if (e.isFile()) { try { bytes += (await fs.promises.stat(full)).size; files++; } catch { /* gone meanwhile */ } }
    }
  }
  return { bytes, files };
}
// the run's state, from its folder or from the trash: a deleted conversation keeps its runs there, as <id>, or <id>~2, ~3…
// when that name was taken. `trashed` is the folder's name in the trash.
function stateOf(runsDir, id) {
  const live = readRunState(runsDir, id); if (live) return { state: live, trashed: null };
  let names = []; try { names = fs.readdirSync(path.join(runsDir, TRASH)); } catch { /* nothing deleted yet */ }
  for (const name of names.filter(n => n === id || (n.startsWith(id + '~') && /^[0-9]+$/.test(n.slice(id.length + 1)))).sort()) {
    // a renamed copy is not a valid run folder name: only its folder of the project and its status are needed here
    for (const file of [STATE_FILE, STATE_FILE + '.bak']) {
      try { const state = JSON.parse(fs.readFileSync(path.join(runsDir, TRASH, name, file), 'utf8')); if (state && typeof state === 'object') return { state, trashed: name }; } catch { /* the next one */ }
    }
  }
  return { state: null, trashed: null };
}
// the project folders whose Git holds this run's worktrees or branches: the run's own folder, and the main repo of each worktree
function reposOf(state, dir, earlier = []) {
  const repos = new Map(), add = repo => { try { repos.set(commonDir(repo), repo); } catch { /* not a repository any more */ } };
  for (const ws of [state?.config?.workspace, ...earlier]) if (typeof ws === 'string' && ws && fs.existsSync(path.join(ws, '.git'))) add(path.resolve(ws));
  const pending = [dir];
  for (let depth = 0; pending.length && depth < 3; depth++) {
    for (const at of pending.splice(0)) {
      let entries = []; try { entries = fs.readdirSync(at, { withFileTypes: true }); } catch { continue; }
      for (const e of entries) {
        if (!e.isDirectory()) continue;
        const full = path.join(at, e.name), marker = path.join(full, '.git');
        try {
          if (fs.existsSync(marker) && fs.statSync(marker).isFile()) {
            const common = commonDir(full);
            if (path.basename(common) === '.git' && !repos.has(common)) add(path.dirname(common));
          } else pending.push(full);
        } catch { /* a worktree whose repository is gone: its folder is removed all the same */ }
      }
    }
  }
  return [...repos.values()];
}
async function branchesOf(repo, id) {
  const r = await git.git(repo, ['for-each-ref', '--format=%(refname:short)', `refs/heads/orchestra/${id}/`]);
  return r.code === 0 ? r.out.split('\n').map(s => s.trim()).filter(name => name.startsWith(`orchestra/${id}/`)) : [];
}
async function currentBranch(repo) {
  const r = await git.git(repo, ['symbolic-ref', '--quiet', '--short', 'HEAD']); return r.code === 0 ? r.out.trim() : null;
}
// { runs: [{ id, bytes, files, branches, repos, trashed }], kept: [{ id, reason }], bytes, branches }
async function scanLanes(runsDir, { busy = () => false } = {}) {
  const root = laneRoot(runsDir), runs = [], kept = [];
  let names = [], unfinished = []; try { names = fs.readdirSync(root); } catch { /* nothing yet */ }
  try { unfinished = fs.readdirSync(path.join(root, '.cleaning')).filter(n => n.endsWith('.json')).map(n => n.slice(0, -5)); } catch { /* none */ }
  for (const id of [...new Set([...names, ...unfinished])].filter(n => ID_PATTERN.test(n)).sort()) {
    const { state, trashed } = stateOf(runsDir, id);
    if (busy(id)) { kept.push({ id, reason: '正在运行' }); continue; }
    if (state?.status === 'running') { kept.push({ id, reason: '中断的运行还可以继续' }); continue; }
    const dir = path.join(root, id), size = await sizeOf(dir), repos = reposOf(state, dir, intentRepos(runsDir, id)), branches = [];
    for (const repo of repos) for (const name of await branchesOf(repo, id)) branches.push({ repo, name });
    runs.push({ id, dir, trashed, repos, branches, ...size });
  }
  return { runs, kept, bytes: runs.reduce((n, r) => n + r.bytes, 0), files: runs.reduce((n, r) => n + r.files, 0), branches: runs.reduce((n, r) => n + r.branches.length, 0) };
}
// Writes down the run's repositories, removes its folders (a branch checked out in one of its worktrees cannot be deleted before),
// lets Git forget the worktrees that were in them and deletes the run's branches. A branch the project has checked out is kept
// (and said so); the written-down repositories stay, so a later cleanup finds and finishes the run.
// { cleaned, kept, failed, bytes, branches }
async function cleanLanes(runsDir, options = {}) {
  const scan = await scanLanes(runsDir, options), cleaned = [], failed = [], kept = [...scan.kept];
  let bytes = 0, branches = 0;
  for (const run of scan.runs) {
    if (options.busy?.(run.id)) { kept.push({ id: run.id, reason: '正在运行' }); continue; }
    const removed = [], problems = [];
    try { fs.mkdirSync(path.dirname(intentFile(runsDir, run.id)), { recursive: true }); atomicWrite(intentFile(runsDir, run.id), JSON.stringify(run.repos)); }
    catch (e) { failed.push({ id: run.id, bytes: 0, branches: 0, problems: [`无法记录清理进度（${e.code || e.message}），未删除`] }); continue; }
    try { fs.rmSync(run.dir, { recursive: true, force: true, maxRetries: 3, retryDelay: 200 }); } catch (e) { problems.push(`${e.code || e.message}（文件可能正被占用）`); }
    for (const repo of run.repos) {
      await git.git(repo, ['worktree', 'prune']);
      const head = await currentBranch(repo);
      for (const b of run.branches.filter(b => b.repo === repo)) {
        if (b.name === head) { problems.push(`分支 ${b.name} 正被项目使用，已保留`); continue; }
        const r = await git.git(repo, ['branch', '-D', '--', b.name]);
        if (r.code === 0) removed.push(b.name); else problems.push(`分支 ${b.name}：${(r.err || r.out).trim().slice(0, 200)}`);
      }
    }
    const gone = !fs.existsSync(run.dir);
    if (gone) bytes += run.bytes; branches += removed.length;
    if (gone && removed.length === run.branches.length) try { fs.rmSync(intentFile(runsDir, run.id), { force: true }); } catch { /* found again by the next scan, with nothing left to do */ }
    const note = { v: 1, cleanedAt: new Date().toISOString(), folder: gone ? run.dir : null, bytes: gone ? run.bytes : 0, files: gone ? run.files : 0, branches: removed, problems };
    const runDir = run.trashed ? path.join(runsDir, TRASH, run.trashed) : path.join(runsDir, run.id);
    try { if (fs.existsSync(runDir)) atomicWrite(path.join(runDir, 'lanes-cleaned.json'), JSON.stringify(note, null, 1)); } catch { /* the cleanup itself happened */ }
    (problems.length ? failed : cleaned).push({ id: run.id, bytes: note.bytes, branches: removed.length, problems });
  }
  return { cleaned, kept, failed, bytes, branches };
}
module.exports = { scanLanes, cleanLanes, laneRoot };
