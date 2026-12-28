'use strict';
// The files and folders of a workspace, for the input box's @ picker (like Claude Code's @ mentions) and its folder list.
//
// In a git repository: what git tracks plus untracked files it does not ignore (so build output and node_modules stay out),
// and the folders they are in. Elsewhere: a bounded walk that skips the usual heavy folders. Read-only; nothing is opened.
// Lists are kept a few seconds per folder, so typing does not rescan on every key.
const fs = require('node:fs');
const path = require('node:path');
const { execFile } = require('node:child_process');

const MAX_ENTRIES = 20000;
const WALK_DEPTH = 8;
const SKIP = new Set(['.git', 'node_modules', '.orchestra', '.venv', 'venv', '__pycache__', 'dist', 'build', 'out', '.next', 'target', '.cache', '.idea', '.vs']);
const TTL_MS = 5000;
const cache = new Map();                       // workspace -> { at, entries }

function gitFiles(ws) {
  return new Promise((resolve) => {
    execFile('git', ['-C', ws, 'ls-files', '-co', '--exclude-standard', '-z'], { windowsHide: true, maxBuffer: 64 * 1024 * 1024, timeout: 8000 }, (err, out) => {
      resolve(err ? null : String(out).split('\0').filter(Boolean).slice(0, MAX_ENTRIES));
    });
  });
}

function walk(ws) {
  const out = [];
  const visit = (dir, rel, depth) => {
    if (depth > WALK_DEPTH || out.length >= MAX_ENTRIES) return;
    let items;
    try { items = fs.readdirSync(dir, { withFileTypes: true }); } catch { return; }
    for (const d of items) {
      if (out.length >= MAX_ENTRIES) return;
      const r = rel ? `${rel}/${d.name}` : d.name;
      if (d.isDirectory()) { if (!SKIP.has(d.name)) visit(path.join(dir, d.name), r, depth + 1); } else if (d.isFile()) out.push(r);
    }
  };
  visit(ws, '', 0);
  return out;
}

// Files and their folders ("src/", "src/app.js"), relative, with forward slashes; folders end with "/".
async function entries(ws) {
  const hit = cache.get(ws);
  if (hit && Date.now() - hit.at < TTL_MS) return hit.entries;
  const files = (fs.existsSync(path.join(ws, '.git')) && (await gitFiles(ws))) || walk(ws);
  const dirs = new Set();
  for (const f of files) {
    const parts = f.split('/');
    for (let i = 1; i < parts.length; i++) dirs.add(parts.slice(0, i).join('/') + '/');
  }
  const list = [...dirs, ...files.filter((f) => !f.startsWith('.orchestra/'))];
  cache.set(ws, { at: Date.now(), entries: list });
  if (cache.size > 20) cache.delete(cache.keys().next().value);
  return list;
}

// How well `entry` matches what was typed after "@" (higher is better; null: not at all). The name counts more than the folders
// above it, a match at its start more than one inside it; letters in order with gaps ("tmng" -> terminal-manager) still match.
function score(entry, q) {
  const p = entry.toLowerCase();
  const name = p.replace(/\/$/, '').split('/').pop();
  const depth = p.replace(/\/$/, '').split('/').length;
  if (!q) return 100 - depth * 10 - (entry.endsWith('/') ? 0 : 1);
  let s;
  if (name === q) s = 1000;
  else if (name.startsWith(q)) s = 800;
  else if (name.includes(q)) s = 600;
  else if (p.includes(q)) s = 400;
  else {
    let i = 0;
    for (const ch of p) if (ch === q[i]) i++;
    if (i < q.length) return null;
    s = 200;
  }
  return s - depth * 5 - p.length / 100;
}

// The best matches for `query` (the text after "@", may hold "/"), at most `limit`. `dirsOnly`: folders only (the folder list).
async function search(ws, query = '', { limit = 50, dirsOnly = false } = {}) {
  if (typeof ws !== 'string' || !ws.trim()) return [];
  let st;
  try { st = fs.statSync(ws); } catch { return []; }
  if (!st.isDirectory()) return [];
  const q = String(query || '').trim().toLowerCase().replace(/\\/g, '/').slice(0, 200);
  const scored = [];
  // "src/" (a folder picked a moment ago): what is directly in it, folders first
  const inside = q.endsWith('/') ? q : null;
  for (const e of await entries(path.resolve(ws))) {
    if (dirsOnly && !e.endsWith('/')) continue;
    if (inside) {
      const lower = e.toLowerCase();
      if (!lower.startsWith(inside) || lower === inside || lower.slice(inside.length).replace(/\/$/, '').includes('/')) continue;
      scored.push([e.endsWith('/') ? 1 : 0, e]);
      continue;
    }
    // with nothing typed, the top level only (a long list of deep files helps nobody)
    if (!q && e.replace(/\/$/, '').includes('/')) continue;
    const s = score(e, q);
    if (s !== null) scored.push([s, e]);
  }
  scored.sort((a, b) => b[0] - a[0] || a[1].localeCompare(b[1]));
  return scored.slice(0, Math.max(1, Math.min(200, limit))).map(([, e]) => ({ path: e.replace(/\/$/, ''), dir: e.endsWith('/') }));
}

// Verify commands the project itself defines, for a run that has none: without one, "done" rests on the lead's word alone, and a
// lead tends to have the worker run the whole test suite inside its own turn (where a slow suite meets the turn's time limit).
// The app runs a configured command after every task instead. Looked for in the workspace and its direct sub-folders; fast
// checks first. Nothing is run here. Returns [{ name, command, why }], at most `limit`.
//
// Python projects: their own virtual environment runs them (bare `python` lacks the project's packages), a check script of the
// project's (check.py / verify.py at the top, in tools/ or scripts/) comes first, and unittest suites in a sub-folder's tests/ are
// found too. From the runs of 2026-11-16..22 (a Python data project: `.venv`, `tools/check.py` named in its README as the one-step check,
// `tools/tests/test_*.py`): nothing was found, so no check ever ran and every "tests pass" was only the worker's word. Another
// project (4 of the last 30 runs) validates its dataset with `tools/validate.py` (offline unless --online); its Lead tried to run it itself.
function pythonOf(ws) {
  for (const env of ['.venv', 'venv', 'env']) {
    if (process.platform === 'win32' ? fs.existsSync(path.join(ws, env, 'Scripts', 'python.exe')) : fs.existsSync(path.join(ws, env, 'bin', 'python'))) {
      return process.platform === 'win32' ? `${env}\\Scripts\\python.exe` : `${env}/bin/python`;
    }
  }
  return 'python';
}

function suggestChecks(ws, limit = 4) {
  const out = [];
  const add = (name, command, why) => { if (out.length < limit && !out.some((c) => c.command === command)) out.push({ name, command, why }); };
  const has = (dir, f) => fs.existsSync(path.join(dir, f));
  let dirs = [''];
  try { dirs = dirs.concat(fs.readdirSync(ws, { withFileTypes: true }).filter((d) => d.isDirectory() && !SKIP.has(d.name) && !d.name.startsWith('.')).map((d) => d.name).sort()); } catch { return out; }
  const py = pythonOf(ws);
  let readme = '';
  try { readme = fs.readFileSync(path.join(ws, 'README.md'), 'utf8').slice(0, 200000); } catch { /* no README */ }
  for (const rel of ['', 'tools', 'scripts']) {
    for (const file of ['check.py', 'verify.py', 'validate.py']) {
      const rp = rel ? `${rel}/${file}` : file;
      if (!has(path.join(ws, rel), file)) continue;
      const named = readme && (readme.includes(rp) || readme.includes(rp.replace(/\//g, '\\')));
      add(`项目验收脚本 ${rp}`, `${py} ${rp}`, `${rp}${named ? '（README 里写明的验收方式）' : ''}${py === 'python' ? '' : `，用项目自己的 ${py.split(/[\\/]/)[0]}`}`);
    }
  }
  for (const rel of dirs) {
    const dir = path.join(ws, rel);
    const where = rel ? `（${rel}）` : '';
    if (has(dir, 'package.json')) {
      let scripts = {};
      try { scripts = JSON.parse(fs.readFileSync(path.join(dir, 'package.json'), 'utf8')).scripts || {}; } catch { /* not readable: no npm suggestion */ }
      const npm = (script) => (rel ? `npm --prefix ${rel} run ${script}` : `npm run ${script}`);
      const quick = ['check', 'lint', 'typecheck', 'test:unit'].filter((s) => scripts[s]);
      if (quick.length) add(`快速检查${where}`, quick.slice(0, 2).map(npm).join(' && '), `package.json 里的 ${quick.slice(0, 2).join(' / ')}`);
      if (scripts.test && !/no test specified/.test(scripts.test)) add(`测试${where}`, rel ? `npm --prefix ${rel} test` : 'npm test', 'package.json 里的 test');
    }
    if (has(dir, 'pytest.ini') || has(dir, 'conftest.py') || (has(dir, 'pyproject.toml') && /\[tool\.pytest/.test(fs.readFileSync(path.join(dir, 'pyproject.toml'), 'utf8')))) {
      add(`pytest${where}`, rel ? `${py} -m pytest -q ${rel}` : `${py} -m pytest -q`, 'pytest 配置');
    } else if ((() => { try { return fs.readdirSync(path.join(dir, 'tests')).some((f) => /^test.*\.py$/.test(f)); } catch { return false; } })()) {
      const tests = rel ? `${rel}/tests` : 'tests';
      add(`Python 测试${where}`, `${py} -m unittest discover -s ${tests} -q`, `${tests} 目录里的 test*.py`);
    }
    if (has(dir, 'go.mod')) add(`Go 测试${where}`, rel ? `cd ${rel} && go test ./...` : 'go test ./...', 'go.mod');
    if (has(dir, 'Cargo.toml')) add(`Rust 测试${where}`, rel ? `cargo test --manifest-path ${rel}/Cargo.toml` : 'cargo test', 'Cargo.toml');
  }
  return out;
}

module.exports = { search, entries, score, suggestChecks };
