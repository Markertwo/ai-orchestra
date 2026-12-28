'use strict';
// Explicit read-only data copies; never initialize Git or move the original W1 session.
const fs = require('node:fs'), path = require('node:path'), crypto = require('node:crypto');
const { validArtifactPath, contentHash } = require('./delivery-evidence');
const { exactArtifactNames, exactArtifact } = require('./lane-artifacts');
const sha = value => crypto.createHash('sha256').update(value).digest('hex');
// Folders a plain (non-Git) folder's snapshots, baseline and undo never walk: App state, dependencies and the environments and
// caches tools regenerate (a Worker's `python -m venv .venv` once put 900 library files into a run's changes).
const SNAPSHOT_SKIP = new Set(['.git', '.orchestra', '.tmp', 'node_modules', '.venv', 'venv', '__pycache__', '.pytest_cache', '.mypy_cache', '.ruff_cache', '.tox']);
const skipped = name => SNAPSHOT_SKIP.has(String(name).toLowerCase());
function manifest(workspace, artifactPaths = []) {
  const files = {}, omitted = [], pending = ['']; let bytes = 0, count = 0;
  while (pending.length) {
    const dir = pending.pop();
    for (const entry of fs.readdirSync(path.join(workspace, dir), { withFileTypes: true })) {
      if (skipped(entry.name)) continue;
      const relative = path.posix.join(dir, entry.name), full = path.join(workspace, relative);
      if (!validArtifactPath(relative) || /^(?:\.env(?:\..*)?|\.npmrc|\.pypirc|\.netrc)$/i.test(entry.name) || /\.(?:pem|key)$/i.test(entry.name)) { omitted.push(relative); continue; }
      if (entry.isSymbolicLink()) throw new Error('只读分析副本拒绝symlink/junction，请缩小到普通目录');
      if (entry.isDirectory()) pending.push(relative);
      else if (entry.isFile()) {
        bytes += fs.statSync(full).size;
        if (count >= 10000 || bytes > 256 * 1024 * 1024) throw Object.assign(new Error('只读分析副本超过10000文件或256MiB，请缩小范围'), { code: 'tree_too_large' });
        files[relative] = contentHash(workspace, relative); count++;
      }
    }
  }
  const declaredArtifacts = exactArtifactNames(artifactPaths);
  for (const name of declaredArtifacts) {
    const artifact = exactArtifact(workspace, name);
    if (!artifact) continue;
    if (!Object.hasOwn(files, name)) bytes += artifact.bytes;
    files[name] = artifact.hash;
  }
  if (Object.keys(files).length > 10000 || bytes > 256 * 1024 * 1024) throw Object.assign(new Error('lane 显式产物超过清单上限'), { code: 'tree_too_large' });
  const sorted = Object.fromEntries(Object.entries(files).sort(([a], [b]) => a.localeCompare(b)));
  return { files: sorted, declaredArtifacts, omitted: omitted.sort(), bytes, fingerprint: sha(JSON.stringify(sorted)) };
}
function createAnalysisCopy(workspace, destination, baseline = manifest(workspace)) {
  fs.mkdirSync(destination, { recursive: true });
  if (fs.readdirSync(destination).length) throw new Error('分析副本目标必须为空，不能覆盖现有文件');
  for (const relative of Object.keys(baseline.files)) {
    const target = path.join(destination, relative); fs.mkdirSync(path.dirname(target), { recursive: true });
    fs.copyFileSync(path.join(workspace, relative), target, fs.constants.COPYFILE_EXCL);
  }
  // both trees measured again: a source file that changed while it was copied fails here
  const source = manifest(workspace, baseline.declaredArtifacts);
  const copied = manifest(destination, baseline.declaredArtifacts);
  if (source.fingerprint !== baseline.fingerprint || copied.fingerprint !== baseline.fingerprint) {
    throw new Error('分析基线改变，未派发');
  }
  return { kind: 'analysis_copy', workspace: destination, baseline };
}
module.exports = { manifest, createAnalysisCopy, skipped };
