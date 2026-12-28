'use strict';
// Include only exact declared artifact files; scratch directories are never traversed.
const fs = require('node:fs');
const path = require('node:path');
const { validArtifactPath, contentHash } = require('./delivery-evidence');

function exactArtifactNames(names) {
  return [...new Set(names)].map(name => {
    if (!validArtifactPath(name)) throw new Error('不安全的显式 lane 产物路径');
    const canonical = name.replaceAll('\\', '/');
    if (canonical !== path.posix.normalize(canonical) || canonical.endsWith('/')) {
      throw new Error('lane 产物必须是精确文件路径');
    }
    return canonical;
  }).sort();
}

function exactArtifact(workspace, name) {
  let at = workspace;
  for (const part of name.split('/')) {
    at = path.join(at, part);
    if (!fs.existsSync(at)) continue;
    const stat = fs.lstatSync(at);
    if (stat.isSymbolicLink() || (stat.isFile() && stat.nlink > 1)) {
      throw new Error('lane 显式产物拒绝符号链接、junction 或硬链接');
    }
  }
  const hash = contentHash(workspace, name);
  return hash === null ? null : { hash, bytes: fs.statSync(path.join(workspace, name)).size };
}

module.exports = { exactArtifactNames, exactArtifact };
