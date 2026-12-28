'use strict';
const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const digest = bytes => crypto.createHash('sha256').update(bytes).digest('hex');
function hashTree(directory, includeGit) {
  const pending = [directory];
  const files = [];
  while (pending.length) {
    const current = pending.pop();
    for (const entry of fs.readdirSync(current, { withFileTypes: true })) {
      if (!includeGit && entry.name === '.git') continue;
      const file = path.join(current, entry.name);
      const stat = fs.lstatSync(file);
      if (stat.isSymbolicLink() || (stat.isFile() && stat.nlink > 1)) throw new Error('启动树存在别名或共享文件');
      if (stat.isDirectory()) pending.push(file);
      else if (stat.isFile()) files.push({ file: path.relative(directory, file).replaceAll(path.sep, '/'),
        bytes: stat.size, sha256: digest(fs.readFileSync(file)) });
      else throw new Error('启动树存在特殊文件');
    }
  }
  files.sort((a, b) => a.file.localeCompare(b.file));
  return digest(JSON.stringify(files));
}
if (require.main === module) {
  try {
    const [controller, candidate, controllerHash, candidateHash, kind] = process.argv.slice(2);
    if (hashTree(controller, true) !== controllerHash) throw new Error('稳定控制器已变化');
    if (kind === 'candidate' && hashTree(candidate, false) !== candidateHash) throw new Error('候选已变化，请重新核验');
    console.log('Program, checker, hooks and dependency hashes match the qualified receipt.');
  } catch (error) { console.error(error.message); process.exitCode = 1; }
}
module.exports = { hashTree };
