'use strict';
// Worktrees share refs/index metadata. Use the real commonDir, including across Windows aliases.
const fs = require('node:fs'), path = require('node:path');
const { AsyncLocalStorage } = require('node:async_hooks');
const context = new AsyncLocalStorage(), queues = new Map();
function canonical(file) { const real = fs.realpathSync.native(file); return process.platform === 'win32' ? real.toLowerCase() : real; }
function commonDir(workspace) {
  const own = path.join(workspace, '.git');
  if (!fs.existsSync(own)) return canonical(workspace);
  let dir = own;
  if (fs.statSync(own).isFile()) {
    const match = /^gitdir:\s*(.+)\s*$/i.exec(fs.readFileSync(own, 'utf8').trim());
    if (!match) throw new Error('无法识别工作树的.git文件');
    dir = path.resolve(workspace, match[1]);
  }
  const shared = path.join(dir, 'commondir');
  if (fs.existsSync(shared)) dir = path.resolve(dir, fs.readFileSync(shared, 'utf8').trim());
  return canonical(dir);
}
async function withRepoLock(workspace, operation) {
  const key = commonDir(workspace), owned = context.getStore();
  if (owned?.has(key)) return operation();
  const prior = queues.get(key) || Promise.resolve();
  const result = prior.then(() => context.run(new Set([...(owned || []), key]), operation));
  const tail = result.catch(() => {}); queues.set(key, tail);
  try { return await result; } finally { if (queues.get(key) === tail) queues.delete(key); }
}
module.exports = { commonDir, withRepoLock };
