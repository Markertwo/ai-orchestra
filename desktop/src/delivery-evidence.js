'use strict';
// Content measured from the live delivery tree, including explicitly declared non-code/ignored artifacts.
const crypto = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');
const gitops = require('./gitops');
const { AUTH_PATH } = require('./public-content');
const sha = value => crypto.createHash('sha256').update(value).digest('hex');
const inside = (root, file) => { const rel = path.relative(root, file); return rel === '' || (rel !== '..' && !rel.startsWith('..' + path.sep) && !path.isAbsolute(rel)); };

function validArtifactPath(name) {
  return typeof name === 'string' && name.length > 0 && name.length <= 1000 && !/[\0\r\n*?]/.test(name) && !path.isAbsolute(name) && !/^[A-Za-z]:/.test(name)
    && !name.split(/[\\/]/).some(part => part === '..' || ['.git', '.orchestra'].includes(part.toLowerCase())) && !AUTH_PATH.test(name);
}

function contentHash(workspace, name) {
  if (!validArtifactPath(name)) throw new Error('unsafe or non-file artifact path: ' + name);
  const root = fs.realpathSync.native(workspace), file = path.resolve(root, name);
  if (!inside(root, file)) throw new Error('artifact escapes workspace');
  let stat;
  try { stat = fs.lstatSync(file); } catch (e) { if (e.code === 'ENOENT' || e.code === 'ENOTDIR') return null; throw e; }
  if (!inside(root, fs.realpathSync.native(file))) throw new Error('artifact alias escapes workspace');
  if (stat.isSymbolicLink()) stat = fs.statSync(file);
  if (!stat.isFile()) return null;
  const fd = fs.openSync(file, 'r'), hash = crypto.createHash('sha256'), buffer = Buffer.allocUnsafe(64 * 1024);
  try { for (;;) { const n = fs.readSync(fd, buffer); if (!n) break; hash.update(buffer.subarray(0, n)); } }
  finally { fs.closeSync(fd); }
  return hash.digest('hex');
}

function artifactManifest(workspace, names = []) {
  if (names.length > 10000) throw new Error('artifact manifest exceeds 10000 paths; narrow the requested evidence explicitly');
  const files = {}, missing = [];
  for (const name of [...new Set(names)].sort()) {
    const hash = contentHash(workspace, name);
    if (hash === null) missing.push(name); else files[name] = hash;
  }
  return { files, missing };
}

async function captureTree(workspace, artifactPaths = []) {
  const snap = await gitops.snapshot(workspace), changed = {};
  for (const name of Object.keys(snap.sig).sort()) {
    // Nested repository markers are directories; their HEAD plus their individual dirty children are in the snapshot.
    changed[name] = name.endsWith('/') ? snap.sig[name] : contentHash(workspace, name);
  }
  const artifacts = artifactManifest(workspace, artifactPaths);
  return { head: snap.head, fingerprint: sha(JSON.stringify({ head: snap.head, changed, artifacts })), artifacts, changed };
}

function progressSignature(result) {
  const text = String(result.full ?? result.output ?? '').replace(/\d+(\.\d+)?\s*(ms|s|sec|seconds)\b/gi, '').replace(/\s+/g, ' ').trim();
  // A complete streamed output may exceed the bounded in-memory preview; its full hash remains an App fact.
  return sha(JSON.stringify([result.ok, text, result.outputEvidence?.bytes > 5 * 1024 * 1024 ? result.outputEvidence.sha256 : null]));
}

module.exports = { validArtifactPath, contentHash, artifactManifest, captureTree, progressSignature };
