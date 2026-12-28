'use strict';

// Claude executes hooks by path. Copy the complete, explicitly tracked local dependency set once per terminal session so
// edits to the installed app source cannot change the policy of an already running conversation.
const crypto = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');
const Module = require('node:module');

const FORMAT = 'orchestra-hook-snapshot-v1';
const SOURCE_DIR = path.join(__dirname, 'hooks');
// agy-hook.js (Antigravity CLI) applies the same guard.js rules, so it is copied together with it.
const FILES = Object.freeze({ 'guard.js': [], 'event-hook.js': [], 'agy-hook.js': ['guard.js'] });
const BUILTINS = new Set(Module.builtinModules.flatMap((name) => [name, name.replace(/^node:/, '')]));
const digest = (bytes) => crypto.createHash('sha256').update(bytes).digest('hex');

function atomicWrite(file, bytes) {
  const tmp = `${file}.tmp-${process.pid}-${crypto.randomBytes(8).toString('hex')}`;
  let fd;
  try {
    fd = fs.openSync(tmp, 'wx', 0o600);
    fs.writeFileSync(fd, bytes);
    fs.fsyncSync(fd);
    fs.closeSync(fd); fd = undefined;
    fs.renameSync(tmp, file);
  } finally {
    if (fd !== undefined) try { fs.closeSync(fd); } catch { /* already closed */ }
    try { fs.unlinkSync(tmp); } catch { /* already renamed */ }
  }
}

function dependencies(file, source) {
  const declared = FILES[file];
  if (!declared) throw new Error(`hook dependency is not in the snapshot set: ${file}`);
  const requires = [...source.matchAll(/\brequire\s*\(\s*['"]([^'"]+)['"]\s*\)/g)];
  const stripped = source.replace(/\brequire\s*\(\s*['"][^'"]+['"]\s*\)/g, '');
  if (/\brequire\s*\(/.test(stripped) || /\bimport\s*(?:\(|['"])/.test(stripped)) throw new Error(`hook ${file} has a dynamic or untracked module load`);
  for (const [, name] of requires) {
    if (name.startsWith('node:') || BUILTINS.has(name)) continue;
    if (name.startsWith('.')) {
      const resolved = path.posix.normalize(path.posix.join(path.posix.dirname(file), name.endsWith('.js') ? name : `${name}.js`));
      if (!declared.includes(resolved)) throw new Error(`hook ${file} has an untracked local dependency: ${name}`);
      continue;
    }
    throw new Error(`hook ${file} has an unsupported external dependency: ${name}`);
  }
}

function readSources(sourceDir) {
  const out = {};
  for (const file of Object.keys(FILES)) {
    const full = path.join(sourceDir, file);
    const st = fs.lstatSync(full);
    if (!st.isFile() || st.isSymbolicLink()) throw new Error(`hook source is not a regular file: ${file}`);
    const bytes = fs.readFileSync(full);
    dependencies(file, bytes.toString('utf8'));
    out[file] = { bytes, sha256: digest(bytes) };
  }
  return out;
}

function snapshotInfo(directory, manifest, raw) {
  const hooksDir = path.join(directory, 'hooks');
  return {
    format: manifest.format,
    sessionDir: path.dirname(directory),
    directory,
    manifestPath: path.join(directory, 'manifest.json'),
    manifestSha256: digest(raw),
    files: {
      guard: path.join(hooksDir, 'guard.js'),
      event: path.join(hooksDir, 'event-hook.js'),
      agy: path.join(hooksDir, 'agy-hook.js'),
    },
    hashes: Object.fromEntries(Object.entries(manifest.files).map(([name, item]) => [name, { sha256: item.sha256, sourceSha256: item.sourceSha256, bytes: item.bytes }])),
  };
}

function verifyHookSnapshot(sessionDir) {
  const session = fs.realpathSync.native(path.resolve(sessionDir));
  const directory = path.join(session, 'hook-snapshot');
  const directoryStat = fs.lstatSync(directory);
  if (!directoryStat.isDirectory() || directoryStat.isSymbolicLink()) throw new Error('hook snapshot directory is not a regular directory');
  const manifestPath = path.join(directory, 'manifest.json');
  const manifestStat = fs.lstatSync(manifestPath);
  if (!manifestStat.isFile() || manifestStat.isSymbolicLink()) throw new Error('hook snapshot manifest is not a regular file');
  const raw = fs.readFileSync(manifestPath);
  const manifest = JSON.parse(raw.toString('utf8'));
  if (manifest.format !== FORMAT || !manifest.files || JSON.stringify(manifest.dependencies) !== JSON.stringify(FILES) || Object.keys(manifest.files).sort().join('|') !== Object.keys(FILES).sort().join('|')) throw new Error('hook snapshot manifest is invalid');
  const root = fs.realpathSync.native(directory);
  const hooksDir = path.join(directory, 'hooks');
  const hooksStat = fs.lstatSync(hooksDir);
  if (!hooksStat.isDirectory() || hooksStat.isSymbolicLink()) throw new Error('hook snapshot files directory is not a regular directory');
  for (const name of Object.keys(FILES)) {
    const file = path.join(directory, 'hooks', name);
    const stat = fs.lstatSync(file);
    const realFile = fs.realpathSync.native(file);
    const rel = path.relative(root, realFile);
    if (!stat.isFile() || stat.isSymbolicLink() || rel === '' || rel === '..' || rel.startsWith(`..${path.sep}`) || path.isAbsolute(rel)) throw new Error(`hook snapshot file is not a regular child: ${name}`);
    const bytes = fs.readFileSync(file);
    if (bytes.length !== manifest.files[name].bytes || digest(bytes) !== manifest.files[name].sha256) throw new Error(`hook snapshot hash mismatch: ${name}`);
  }
  return snapshotInfo(directory, manifest, raw);
}

function createHookSnapshot(sessionDir, { sourceDir = SOURCE_DIR } = {}) {
  const session = path.resolve(sessionDir);
  fs.mkdirSync(session, { recursive: true });
  const canonicalSession = fs.realpathSync.native(session);
  const directory = path.join(canonicalSession, 'hook-snapshot');
  let exists = false;
  try { fs.lstatSync(directory); exists = true; } catch (e) { if (e.code !== 'ENOENT') throw e; }
  if (exists) return verifyHookSnapshot(canonicalSession);
  const sources = readSources(sourceDir);
  fs.mkdirSync(path.join(directory, 'hooks'), { recursive: true });
  const files = {};
  for (const [name, source] of Object.entries(sources)) {
    const dest = path.join(directory, 'hooks', name);
    atomicWrite(dest, source.bytes);
    files[name] = { sha256: source.sha256, sourceSha256: source.sha256, bytes: source.bytes.length };
  }
  const manifest = { format: FORMAT, dependencies: FILES, files };
  const raw = Buffer.from(`${JSON.stringify(manifest, null, 2)}\n`, 'utf8');
  atomicWrite(path.join(directory, 'manifest.json'), raw);
  return verifyHookSnapshot(canonicalSession);
}

module.exports = { createHookSnapshot, verifyHookSnapshot, FORMAT, FILES };
