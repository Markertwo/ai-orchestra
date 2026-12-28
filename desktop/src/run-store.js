'use strict';
// The on-disk boundary of a desktop run. Keep recovery and format changes out of the coordinator.
const fs = require('node:fs');
const path = require('node:path');
const { migrateModel } = require('./run-model');

// 5: writable lane integration/review checkpoints and non-Git file snapshot references; older coordinators must refuse replay.
// Older states retain fields and get an additive model on reading (migrateModel).
const STATE_VERSION = 5;
const STATE_FILE = 'state.json';
const MAX_STATE_BYTES = 16 * 1024 * 1024;
const ID_PATTERN = /^[A-Za-z0-9_-]{1,64}$/;

function atomicWrite(file, data) {
  const tmp = file + '.tmp';
  let fd;
  try {
    fd = fs.openSync(tmp, 'w', 0o600);
    fs.writeFileSync(fd, data, 'utf8');
    fs.fsyncSync(fd);
  } finally { if (fd !== undefined) fs.closeSync(fd); }
  // Never delete the destination to make a rename succeed: the previous checkpoint must survive a failed replacement.
  fs.renameSync(tmp, file);
  if (process.platform !== 'win32') {
    let dir;
    try { dir = fs.openSync(path.dirname(file), 'r'); fs.fsyncSync(dir); } catch { /* some filesystems cannot sync a directory */ }
    finally { if (dir !== undefined) fs.closeSync(dir); }
  }
}

function parseState(file, id) {
  if (fs.statSync(file).size > MAX_STATE_BYTES) throw new Error('state is too large');
  const state = JSON.parse(fs.readFileSync(file, 'utf8'));
  if (!state || typeof state !== 'object' || Array.isArray(state)) throw new Error('state must be an object');
  const version = state.v === undefined ? 1 : state.v;
  if (!Number.isInteger(version) || version < 1) throw new Error('invalid state version');
  if (version > STATE_VERSION) throw Object.assign(new Error(`state version ${version} requires a newer app`), { code: 'STATE_VERSION_NEWER' });
  if (state.runId && state.runId !== id) throw new Error('state belongs to another run');
  if (state.config && (typeof state.config !== 'object' || Array.isArray(state.config))) throw new Error('invalid state configuration');
  if (state.verifyRuns !== undefined && !Array.isArray(state.verifyRuns)) throw new Error('invalid verification history');
  state.v = STATE_VERSION;
  state.runId = id;
  // Additive migration: never erase fields written by a previous release.
  if (state.config) {
    state.config.verifyChecks ??= [];
    state.config.verifyTimeoutMs ??= 300000;
  }
  state.model = migrateModel(state, version);
  return state;
}

function logTail(dir, bytes = 256 * 1024) {
  let fd;
  try {
    fd = fs.openSync(path.join(dir, 'log.jsonl'), 'r');
    const size = fs.fstatSync(fd).size;
    const start = Math.max(0, size - bytes);
    const buf = Buffer.alloc(Math.min(size, bytes));
    fs.readSync(fd, buf, 0, buf.length, start);
    const lines = buf.toString('utf8').split('\n');
    if (start) lines.shift();
    return lines.flatMap((line) => {
      try { const e = JSON.parse(line); return e && typeof e === 'object' && !Array.isArray(e) && typeof e.type === 'string' ? [e] : []; } catch { return []; }
    });
  } catch { return []; } finally { if (fd !== undefined) fs.closeSync(fd); }
}

// A delivery report can occupy more than the normal tail window. Expand only when it hides every complete event.
// Otherwise reopening after a crash between the report and finish receipt could restart sequence numbers at 1.
function journalTail(dir) {
  let size;
  try { size = fs.statSync(path.join(dir, 'log.jsonl')).size; } catch { return []; }
  let bytes = 256 * 1024;
  for (;;) {
    const events = logTail(dir, bytes);
    if (events.length || bytes >= size) return events;
    if (bytes >= MAX_STATE_BYTES) throw new Error('journal tail is too large to recover safely');
    bytes *= 2;
  }
}

// opts.tail: also return the journal tail already read for the finish receipt, so callers need not read the log again.
function inspectState(dir, opts = {}) {
  const id = path.basename(dir);
  if (!ID_PATTERN.test(id)) return { state: null, error: 'invalid run id', source: null };
  let originalError;
  let missing = true;
  for (const source of [STATE_FILE, STATE_FILE + '.bak']) {
    try {
      const state = parseState(path.join(dir, source), id);
      // A backup may predate the final checkpoint. A durable finish receipt must never be replayed as a new task.
      const tail = journalTail(dir), finished = tail.findLast((e) => e.type === 'run_finished');
      if (finished && state.status === 'running') {
        state.status = 'finished';
        state.outcome = { status: finished.status, text: finished.outcome || '' };
      }
      return { state, source, error: null, recovered: source !== STATE_FILE, warning: originalError || null, ...(opts.tail ? { tail } : {}) };
    } catch (e) {
      if (e.code !== 'ENOENT') missing = false;
      // Opening a future format with an older app must fail closed, even if an older backup exists.
      if (e.code === 'STATE_VERSION_NEWER') return { state: null, source: null, error: e.message, code: e.code };
      originalError ||= e.message;
    }
  }
  return { state: null, source: null, error: originalError, missing };
}

function readRunState(runsDir, id) {
  if (typeof id !== 'string' || !ID_PATTERN.test(id)) return null;
  const result = inspectState(path.join(runsDir, id));
  if (result.state && result.recovered) Object.defineProperty(result.state, '_recovery', { value: { source: result.source }, enumerable: false });
  return result.state;
}

function writeRunState(dir, state) {
  const file = path.join(dir, STATE_FILE);
  const data = JSON.stringify({ ...state, v: STATE_VERSION }, null, 1);
  if (Buffer.byteLength(data) > MAX_STATE_BYTES) throw new Error('state is too large');
  // Only a valid checkpoint can replace the known-good backup. A corrupt primary is kept out of the recovery chain.
  let previous = null;
  try { parseState(file, path.basename(dir)); previous = fs.readFileSync(file, 'utf8'); } catch (e) {
    if (e.code === 'STATE_VERSION_NEWER') throw e;
  }
  if (previous !== null) atomicWrite(file + '.bak', previous);
  atomicWrite(file, data);
}

// Crash during append can leave half a JSON record. Repair only that tail; never skip or rewrite complete records.
function repairTail(fd) {
  const size = fs.fstatSync(fd).size;
  if (!size) return;
  let end = size;
  const chunks = [];
  while (end > 0) {
    const n = Math.min(end, 65536), start = end - n;
    const buf = Buffer.alloc(n);
    fs.readSync(fd, buf, 0, n, start);
    const newline = buf.lastIndexOf(10);
    if (newline >= 0) {
      if (start + newline === size - 1) return;
      chunks.unshift(buf.subarray(newline + 1));
      const tail = Buffer.concat(chunks).toString('utf8');
      let complete = false;
      try { JSON.parse(tail); complete = true; } catch { /* torn JSON */ }
      if (complete) fs.writeSync(fd, Buffer.from('\n'), 0, 1, size);
      else fs.ftruncateSync(fd, start + newline + 1);
      return;
    }
    chunks.unshift(buf); end = start;
  }
  let complete = false;
  try { JSON.parse(Buffer.concat(chunks).toString('utf8')); complete = true; } catch { /* torn JSON */ }
  if (complete) fs.writeSync(fd, Buffer.from('\n'), 0, 1, size);
  else fs.ftruncateSync(fd, 0);
}

class RunStore {
  constructor(dir) {
    this.dir = dir;
    this.file = path.join(dir, 'log.jsonl');
    this.lastSeq = Math.max(0, ...journalTail(dir).map((e) => Number.isSafeInteger(e.seq) && e.seq > 0 ? e.seq : 0));
    this.repaired = false;
  }
  append(event) {
    if (!Number.isSafeInteger(event.seq) || event.seq <= this.lastSeq) throw new Error('event sequence must increase');
    // Windows append-only handles cannot truncate a torn record. Use an explicit end offset with a read/write handle.
    let fd;
    try { fd = fs.openSync(this.file, 'r+'); } catch (e) {
      if (e.code !== 'ENOENT') throw e;
      fd = fs.openSync(this.file, 'wx+', 0o600);
    }
    let before;
    try {
      if (!this.repaired) { repairTail(fd); this.repaired = true; }
      before = fs.fstatSync(fd).size;
      const record = Buffer.from(JSON.stringify(event) + '\n');
      let written = 0;
      while (written < record.length) {
        const n = fs.writeSync(fd, record, written, record.length - written, before + written);
        if (!n) throw new Error('event append made no progress');
        written += n;
      }
      if (['run_started', 'run_resumed', 'run_finished'].includes(event.type)) fs.fsyncSync(fd);
      this.lastSeq = event.seq;
    } catch (e) {
      this.repaired = false;
      if (before !== undefined) { try { fs.ftruncateSync(fd, before); } catch { /* still reported as a failed journal */ } }
      throw e;
    } finally { fs.closeSync(fd); }
  }
  save(state) {
    // The checkpoint cannot get ahead of the events that explain it.
    let fd;
    try { fd = fs.openSync(this.file, 'a'); fs.fsyncSync(fd); } finally { if (fd !== undefined) fs.closeSync(fd); }
    writeRunState(this.dir, { ...state, lastSeq: this.lastSeq });
  }
}

module.exports = { STATE_VERSION, STATE_FILE, ID_PATTERN, atomicWrite, readRunState, inspectState, writeRunState, logTail, RunStore };
