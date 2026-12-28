'use strict';
const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const root = path.resolve(__dirname, '../..');
const source = 'skills/orchestra-iterate/SKILL.md';
const entries = ['.claude/skills/orchestra-iterate/SKILL.md', '.agents/skills/orchestra-iterate/SKILL.md'];
const sha = bytes => crypto.createHash('sha256').update(bytes).digest('hex');
function assertPath(file) {
  const parts = path.relative(root, file).split(path.sep);
  if (parts.includes('..') || path.isAbsolute(path.relative(root, file))) throw new Error('Skill path leaves repository');
  let cursor = root;
  for (const part of parts) {
    cursor = path.join(cursor, part);
    if (fs.existsSync(cursor) && fs.lstatSync(cursor).isSymbolicLink()) throw new Error('Skill path uses a link: ' + cursor);
  }
  if (fs.existsSync(file) && fs.statSync(file).nlink !== 1) throw new Error('Skill file shares a hard link: ' + file);
}
function regularFile(file) {
  assertPath(file);
  if (!fs.statSync(file).isFile()) throw new Error('Skill is not a file: ' + file);
  return fs.readFileSync(file);
}
function sync(write = false) {
  const bytes = regularFile(path.join(root, source));
  const result = { source, sha256: sha(bytes), bytes: bytes.length, entries: [], discovery: '未加载 / not loaded' };
  for (const entry of entries) {
    const file = path.join(root, entry);
    if (write) {
      assertPath(file);
      const parent = path.dirname(file);
      fs.mkdirSync(parent, { recursive: true });
      fs.writeFileSync(file, bytes);
    }
    const actual = regularFile(file);
    if (!bytes.equals(actual)) throw new Error('Generated Skill drift: ' + entry);
    result.entries.push({ path: entry, sha256: sha(actual), bytes: actual.length, regularCopy: true });
  }
  return result;
}
if (require.main === module) {
  if (!['--check', '--write'].includes(process.argv[2])) throw new Error('Use --check or --write');
  console.log(JSON.stringify(sync(process.argv[2] === '--write'), null, 2));
}
module.exports = { sync };
