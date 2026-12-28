'use strict';
// One owned, external directory for each verification process tree.
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const REPOSITORY = path.resolve(__dirname, '../..');
const LIMIT = 3 * 1024 ** 3;
const MARKER = '.orchestra-test.json';
const within = (parent, child) => {
  const relative = path.relative(parent, child);
  return relative === '' || (!relative.startsWith('..') && !path.isAbsolute(relative));
};

function resolvedExisting(file) {
  const absolute = path.resolve(file);
  if (fs.existsSync(absolute)) return fs.realpathSync.native(absolute);
  return path.join(resolvedExisting(path.dirname(absolute)), path.basename(absolute));
}

function assertExternal(file) {
  const resolved = resolvedExisting(file);
  if (within(fs.realpathSync.native(REPOSITORY), resolved)) {
    throw new Error('Test fixtures inside the source repository are forbidden: ' + resolved);
  }
  return resolved;
}

function bytesIn(directory) {
  if (!fs.existsSync(directory)) return 0;
  const stat = fs.lstatSync(directory);
  if (stat.isSymbolicLink()) return 0;
  if (!stat.isDirectory()) return stat.size;
  return fs.readdirSync(directory).reduce((sum, name) => sum + bytesIn(path.join(directory, name)), 0);
}

function enforceQuota(base, limit = LIMIT) {
  let bytes = bytesIn(base);
  if (bytes <= limit) return bytes;
  const passed = fs.readdirSync(base).flatMap(name => {
    const directory = path.join(base, name);
    try {
      const metadata = JSON.parse(fs.readFileSync(path.join(directory, MARKER), 'utf8'));
      return metadata.status === 'passed' ? [{ directory, at: metadata.finishedAt }] : [];
    } catch { return []; }
  }).sort((a, b) => a.at.localeCompare(b.at));
  for (const item of passed) {
    assertExternal(item.directory);
    if (!within(base, item.directory)) throw new Error('Unsafe quota cleanup path');
    fs.rmSync(item.directory, { recursive: true, force: true });
    bytes = bytesIn(base);
    if (bytes <= limit) return bytes;
  }
  throw new Error(`External test storage exceeds 3GB (${bytes} bytes); failed evidence was preserved`);
}

function createSandbox(task = 'test') {
  const base = assertExternal(process.env.ORCH_TEST_BASE || path.join(os.tmpdir(), 'ai-orchestra-test'));
  process.env.ORCH_TEST_BASE = base;
  fs.mkdirSync(base, { recursive: true });
  enforceQuota(base);
  const safeTask = String(task).replace(/[^a-zA-Z0-9-]/g, '-');
  const directory = fs.mkdtempSync(path.join(base, `${safeTask}-${process.pid}-`));
  const metadata = { task, pid: process.pid, status: 'running', startedAt: new Date().toISOString() };
  fs.writeFileSync(path.join(directory, MARKER), JSON.stringify(metadata));
  return {
    directory,
    finish(passed) {
      metadata.status = passed ? 'passed' : 'failed';
      metadata.finishedAt = new Date().toISOString();
      fs.writeFileSync(path.join(directory, MARKER), JSON.stringify(metadata));
      if (passed) fs.rmSync(directory, { recursive: true, force: true, maxRetries: 8, retryDelay: 250 });
      enforceQuota(base);
    },
  };
}

let owned;
function root() {
  if (process.env.ORCH_TEST_SANDBOX_ROOT) return assertExternal(process.env.ORCH_TEST_SANDBOX_ROOT);
  owned = createSandbox(process.env.ORCH_ACCEPTANCE_TASK || 'test');
  process.env.ORCH_TEST_SANDBOX_ROOT = owned.directory;
  for (const key of ['TEMP', 'TMP', 'TMPDIR']) process.env[key] = owned.directory;
  process.on('exit', code => owned.finish(code === 0));
  return owned.directory;
}

function fixturePath(...parts) {
  const directory = assertExternal(path.join(root(), ...parts));
  fs.mkdirSync(directory, { recursive: true });
  return directory;
}

module.exports = { root, fixturePath, createSandbox, assertExternal, enforceQuota, bytesIn, LIMIT };
if (process.env.ORCH_TEST_PRELOAD === '1') root();
