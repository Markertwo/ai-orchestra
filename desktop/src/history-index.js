'use strict';

// Rebuildable in-process search cache. Run metadata is still read from the run folders; full bodies are read lazily on search.
const fs = require('node:fs');
const path = require('node:path');
const { StringDecoder } = require('node:string_decoder');
const { EvidenceArchive } = require('./evidence-archive');

const cache = new Map();
const goalCache = new Map();
const MAX_CACHE_RUNS = 20000;
const MAX_CACHE_BYTES = 128 * 1024 * 1024;
const MAX_GOAL_CACHE_RUNS = 20000;
const MAX_GOAL_CACHE_BYTES = 32 * 1024 * 1024;
let cacheBytes = 0;
let goalCacheBytes = 0;
const SEARCHABLE_EVIDENCE_KINDS = new Set(['goal', 'user_note', 'answer', 'public_reply', 'visible_tool_observations', 'worker_report']);
const stamp = (file) => {
  try { const s = fs.statSync(file); return `${s.size}:${s.mtimeMs}:${s.ctimeMs}:${s.ino || 0}`; }
  catch { return '-'; }
};
const lower = (s) => String(s || '').toLocaleLowerCase();
const add = (parts, value) => { if (typeof value === 'string' && value) parts.push(value); };

function extractLog(file) {
  const parts = [];
  let goal = '';
  const fd = fs.openSync(file, 'r');
  let carry = '';
  const chunk = Buffer.allocUnsafe(64 * 1024);
  const decoder = new StringDecoder('utf8');
  const visit = (line) => {
    if (!line.trim()) return;
    let e;
    try { e = JSON.parse(line); } catch { return; } // Ignore malformed records and a torn final line.
    if (!e || typeof e !== 'object' || Array.isArray(e)) return;
    if (e.type === 'run_started') { if (!goal && typeof e.goal === 'string') goal = e.goal.trim(); add(parts, e.goal); }
    else if (e.type === 'user_note') add(parts, e.text);
    else if (e.type === 'person_answered') add(parts, e.answer);
    else if (e.type === 'agent_reply') add(parts, e.text); // Older versions may have logged public replies directly.
  };
  try {
    let count;
    while ((count = fs.readSync(fd, chunk, 0, chunk.length, null)) > 0) {
      const text = carry + decoder.write(chunk.subarray(0, count));
      const lines = text.split('\n');
      carry = lines.pop();
      for (const line of lines) visit(line.replace(/\r$/, ''));
    }
    carry += decoder.end();
    visit(carry.replace(/\r$/, '')); // Complete JSON without a final newline is valid; torn JSON is ignored above.
  } finally { fs.closeSync(fd); }
  return { parts, goal };
}

function evidenceEntries(runDir) {
  const file = path.join(runDir, 'evidence', 'index.json');
  try {
    const st = fs.lstatSync(file);
    if (!st.isFile() || st.isSymbolicLink()) return [];
    const parsed = JSON.parse(fs.readFileSync(file, 'utf8'));
    return parsed && parsed.format === 'orchestra-evidence-v1' && Array.isArray(parsed.sources) ? parsed.sources : [];
  } catch { return []; }
}

function evidenceVersion(runDir, sources) {
  const base = [stamp(path.join(runDir, 'evidence', 'index.json'))];
  for (const source of sources) {
    if (typeof source.ref !== 'string' || !/^evidence\/sha256\/[a-f0-9]{64}\.utf8$/.test(source.ref)) continue;
    base.push(stamp(path.join(runDir, ...source.ref.split('/'))));
  }
  return base.join('|');
}

function baseVersion(dir) {
  return [
    stamp(path.join(dir, 'log.jsonl')), stamp(path.join(dir, 'state.json')), stamp(path.join(dir, 'state.json.bak')),
    stamp(path.join(dir, 'report.json')), stamp(path.join(dir, 'report.md')), stamp(path.join(dir, 'evidence', 'index.json')),
  ].join('|');
}

function dependencies(runsDir, runId, version) {
  const dir = path.join(runsDir, runId);
  const sources = evidenceEntries(dir);
  return { key: version, dir, sources };
}

function build(runsDir, runId, dep) {
  const log = extractLog(path.join(dep.dir, 'log.jsonl'));
  const parts = log.parts;
  for (const file of ['report.json', 'report.md']) {
    try {
      const body = fs.readFileSync(path.join(dep.dir, file), 'utf8');
      if (file.endsWith('.json')) {
        try {
          const report = JSON.parse(body);
          for (const value of [report.goal, report.outcome, report.leadSummary, report.summary]) add(parts, value);
        } catch { /* An unreadable report is not a searchable source of truth. */ }
      } else add(parts, body);
    } catch { /* no report */ }
  }
  if (dep.sources.length) {
    let archive;
    try { archive = new EvidenceArchive(dep.dir, { create: false }); } catch { archive = null; }
    if (archive) for (const source of dep.sources) {
      if (!source || !SEARCHABLE_EVIDENCE_KINDS.has(source.kind) || typeof source.sourceId !== 'string') continue;
      try {
        const body = archive.readSource(source.sourceId);
        if (body.status === 'ok') add(parts, body.text);
      } catch { /* A corrupt/invalid index or blob is unavailable and is never indexed as trusted text. */ }
    }
  }
  return { key: dep.key, sources: dep.sources, text: lower(parts.join('\n')), goal: log.goal, bytes: parts.reduce((n, x) => n + Buffer.byteLength(x), 0) };
}

function searchRecord(runsDir, runId) {
  const root = path.resolve(runsDir);
  const dir = path.join(root, runId);
  const version = baseVersion(dir);
  const key = `${root}\0${runId}`;
  let entry = cache.get(key);
  // Include blob versions separately: an archive body may change without the index changing.
  if (entry && entry.key === version && entry.blobVersion === evidenceVersion(dir, entry.sources)) {
    cache.delete(key); cache.set(key, entry); // LRU: frequently queried threads survive the bounded cache.
    return entry;
  }
  const dep = dependencies(root, runId, version);
  entry = build(root, runId, dep);
  entry.blobVersion = evidenceVersion(dep.dir, dep.sources);
  const old = cache.get(key);
  if (old) { cacheBytes -= old.bytes; cache.delete(key); }
  if (entry.bytes <= MAX_CACHE_BYTES) {
    while (cache.size >= MAX_CACHE_RUNS || cacheBytes + entry.bytes > MAX_CACHE_BYTES) {
      const first = cache.keys().next();
      if (first.done) break;
      const removed = cache.get(first.value); cache.delete(first.value); cacheBytes -= removed.bytes;
    }
    cache.set(key, entry); cacheBytes += entry.bytes;
  }
  return entry;
}

function searchText(runsDir, runId) { return searchRecord(runsDir, runId).text; }
function fullGoal(runsDir, runId) {
  const root = path.resolve(runsDir), file = path.join(root, runId, 'log.jsonl'), key = `${root}\0${runId}`;
  const version = stamp(file), hit = goalCache.get(key);
  if (hit && hit.version === version) { goalCache.delete(key); goalCache.set(key, hit); return hit.goal; }
  let goal = '';
  const fd = fs.openSync(file, 'r');
  const decoder = new StringDecoder('utf8'), chunk = Buffer.allocUnsafe(64 * 1024);
  let carry = '', done = false;
  const inspect = (line) => {
    try { const e = JSON.parse(line); if (e && e.type === 'run_started' && typeof e.goal === 'string') { goal = e.goal.trim(); return true; } }
    catch { /* malformed/torn line */ }
    return false;
  };
  try {
    let count;
    while (!done && (count = fs.readSync(fd, chunk, 0, chunk.length, null)) > 0) {
      const lines = (carry + decoder.write(chunk.subarray(0, count))).split('\n');
      carry = lines.pop();
      for (const line of lines) if (inspect(line.replace(/\r$/, ''))) { done = true; break; }
    }
    if (!done) { carry += decoder.end(); inspect(carry.replace(/\r$/, '')); }
  } finally { fs.closeSync(fd); }
  if (hit) { goalCacheBytes -= hit.bytes; goalCache.delete(key); }
  const bytes = Buffer.byteLength(goal);
  if (bytes <= MAX_GOAL_CACHE_BYTES) {
    while (goalCache.size >= MAX_GOAL_CACHE_RUNS || goalCacheBytes + bytes > MAX_GOAL_CACHE_BYTES) {
      const first = goalCache.keys().next(); if (first.done) break;
      const removed = goalCache.get(first.value); goalCache.delete(first.value); goalCacheBytes -= removed.bytes;
    }
    goalCache.set(key, { version, goal, bytes }); goalCacheBytes += bytes;
  }
  return goal;
}

function forgetMissingRuns(runsDir, activeIds) {
  const root = path.resolve(runsDir);
  const active = activeIds instanceof Set ? activeIds : new Set(activeIds || []);
  for (const key of cache.keys()) if (key.startsWith(`${root}\0`) && !active.has(key.slice(root.length + 1))) {
    const removed = cache.get(key); cache.delete(key); cacheBytes -= removed.bytes;
  }
  for (const key of goalCache.keys()) if (key.startsWith(`${root}\0`) && !active.has(key.slice(root.length + 1))) { const old = goalCache.get(key); goalCache.delete(key); goalCacheBytes -= old.bytes; }
}

function clearHistoryIndex() { cache.clear(); goalCache.clear(); cacheBytes = 0; goalCacheBytes = 0; }

module.exports = { searchText, fullGoal, forgetMissingRuns, clearHistoryIndex };
