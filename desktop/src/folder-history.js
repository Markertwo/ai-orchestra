'use strict';
// Explicit file snapshots for ordinary folders. No parent repository discovery and no git init.
const fs = require('node:fs'), path = require('node:path'), crypto = require('node:crypto');
const { atomicWrite } = require('./run-store');
const sha = bytes => crypto.createHash('sha256').update(bytes).digest('hex');
const REF = /^folder:([0-9a-f]{64})$/;
class FolderHistory {
  constructor(workspace) { this.workspace = fs.realpathSync.native(workspace); this.directory = path.join(this.workspace, '.orchestra', 'file-history'); }
  manifest() { return require('./analysis-lanes').manifest(this.workspace); }
  file(name) {
    if (!/^(?:format\.json|head\.json|snapshots(?:\/[a-f0-9]{64}\.json)?|blobs(?:\/[a-f0-9]{64})?)$/.test(name)) throw new Error('非法快照元数据路径');
    let at = this.workspace;
    for (const part of ['.orchestra', 'file-history', ...name.split('/')]) {
      at = path.join(at, part);
      if (fs.existsSync(at)) { const st = fs.lstatSync(at); if (st.isSymbolicLink() || (st.isFile() && st.nlink > 1)) throw new Error('文件快照元数据不能使用链接/别名'); }
    }
    return at;
  }
  read(ref) {
    const match = REF.exec(ref || ''); if (!match) throw new Error('不是文件快照引用');
    const bytes = fs.readFileSync(this.file('snapshots/' + match[1] + '.json'));
    if (sha(bytes) !== match[1]) throw new Error('文件快照校验失败');
    const value = JSON.parse(bytes); if (value.kind !== 'filesystem_snapshot') throw new Error('文件快照类型错误'); return value;
  }
  head() { const value = JSON.parse(fs.readFileSync(this.file('head.json'), 'utf8')); this.read(value.head); return value.head; }
  ensure() {
    const parent = path.dirname(this.directory);
    if (fs.existsSync(parent) && fs.lstatSync(parent).isSymbolicLink()) throw new Error('App文件快照目录不能是链接');
    if (fs.existsSync(this.directory) && fs.lstatSync(this.directory).isSymbolicLink()) throw new Error('App文件快照目录不能是链接');
    if (fs.existsSync(this.directory) && !fs.existsSync(this.file('format.json'))) throw new Error('已有同名快照目录无法确认归属，未覆盖');
    if (fs.existsSync(this.file('format.json'))) {
      if (fs.readFileSync(this.file('format.json'), 'utf8') !== '{"format":"orchestra-file-history-v1"}\n') throw new Error('不支持的文件快照格式');
    } else {
      fs.mkdirSync(this.file('snapshots'), { recursive: true }); fs.mkdirSync(this.file('blobs'), { recursive: true });
      fs.writeFileSync(this.file('format.json'), '{"format":"orchestra-file-history-v1"}\n', { flag: 'wx' });
    }
    if (!fs.existsSync(this.file('head.json'))) this.commit('original folder baseline', { allowEmpty: true });
    return { kind: 'filesystem_snapshot', directory: this.directory, head: this.head() };
  }
  commit(subject, { body = '', allowEmpty = false } = {}) {
    const manifest = this.manifest(), parent = fs.existsSync(this.file('head.json')) ? this.head() : null;
    if (parent && this.read(parent).fingerprint === manifest.fingerprint && !allowEmpty) return { committed: false, head: parent };
    for (const [name, hash] of Object.entries(manifest.files)) {
      const bytes = fs.readFileSync(path.join(this.workspace, name)); if (sha(bytes) !== hash) throw new Error('创建文件快照时内容改变，未提交');
      const blob = this.file('blobs/' + hash); if (!fs.existsSync(blob)) fs.writeFileSync(blob, bytes, { flag: 'wx', mode: 0o600 });
      else if (sha(fs.readFileSync(blob)) !== hash) throw new Error('文件快照对象损坏');
    }
    if (this.manifest().fingerprint !== manifest.fingerprint) throw new Error('创建文件快照时出现外来改动，未提交');
    const bytes = Buffer.from(JSON.stringify({ kind: 'filesystem_snapshot', parent, subject, body, at: new Date().toISOString(), nonce: crypto.randomUUID(), ...manifest })), id = sha(bytes), head = 'folder:' + id;
    fs.writeFileSync(this.file('snapshots/' + id + '.json'), bytes, { flag: 'wx', mode: 0o600 });
    atomicWrite(this.file('head.json'), JSON.stringify({ head }) + '\n'); return { committed: true, head };
  }
  snapshot() {
    const head = this.head(), base = this.read(head).files, current = this.manifest().files, sig = {};
    for (const name of new Set([...Object.keys(base), ...Object.keys(current)])) if (base[name] !== current[name]) sig[name] = current[name] ?? 'gone';
    return { kind: 'filesystem_snapshot', head, lines: Object.keys(sig).sort().map(name => `${base[name] ? current[name] ? ' M' : ' D' : '??'} ${name}`), sig };
  }
  changes(base, final) {
    const a = this.read(base).files, b = this.read(final).files;
    return [...new Set([...Object.keys(a), ...Object.keys(b)])].sort().filter(name => a[name] !== b[name]).map(name => ({ path: name, status: !a[name] ? 'A' : !b[name] ? 'D' : 'M' }));
  }
  content(ref, name) {
    const hash = this.read(ref).files[name]; if (!hash) return null;
    const bytes = fs.readFileSync(this.file('blobs/' + hash)); if (sha(bytes) !== hash) throw new Error('文件快照对象校验失败'); return bytes;
  }
  details(base, final) {
    const out = [], seen = new Set(); let at = final;
    while (at && at !== base) {
      if (seen.has(at) || seen.size >= 10000) throw new Error('文件快照历史损坏或过长'); seen.add(at);
      const value = this.read(at); out.push({ sha: at, parents: value.parent ? [value.parent] : [], subject: value.subject, body: value.body }); at = value.parent;
    }
    if (base && at !== base) throw new Error('文件快照不在此前历史中'); return out;
  }
  diff(base, final) {
    return this.changes(base, final).map(({ path: name }) => {
      const a = this.content(base, name), b = this.content(final, name);
      if (a?.includes(0) || b?.includes(0)) return `Binary file ${name}: ${a ? sha(a) : '(absent)'} -> ${b ? sha(b) : '(absent)'}`;
      return `--- ${name} (before)\n+++ ${name} (after)\n` + (a ? a.toString('utf8').split('\n').map(l => '-' + l).join('\n') + '\n' : '') + (b ? b.toString('utf8').split('\n').map(l => '+' + l).join('\n') + '\n' : '');
    }).join('\n');
  }
  restorePaths(ref, names) {
    // Only App-measured files; reject aliases and archive current bytes in a new snapshot before replacing anything.
    const { validArtifactPath } = require('./delivery-evidence');
    const root = fs.realpathSync.native(this.workspace), expected = this.manifest();
    for (const name of names) {
      if (!validArtifactPath(name)) throw new Error('不安全的恢复文件');
      let dir = path.dirname(path.join(root, name));
      while (dir !== root) { if (fs.existsSync(dir) && fs.lstatSync(dir).isSymbolicLink()) throw new Error('恢复路径含链接'); dir = path.dirname(dir); }
      if (fs.existsSync(path.join(root, name)) && !fs.lstatSync(path.join(root, name)).isFile()) throw new Error('恢复目标不是普通文件');
      this.content(ref, name);
    }
    this.commit('preserved before restoring measured files');
    if (this.manifest().fingerprint !== expected.fingerprint) throw new Error('恢复前出现外来改动，未覆盖');
    for (const name of names) {
      const bytes = this.content(ref, name), target = path.join(root, name);
      if (!bytes) { if (fs.existsSync(target)) fs.unlinkSync(target); }
      else { fs.mkdirSync(path.dirname(target), { recursive: true }); const tmp = target + '.orchestra-' + crypto.randomUUID(); fs.writeFileSync(tmp, bytes, { flag: 'wx' }); fs.renameSync(tmp, target); }
    }
  }
}
module.exports = { FolderHistory, isFolderRef: ref => REF.test(ref || '') };
