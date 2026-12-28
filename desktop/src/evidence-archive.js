'use strict';

// Run-local, content-addressed copies of text the application itself can see.
const crypto = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');
const { redactText } = require('./public-content');

const FORMAT = 'orchestra-evidence-v1';
const MAX_BYTES = 64 * 1024 * 1024;
const REF = /^evidence\/sha256\/[a-f0-9]{64}\.utf8$/;

function sha256(bytes) { return crypto.createHash('sha256').update(bytes).digest('hex'); }
function ensureDir(dir) { fs.mkdirSync(dir, { recursive: true }); if (fs.lstatSync(dir).isSymbolicLink()) throw new Error('evidence directory must not be a symbolic link'); }
function writeExclusiveAtomic(file, bytes) {
  const dir = path.dirname(file);
  ensureDir(dir);
  const tmp = path.join(dir, `.tmp-${process.pid}-${crypto.randomBytes(8).toString('hex')}`);
  let fd;
  try {
    fd = fs.openSync(tmp, 'wx', 0o600);
    fs.writeFileSync(fd, bytes);
    fs.fsyncSync(fd);
    fs.closeSync(fd); fd = undefined;
    try { fs.linkSync(tmp, file); }
    catch (e) {
      if (e.code !== 'EEXIST') throw e;
      // The content-addressed name already exists: only accept an identical, regular file.
      const st = fs.lstatSync(file);
      if (!st.isFile() || st.isSymbolicLink() || fs.readFileSync(file).compare(bytes) !== 0) throw new Error('existing evidence blob does not match its content hash');
    }
  } finally {
    if (fd !== undefined) try { fs.closeSync(fd); } catch { /* already closed */ }
    try { fs.unlinkSync(tmp); } catch { /* no temporary file */ }
  }
}

function atomicReplace(file, bytes) {
  const dir = path.dirname(file);
  ensureDir(dir);
  const tmp = path.join(dir, `.tmp-${process.pid}-${crypto.randomBytes(8).toString('hex')}`);
  let fd;
  try {
    fd = fs.openSync(tmp, 'wx', 0o600); fs.writeFileSync(fd, bytes); fs.fsyncSync(fd); fs.closeSync(fd); fd = undefined;
    fs.renameSync(tmp, file);
  } finally {
    if (fd !== undefined) try { fs.closeSync(fd); } catch { /* already closed */ }
    try { fs.unlinkSync(tmp); } catch { /* rename removed it */ }
  }
}

function safeEvidenceRoot(runDir) {
  const root = path.resolve(runDir);
  const evidence = path.join(root, 'evidence');
  if (fs.existsSync(evidence) && fs.lstatSync(evidence).isSymbolicLink()) throw new Error('evidence directory must not be a symbolic link');
  return evidence;
}

function isWithin(root, child) {
  const rel = path.relative(root, child);
  return rel === '' || (rel !== '..' && !rel.startsWith(`..${path.sep}`) && !path.isAbsolute(rel));
}

class EvidenceArchive {
  constructor(runDir, { create = true } = {}) {
    const requested = path.resolve(runDir);
    if (create) fs.mkdirSync(requested, { recursive: true });
    else if (!fs.lstatSync(requested).isDirectory()) throw new Error('Run evidence root is not a directory');
    // Resolve the existing Run directory once. A legitimate runsDir alias/junction is the storage root, not an escape.
    this.runDir = fs.realpathSync.native(requested);
  }

  archive(text, metadata = {}) {
    if (typeof text !== 'string') throw new TypeError('evidence body must be text');
    const bytes = Buffer.from(redactText(text), 'utf8');
    if (bytes.length > MAX_BYTES) throw new Error(`evidence body exceeds ${MAX_BYTES} bytes`);
    const hash = sha256(bytes);
    const ref = `evidence/sha256/${hash}.utf8`;
    const evidence = safeEvidenceRoot(this.runDir);
    const blob = path.join(evidence, 'sha256', `${hash}.utf8`);
    writeExclusiveAtomic(blob, bytes);
    return this.indexSource(hash, bytes.length, metadata);
  }

  sourceIdFor(logicalId) {
    // Existing sources keep their IDs; new IDs do not depend on a machine-specific storage path.
    const file = path.join(safeEvidenceRoot(this.runDir), 'index.json');
    if (fs.existsSync(file)) {
      if (fs.lstatSync(file).isSymbolicLink()) throw new Error('evidence index is not a regular file');
      const prior = JSON.parse(fs.readFileSync(file, 'utf8')).sources?.find(x => x.logicalId === logicalId);
      if (prior) return prior.sourceId;
    }
    return sha256(Buffer.from(JSON.stringify([path.basename(this.runDir), logicalId])));
  }

  indexSource(hash, length, metadata) {
    const evidence = safeEvidenceRoot(this.runDir), ref = 'evidence/sha256/' + hash + '.utf8';
    const logicalId = typeof metadata.logicalId === 'string' ? metadata.logicalId : '';
    if (!logicalId) throw new Error('evidence logicalId is required');
    const at = metadata.at || new Date().toISOString();
    const source = {
      format: FORMAT,
      version: 3,
      logicalId,
      sourceId: this.sourceIdFor(logicalId),
      ref, sha256: hash, bytes: length,
      sourceEvent: String(metadata.sourceEvent || ''), role: String(metadata.role || ''), marker: String(metadata.marker || ''),
      at, ...(metadata.kind ? { kind: String(metadata.kind) } : {}),
    };
    const index = path.join(evidence, 'index.json');
    let entries = [];
    if (fs.existsSync(index)) {
      if (fs.lstatSync(index).isSymbolicLink() || !fs.lstatSync(index).isFile()) throw new Error('evidence index is not a regular file');
      const parsed = JSON.parse(fs.readFileSync(index, 'utf8'));
      if (parsed.format !== FORMAT || !Array.isArray(parsed.sources)) throw new Error('evidence index format is invalid');
      entries = parsed.sources;
    }
    if (Array.isArray(metadata.relatedRefs) && metadata.relatedRefs.length) {
      source.relatedRefs = metadata.relatedRefs.map((item) => {
        if (!item || typeof item !== 'object' || typeof item.sourceId !== 'string' || typeof item.ref !== 'string' || !REF.test(item.ref)) throw new Error('invalid related evidence reference');
        const related = entries.find((candidate) => candidate.sourceId === item.sourceId && candidate.ref === item.ref);
        if (!related) throw new Error(`related evidence source is not indexed: ${item.sourceId}`);
        const checked = this.read(item.ref, { bytes: related.bytes, sha256: related.sha256 });
        if (checked.status !== 'ok') throw new Error(`related evidence body is ${checked.status}: ${item.sourceId}`);
        return { sourceId: item.sourceId, ref: item.ref };
      });
    }
    const prior = entries.find((item) => item.sourceId === source.sourceId);
    if (prior && JSON.stringify([prior.ref, prior.logicalId, prior.sourceEvent, prior.role, prior.marker, prior.kind || '', prior.relatedRefs || []]) !== JSON.stringify([source.ref, source.logicalId, source.sourceEvent, source.role, source.marker, source.kind || '', source.relatedRefs || []])) throw new Error('evidence logicalId was reused for different content or sources');
    if (!prior) {
      entries.push(source);
      atomicReplace(index, Buffer.from(`${JSON.stringify({ format: FORMAT, sources: entries })}\n`, 'utf8'));
    }
    return { format: FORMAT, ref, sha256: hash, bytes: length, sourceId: source.sourceId };
  }

  beginStream(metadata) {
    if (!metadata?.logicalId) throw new Error('evidence logicalId is required');
    const evidence = safeEvidenceRoot(this.runDir), staging = path.join(evidence, 'pending');
    ensureDir(staging);
    const sourceId = this.sourceIdFor(metadata.logicalId);
    const file = path.join(staging, sourceId + '.part');
    let fd = fs.openSync(file, 'wx', 0o600), length = 0, closed = false, failed = false;
    const hash = crypto.createHash('sha256');
    const close = () => { if (fd !== undefined) { fs.closeSync(fd); fd = undefined; } closed = true; };
    return {
      sourceId, logicalId: metadata.logicalId,
      write: text => {
        if (closed) throw new Error('evidence stream is closed');
        try {
        const bytes = Buffer.from(text, 'utf8');
        if (length + bytes.length > MAX_BYTES) throw new Error('public evidence stream exceeds the 64 MiB limit; further dispatch is blocked');
        for (let offset = 0; offset < bytes.length;) { const count = fs.writeSync(fd, bytes, offset, bytes.length - offset); if (!count) throw new Error('short evidence write'); offset += count; }
        fs.fsyncSync(fd); hash.update(bytes); length += bytes.length;
        } catch (err) { failed = true; throw err; }
      },
      end: () => {
        if (failed) { close(); throw new Error('incomplete evidence stream cannot be finalized'); }
        if (closed) throw new Error('evidence stream is closed');
        fs.fsyncSync(fd); close();
        const digest = hash.digest('hex'), shard = path.join(evidence, 'sha256'); ensureDir(shard);
        const dest = path.join(shard, digest + '.utf8');
        try { fs.linkSync(file, dest); }
        catch (e) {
          if (e.code !== 'EEXIST') throw e;
          const st = fs.lstatSync(dest);
          if (!st.isFile() || st.isSymbolicLink() || st.size !== length || sha256(fs.readFileSync(dest)) !== digest) throw new Error('existing evidence blob does not match its content hash');
        }
        const ref = this.indexSource(digest, length, metadata);
        fs.unlinkSync(file); return ref;
      },
      abort: close,
    };
  }

  read(ref, expected = {}) {
    if (ref === null || ref === undefined || ref === '') return { status: 'legacy_missing', text: null };
    if (typeof ref !== 'string' || !REF.test(ref)) throw new Error('invalid evidence reference');
    const hash = ref.slice('evidence/sha256/'.length, -'.utf8'.length);
    const root = safeEvidenceRoot(this.runDir);
    const base = path.resolve(root, ref.slice('evidence/'.length));
    if (!base.startsWith(`${path.resolve(root)}${path.sep}`)) throw new Error('evidence reference escapes run directory');
    const shard = path.dirname(base);
    if (fs.existsSync(shard) && fs.lstatSync(shard).isSymbolicLink()) throw new Error('evidence shard must not be a symbolic link');
    if (fs.existsSync(shard) && !isWithin(this.runDir, fs.realpathSync.native(shard))) throw new Error('evidence parent escapes run directory');
    let st;
    try { st = fs.lstatSync(base); } catch (e) { if (e.code === 'ENOENT') return { status: 'missing', text: null }; throw e; }
    if (st.isSymbolicLink() || !st.isFile()) throw new Error('evidence blob is not a regular file');
    if (st.size > MAX_BYTES || (expected.bytes !== undefined && st.size !== expected.bytes)) throw new Error('evidence byte length mismatch');
    const bytes = fs.readFileSync(base);
    if (sha256(bytes) !== hash || (expected.sha256 && expected.sha256 !== hash)) return { status: 'corrupt', text: null };
    return { status: 'ok', text: bytes.toString('utf8'), bytes: bytes.length, sha256: hash };
  }

  readSource(sourceId) {
    if (typeof sourceId !== 'string' || !/^[a-f0-9]{64}$/.test(sourceId)) return { status: 'missing_source', source: null, text: null };
    const index = path.join(safeEvidenceRoot(this.runDir), 'index.json');
    let parsed;
    try {
      const st = fs.lstatSync(index);
      if (st.isSymbolicLink() || !st.isFile()) throw new Error('evidence index is not a regular file');
      parsed = JSON.parse(fs.readFileSync(index, 'utf8'));
    } catch (e) { if (e.code === 'ENOENT') parsed = { format: FORMAT, sources: [] }; else throw e; }
    if (parsed.format !== FORMAT || !Array.isArray(parsed.sources)) throw new Error('evidence index format is invalid');
    const source = parsed.sources.find((item) => item.sourceId === sourceId);
    if (!source) {
      const pending = path.join(safeEvidenceRoot(this.runDir), 'pending');
      if (fs.existsSync(pending) && fs.lstatSync(pending).isSymbolicLink()) throw new Error('evidence pending directory must not be a symbolic link');
      if (fs.existsSync(path.join(pending, sourceId + '.part'))) return { status: 'incomplete', source: { sourceId }, text: null };
      return { status: 'missing_source', source: null, text: null };
    }
    const body = this.read(source.ref, { bytes: source.bytes, sha256: source.sha256 });
    return { ...body, source };
  }

  nextSequence(logicalPrefix) {
    const index = path.join(safeEvidenceRoot(this.runDir), 'index.json');
    if (!fs.existsSync(index)) return 1;
    if (fs.lstatSync(index).isSymbolicLink() || !fs.lstatSync(index).isFile()) throw new Error('evidence index is not a regular file');
    const parsed = JSON.parse(fs.readFileSync(index, 'utf8'));
    if (parsed.format !== FORMAT || !Array.isArray(parsed.sources)) throw new Error('evidence index format is invalid');
    let maximum = 0;
    for (const source of parsed.sources) {
      const logicalId = String(source.logicalId || '');
      if (!logicalId.startsWith(logicalPrefix)) continue;
      const suffix = logicalId.slice(logicalPrefix.length);
      if (/^\d+$/.test(suffix)) maximum = Math.max(maximum, Number(suffix));
    }
    return maximum + 1;
  }
}

function fingerprint({ workspace, roles = {}, sessions = {} }) {
  const pkgPath = path.resolve(__dirname, '..', 'package.json');
  let pkg = {};
  try { pkg = JSON.parse(fs.readFileSync(pkgPath, 'utf8')); } catch { /* unavailable is represented below */ }
  const files = [
    ['desktop/src/protocol.js', path.resolve(__dirname, 'protocol.js')],
    ['desktop/src/engines.js', path.resolve(__dirname, 'engines.js')],
    ['desktop/src/hooks/event-hook.js', path.resolve(__dirname, 'hooks/event-hook.js')],
    ['desktop/src/hooks/guard.js', path.resolve(__dirname, 'hooks/guard.js')],
    ['desktop/src/hooks/agy-hook.js', path.resolve(__dirname, 'hooks/agy-hook.js')],
    ['.claude/skills/orchestra-iterate/SKILL.md', path.resolve(__dirname, '..', '..', '.claude/skills/orchestra-iterate/SKILL.md')],
  ];
  const sources = files.map(([name, file]) => {
    try { return { name, sha256: sha256(fs.readFileSync(file)), status: 'read' }; }
    catch { return { name, sha256: null, status: 'unavailable' }; }
  });
  const engines = {};
  for (const role of ['lead', 'worker']) {
    const cfg = roles[role] || {};
    const session = sessions[role] || {};
    const capabilities = cfg.expect || session.expect || null;
    // Deliberately only report data already present in the running session/config; never invoke a CLI probe here.
    const hookSnapshot = session.launch && session.launch.hookSnapshot ? { status: 'verified session snapshot', ...JSON.parse(JSON.stringify(session.launch.hookSnapshot)) } : { status: ['claude', 'agy'].includes(cfg.engine || session.engine) ? 'unavailable' : 'not_applicable' };
    const cli = session.launch && session.launch.cli;
    const version = session.version || (cli && cli.version) || null;
    engines[role] = { engine: cfg.engine || session.engine || null, version, versionSource: session.version ? 'existing session metadata' : version ? 'launch probe (--version before the terminal opened)' : 'unavailable; no CLI started', tested: cli ? cli.tested : null, delegationControls: cli ? cli.delegation.controls : null, capabilities: capabilities ? JSON.parse(JSON.stringify(capabilities)) : null, capabilitiesSource: capabilities ? 'existing launch configuration' : 'unavailable', hookSnapshot };
  }
  return {
    format: 'orchestra-runtime-fingerprint-v1', capturedAt: new Date().toISOString(),
    app: { name: pkg.name || null, version: pkg.version || null },
    runtime: { node: process.versions.node || null, electron: process.versions.electron || null, platform: process.platform, arch: process.arch },
    workspace: typeof workspace === 'string' ? path.basename(path.resolve(workspace)) : null,
    engines, sources,
  };
}

module.exports = { EvidenceArchive, fingerprint, FORMAT, MAX_BYTES };
