'use strict';
const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const { execFile } = require('node:child_process');
const { promisify } = require('node:util');
const execute = promisify(execFile);
const sha = value => crypto.createHash('sha256').update(value).digest('hex');
const within = (root, file) => {
  const relative = path.relative(root, file);
  return relative === '' || (!relative.startsWith('..' + path.sep) && relative !== '..' && !path.isAbsolute(relative));
};
function canonicalFuture(file) {
  let current = path.resolve(file);
  const missing = [];
  while (!fs.existsSync(current)) {
    const parent = path.dirname(current);
    if (parent === current) throw new Error('无法解析自开发目录');
    missing.unshift(path.basename(current));
    current = parent;
  }
  return path.join(fs.realpathSync.native(current), ...missing);
}
async function git(directory, args) {
  const result = await execute('git', args, { cwd: directory, windowsHide: true, maxBuffer: 32 * 1024 * 1024 });
  return result.stdout.trim();
}
function inventory(directory, { dependencies = false, gitMetadata = false } = {}) {
  const files = [];
  const pending = [directory];
  while (pending.length) {
    const current = pending.pop();
    for (const item of fs.readdirSync(current, { withFileTypes: true })) {
      if ((!gitMetadata && item.name === '.git') || (!dependencies && item.name === 'node_modules')) continue;
      const file = path.join(current, item.name);
      const stat = fs.lstatSync(file);
      if (stat.isSymbolicLink() || (!stat.isDirectory() && !stat.isFile()) || (stat.isFile() && stat.nlink > 1)) {
        throw new Error('自开发快照含有目录别名、共享硬链接或特殊文件');
      }
      if (stat.isDirectory()) pending.push(file);
      else files.push({ file: path.relative(directory, file).replaceAll(path.sep, '/'), bytes: stat.size,
        sha256: sha(fs.readFileSync(file)) });
    }
  }
  files.sort((a, b) => a.file.localeCompare(b.file));
  return { files, bytes: files.reduce((total, item) => total + item.bytes, 0), sha256: sha(JSON.stringify(files)) };
}
function verifyInventory(directory, expected) {
  const actual = inventory(directory, { dependencies: true, gitMetadata: true });
  if (actual.sha256 !== expected.sha256) throw new Error('稳定控制器、检查器、hook 或依赖已变化，拒绝继续');
  return actual.sha256;
}
async function copyProgram(source, target) {
  const scopes = ['desktop/src', 'desktop/scripts', 'desktop/test', 'desktop/assets', 'desktop/package.json',
    'desktop/package-lock.json', '.claude', '.agents', '.codex', 'skills/orchestra-iterate', 'package.json', '.gitignore'];
  const listed = await execute('git', ['ls-files', '-z', '--cached', '--others', '--exclude-standard', '--', ...scopes], {
    cwd: source, windowsHide: true, maxBuffer: 32 * 1024 * 1024,
  });
  const names = listed.stdout.split('\0').filter(Boolean);
  if (!names.includes('desktop/src/terminal-manager.js')) throw new Error('当前 App 源码不完整');
  fs.mkdirSync(target);
  for (const name of names) {
    const original = path.resolve(source, name);
    const destination = path.resolve(target, name);
    if (!within(source, original) || !within(target, destination)) throw new Error('自开发文件越界');
    if (!fs.lstatSync(original).isFile() || fs.lstatSync(original).isSymbolicLink()) throw new Error('源码别名不可用于快照');
    fs.mkdirSync(path.dirname(destination), { recursive: true });
    fs.copyFileSync(original, destination, fs.constants.COPYFILE_EXCL);
  }
  await fs.promises.cp(path.join(source, 'desktop/node_modules'), path.join(target, 'desktop/node_modules'), {
    recursive: true, errorOnExist: true, force: false,
    filter: file => {
      if (fs.lstatSync(file).isSymbolicLink()) throw new Error('依赖别名不可用于稳定快照');
      return true;
    },
  });
  await git(target, ['init', '-b', 'main']);
  await git(target, ['-c', 'user.name=Orchestra Snapshot', '-c', 'user.email=snapshot@localhost', 'add', '--all']);
  await git(target, ['-c', 'user.name=Orchestra Snapshot', '-c', 'user.email=snapshot@localhost', 'commit', '-m', 'Isolated App snapshot']);
  return { commit: await git(target, ['rev-parse', 'HEAD']),
    inventory: inventory(target, { dependencies: true, gitMetadata: true }) };
}
async function assertIndependentCandidate(candidate, controller, source) {
  const paths = [candidate, controller, source].map(file => fs.realpathSync.native(file));
  if (paths.some((left, index) => paths.some((right, other) => index !== other && within(left, right)))) {
    throw new Error('候选与稳定控制器必须使用互不重叠的目录');
  }
  const metadata = fs.lstatSync(path.join(candidate, '.git'));
  if (!metadata.isDirectory() || metadata.isSymbolicLink()) throw new Error('候选必须使用独立 Git 元数据');
  const common = await git(candidate, ['rev-parse', '--path-format=absolute', '--git-common-dir']);
  if (fs.realpathSync.native(common) !== fs.realpathSync.native(path.join(candidate, '.git'))) {
    throw new Error('候选不能共享 Git 元数据');
  }
  if (fs.existsSync(path.join(candidate, '.git/objects/info/alternates'))) throw new Error('候选不能共享 Git 对象');
  inventory(candidate, { dependencies: true });
  return paths[0];
}
module.exports = { copyProgram, inventory, verifyInventory, assertIndependentCandidate, git, sha, within, canonicalFuture };

