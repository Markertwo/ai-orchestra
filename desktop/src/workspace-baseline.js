'use strict';
const fs = require('node:fs'), path = require('node:path'), crypto = require('node:crypto');
const gitops = require('./gitops');
const { skipped } = require('./analysis-lanes');
const { captureTree, contentHash, validArtifactPath } = require('./delivery-evidence');
async function captureBaseline(workspace) {
  if (gitops.isRepoDir(workspace) && (await gitops.git(workspace, ['rev-parse', '--verify', 'HEAD'])).code === 0) {
    return { ...(await captureTree(workspace)), kind: 'original_workspace', capturedAt: new Date().toISOString() };
  }
  // every file of a plain folder is read and hashed: in the tree thread, not the App's main thread (see tree-worker.js)
  return require('./tree-worker').baseline(workspace);
}
function folderBaseline(workspace) {
  const changed = {}, omitted = [], pending = [''];
  while (pending.length) {
    const relative = pending.pop();
    for (const e of fs.readdirSync(path.join(workspace, relative), { withFileTypes: true })) {
      if (skipped(e.name)) continue;
      const file = path.posix.join(relative, e.name);
      if (!validArtifactPath(file)) { omitted.push(file); continue; }
      if (e.isDirectory()) pending.push(file);
      else {
        if (Object.keys(changed).length >= 10000) throw new Error('初始工作区基线超过 10000 个文件，请缩小工作目录。');
        changed[file] = contentHash(workspace, file);
      }
    }
  }
  return { head: null, changed, omitted, artifacts: { files: {}, missing: [] }, fingerprint: crypto.createHash('sha256').update(JSON.stringify(changed)).digest('hex'), kind: 'original_workspace', capturedAt: new Date().toISOString() };
}
module.exports = { captureBaseline, folderBaseline };
