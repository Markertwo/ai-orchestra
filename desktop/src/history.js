'use strict';
// Past runs live in <runsDir>/<id>/log.jsonl (the same events the UI receives live).
const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const { StringDecoder } = require('node:string_decoder');
const { emptyUsage, asUsage, addUsage } = require('./usage');
const { readRunState, ID_PATTERN } = require('./run-store');
const { searchText, fullGoal, forgetMissingRuns } = require('./history-index');
const { folderKey } = require('./claims');
const { EvidenceArchive } = require('./evidence-archive');
const { repriceCodexRole } = require('./reprice');

const TASK_ID = /^\d{8}-\d{6}/;                // folders the app made for a task (others are test leftovers)
const MAX_LOG_BYTES = 64 * 1024 * 1024;       // a log larger than this is not opened for replay
const EDGE = 64 * 1024;                       // listing reads only this much from the start and from the end of a log

function parseText(text) {
  const events = [];
  for (const line of text.split('\n')) {
    if (!line.trim()) continue;
    try {
      const event = JSON.parse(line);
      if (event && typeof event === 'object' && !Array.isArray(event) && typeof event.type === 'string') events.push(event);
    } catch { /* a half-written line, or a cut at the edge of a window */ }
  }
  return events;
}

function parseLines(file) { return parseText(fs.readFileSync(file, 'utf8')); }

function readStartedEvent(file) {
  const fd = fs.openSync(file, 'r');
  const decoder = new StringDecoder('utf8'), chunk = Buffer.allocUnsafe(64 * 1024);
  let line = '', found = false;
  try {
    let count;
    while ((count = fs.readSync(fd, chunk, 0, chunk.length, null)) > 0) {
      const text = line + decoder.write(chunk.subarray(0, count));
      const newline = text.indexOf('\n');
      if (newline >= 0) { line = text.slice(0, newline); found = true; break; }
      line = text;
    }
    if (!found) line += decoder.end();
    try { const event = JSON.parse(line.replace(/\r$/, '')); return event && event.type === 'run_started' ? event : null; }
    catch { return null; }
  } finally { fs.closeSync(fd); }
}

// The first and the last part of a log: enough to see how a run started and how it ended, without reading megabytes.
function readEdges(file, size) {
  if (size <= 4 * EDGE) return parseText(fs.readFileSync(file, 'utf8'));
  const fd = fs.openSync(file, 'r');
  try {
    const head = Buffer.alloc(EDGE);
    fs.readSync(fd, head, 0, EDGE, 0);
    const tail = Buffer.alloc(EDGE);
    fs.readSync(fd, tail, 0, EDGE, size - EDGE);
    return [...parseText(head.toString('utf8')), ...parseText(tail.toString('utf8'))];
  } finally { fs.closeSync(fd); }
}

// What the list needs of one run, kept per log file and reused while neither the log nor the state file changed: listing a long
// history (or searching all of it) then reads only the runs that moved.
const summaries = new Map();                  // log file -> { key, value }
const SUMMARY_CACHE_MAX = 20000;
const stamp = (file) => { try { const st = fs.statSync(file); return `${st.size}:${st.mtimeMs}:${st.ctimeMs}:${st.ino || 0}`; } catch { return '-'; } };

function summarize(runsDir, log) {
  const key = `${log.size}:${log.mtimeMs}:${log.ctimeMs || 0}:${log.ino || 0}|${stamp(path.join(runsDir, log.id, 'state.json'))}|${stamp(path.join(runsDir, log.id, 'state.json.bak'))}|${stamp(path.join(runsDir, log.id, 'report.md'))}`;
  const hit = summaries.get(log.file);
  if (hit && hit.key === key) return hit.value;
  const value = readSummary(runsDir, log);
  if (summaries.size >= SUMMARY_CACHE_MAX) summaries.clear();
  summaries.set(log.file, { key, value });
  return value;
}

// null: not a run worth listing (an old format, or one that never got as far as a task)
function readSummary(runsDir, log) {
  const events = readEdges(log.file, log.size);
  const startEvent = events.find((e) => e.type === 'run_started') || readStartedEvent(log.file);
  if (!events.some((e) => typeof e.type === 'string') && !startEvent) return null;     // pre-event-stream logs cannot be replayed
  const state = readState(runsDir, log.id);
  // a run that failed while it was being set up has no run_started event; its saved settings still say what was asked
  const config = (state && state.config) || {};
  const started = startEvent || { goal: config.goal, workspace: config.workspace, thread_id: config.threadId };
  if (!String(started.goal || '').trim()) return null;                    // never got as far as a task: nothing to open
  const finished = events.filter((e) => e.type === 'run_finished').pop();
  const fullGoal = String(started.goal || '').trim();
  const costs = measuredCosts(finished?.cost || state?.cost, finished?.usage_measured || state?.usageMeasured, state?.usageUnpriced);
  const detail = rolesDetail(finished?.usage_detail || state?.detail, finished?.usage_measured || state?.usageMeasured, state?.usageFields);
  const repriced = repricedRoles(state, started, detail);
  for (const [role, r] of Object.entries(repriced)) {
    if (costs) costs[role] = r.cost;
    if (detail?.[role]) detail[role].usd = { ...detail[role].usd, ...r.usd };
  }
  return {
    id: log.id,
    // runs sent one after another in the same conversation share a thread id; older runs are a conversation of their own
    threadId: ID_PATTERN.test(String(started.thread_id || '')) ? started.thread_id : log.id,
    workspace: typeof started.workspace === 'string' ? started.workspace : '',
    goal: fullGoal.split('\n')[0].slice(0, 80),
    goalFull: fullGoal,
    // a run whose state says it was still going when the app stopped can be resumed
    status: finished ? finished.status : state && (state.status === 'running' || Number.isInteger(state.ownerPid)) ? 'interrupted' : 'incomplete',
    verdict: finished && finished.verdict ? finished.verdict.code : null,
    outcome: finished ? String(finished.outcome || '').slice(0, 200) : '',
    report: fs.existsSync(path.join(runsDir, log.id, 'report.md')),
    // what the run would have cost at API prices (USD; null for runs from before it was measured). A run that has not finished
    // (going, or interrupted) has its figure so far in its saved state.
    cost: costOf(costs),
    costs: rolesCost(costs),
    // the same split into billed parts (usage.js); null for runs from before it was recorded
    detail,
    // roles priced after the run from their session's rollout (reprice.js): { role: { cost, usd } }
    repriced,
  };
}

// The roles of a run that went unpriced but have a price now, priced again from their rollouts (see reprice.js).
function repricedRoles(state, started, detail) {
  const out = {};
  if (!state?.usageUnpriced || !detail) return out;
  for (const role of ['lead', 'worker']) {
    if (!state.usageUnpriced[role] || !detail[role]) continue;
    const r = repriceCodexRole({ state, role, startedAt: Date.parse(started.ts || ''), recorded: detail[role] });
    if (r) out[role] = { cost: r.cost, usd: r.usd };
  }
  return out;
}

function listRuns(runsDir, limit = 30) {
  let names;
  try { names = fs.readdirSync(runsDir); } catch { return []; }
  // newest first by the log's modification time, THEN read only as many as are wanted
  const logs = [];
  for (const id of names) {
    if (!ID_PATTERN.test(id) || !TASK_ID.test(id)) continue;
    const file = path.join(runsDir, id, 'log.jsonl');
    try { const st = fs.statSync(file); logs.push({ id, file, size: st.size, mtimeMs: st.mtimeMs, ctimeMs: st.ctimeMs, ino: st.ino }); } catch { /* not a run folder */ }
  }
  logs.sort((a, b) => b.mtimeMs - a.mtimeMs);
  const runs = [];
  for (const log of logs) {
    if (runs.length >= limit) break;
    try {
      const sum = summarize(runsDir, log);
      if (sum) runs.push({ ...sum, mtimeMs: log.mtimeMs });
    } catch { /* unreadable log */ }
  }
  return runs;
}

// Unlike the recent-run API, thread history must locate every readable run before applying per-thread budgets.
function allThreadRuns(runsDir) {
  let names;
  try { names = fs.readdirSync(runsDir); } catch { return []; }
  const logs = [];
  for (const id of names) {
    if (!ID_PATTERN.test(id) || !TASK_ID.test(id)) continue;
    const file = path.join(runsDir, id, 'log.jsonl');
    try { const st = fs.statSync(file); logs.push({ id, file, size: st.size, mtimeMs: st.mtimeMs, ctimeMs: st.ctimeMs, ino: st.ino }); } catch { /* deleted or not a run */ }
  }
  logs.sort((a, b) => b.mtimeMs - a.mtimeMs);
  const runs = [];
  for (const log of logs) {
    try { const value = summarize(runsDir, log); if (value) runs.push({ ...value, mtimeMs: log.mtimeMs }); }
    catch { /* unreadable legacy record */ }
  }
  forgetMissingRuns(runsDir, new Set(logs.map((x) => x.id)));
  return runs;
}

function runsForThread(runsDir, threadId, workspace) {
  const target = workspace ? folderKey(workspace) : null;
  return allThreadRuns(runsDir).filter((r) => r.threadId === threadId && (!target || (Boolean(r.workspace) && folderKey(r.workspace) === target)));
}

function matchesRunQuery(runsDir, run, query) {
  if ([run.goalFull || run.goal, run.workspace].some((x) => String(x || '').toLocaleLowerCase().includes(query))) return true;
  try { return searchText(runsDir, run.id).includes(query); }
  catch { return false; } // A concurrent deletion or unreadable attachment cannot break the whole history request.
}

const lastWord = (s) => String(s || '').replace(/[\\/]+$/, '').split(/[\\/]/).pop();
const costOf = (c) => (c && ['lead', 'worker'].every(r => typeof c[r] === 'number') ? c.lead + c.worker : null);
const rolesCost = (c) => (c && typeof c === 'object' ? { lead: typeof c.lead === 'number' ? c.lead : null, worker: typeof c.worker === 'number' ? c.worker : null } : null);
const measuredCosts = (c, measured, unpriced) => c ? Object.fromEntries(['lead', 'worker'].map(r => [r, measured?.[r] === false || unpriced?.[r] ? null : c[r]])) : c;
// (a run that began before the split was recorded and was finished after has only part of it: counted as missing)
const rolesDetail = (d, measured, fields) => d && typeof d === 'object' && !d.partial ? Object.fromEntries(['lead', 'worker'].map(role => {
  const raw = d[role]; if (!raw || measured?.[role] === false) return [role, null];
  const u = asUsage(raw);
  for (const k of ['input', 'cacheRead', 'cacheWrite', 'output', 'reasoning']) {
    if (raw[k] === null || (Array.isArray(fields?.[role]) && !fields[role].includes(k))) u[k] = null;
    if (k !== 'reasoning' && (raw.usd?.[k] === null || u[k] === null)) u.usd[k] = null;
  }
  return [role, u];
})) : null;
const addMeasuredDetail = (a, b) => {
  const out = addUsage(a, b);
  for (const k of ['input', 'cacheRead', 'cacheWrite', 'output', 'reasoning']) {
    if (!a || !b || a[k] === null || b[k] === null) out[k] = null;
    if (k !== 'reasoning' && (!a || !b || a.usd?.[k] === null || b.usd?.[k] === null)) out.usd[k] = null;
  }
  return out;
};

// What the runs of one conversation have cost so far, per role (USD), leaving out `except` (the run that is about to go on): a new
// run in the conversation adds its own cost on top, so the window shows the conversation's total, not one that restarts at $0.
// options.before: only the runs that began before this run id (what a replayed run had before it).
function threadCosts(runsDir, threadId, except = null, options = {}) {
  const out = { lead: 0, worker: 0 };
  if (typeof threadId !== 'string' || !ID_PATTERN.test(threadId)) return out;
  for (const r of runsForThread(runsDir, threadId, options.workspace || options.project)) {
    if (r.id === except || (options.before && r.id >= options.before)) continue;
    for (const role of ['lead', 'worker']) out[role] = out[role] === null || !r.costs || r.costs[role] === null ? null : out[role] + r.costs[role];
  }
  return out;
}

// The same runs' tokens and cost split into billed parts ({ lead, worker } of usage.js). `missing`: runs with a cost but no split
// (from before it was recorded), which are only in threadCosts.
function threadUsage(runsDir, threadId, except = null, options = {}) {
  const out = { lead: emptyUsage(), worker: emptyUsage(), known: { lead: emptyUsage(), worker: emptyUsage() }, missing: 0, complete: true };
  if (typeof threadId !== 'string' || !ID_PATTERN.test(threadId)) return out;
  for (const r of runsForThread(runsDir, threadId, options.workspace || options.project)) {
    if (r.id === except || (options.before && r.id >= options.before)) continue;
    if (!r.detail) out.missing++;
    out.known.lead = addUsage(out.known.lead, r.detail?.lead);
    out.known.worker = addUsage(out.known.worker, r.detail?.worker);
    out.lead = addMeasuredDetail(out.lead, r.detail?.lead);
    out.worker = addMeasuredDetail(out.worker, r.detail?.worker);
    if (!r.detail || ['lead', 'worker'].some(role => Object.values(out[role]).some(value => value === null) || Object.values(out[role].usd).some(value => value === null))) out.complete = false;
  }
  return out;
}

// What the work has cost at API prices, per project folder and per conversation (see pricing.js): the settings show it. Runs from
// before the cost was measured are counted as "unmeasured", never as $0.
function costSummary(runsDir, { maxRuns = 20000 } = {}) {
  const threads = listThreads(runsDir, { limit: maxRuns, maxRuns });
  const folders = new Map();
  const fold = (p) => String(p || '').replace(/[\\/]+$/, '').replace(/\//g, '\\').toLowerCase();
  let total = 0;
  let unmeasured = 0;
  for (const t of threads) {
    const runs = listRunsOf(runsDir, t.runIds);
    const measured = runs.filter((r) => r.cost !== null);
    t.measuredRuns = measured.length;
    unmeasured += runs.length - measured.length;
    total += t.cost || 0;
    const key = fold(t.workspace) || '(unknown)';
    let f = folders.get(key);
    if (!f) { f = { workspace: t.workspace, folder: t.folder, cost: 0, threads: 0, runs: 0, unmeasured: 0, mtimeMs: 0 }; folders.set(key, f); }
    f.cost += t.cost || 0;
    f.threads++;
    f.runs += runs.length;
    f.unmeasured += runs.length - measured.length;
    f.mtimeMs = Math.max(f.mtimeMs, t.mtimeMs);
  }
  return {
    total, unmeasured,
    folders: [...folders.values()].sort((a, b) => b.cost - a.cost || b.mtimeMs - a.mtimeMs),
    threads: threads.map((t) => ({ id: t.id, title: t.title, workspace: t.workspace, folder: t.folder, runCount: t.runCount, measuredRuns: t.measuredRuns, cost: t.cost, mtimeMs: t.mtimeMs, status: t.status })),
  };
}

// The listed summaries of the given runs (from the cache listRuns fills), skipping any that cannot be read.
function listRunsOf(runsDir, ids) {
  const out = [];
  for (const id of ids || []) {
    const file = path.join(runsDir, id, 'log.jsonl');
    // (the same identity allThreadRuns gives the cache, so a summary it just read is not read again)
    try { const st = fs.statSync(file); const s = summarize(runsDir, { id, file, size: st.size, mtimeMs: st.mtimeMs, ctimeMs: st.ctimeMs, ino: st.ino }); if (s) out.push(s); } catch { /* gone */ }
  }
  return out;
}

// The conversations (threads): the runs of one thread grouped, newest conversation first. A conversation is what the left list
// shows, like the chat list of the Claude / Codex desktop apps; each message you send in it is one run.
// opts: a number (the limit), or { limit, offset, query, live }
//   query  only conversations where any request (not just the first and the last) or the folder contains it
//   live   { runs: Set of run ids going in some window }: such a run is "running", not "interrupted"
function listThreads(runsDir, opts = 60) {
  const options = typeof opts === 'number' ? { limit: opts } : (opts || {});
  const { limit = 60, offset = 0, query = '', live = null } = options;
  // Honor an explicitly supplied legacy cap, but the normal path has no global candidate ceiling.
  const runs = Number.isFinite(options.maxRuns) ? listRuns(runsDir, Math.max(0, Math.floor(options.maxRuns))) : allThreadRuns(runsDir);
  const workspace = options.workspace || options.project;
  const targetWorkspace = workspace ? folderKey(workspace) : null;
  const projectRuns = targetWorkspace ? runs.filter((r) => Boolean(r.workspace) && folderKey(r.workspace) === targetWorkspace) : runs;
  const byThread = new Map();
  for (const r of projectRuns) {
    let t = byThread.get(r.threadId);
    if (!t) { t = { id: r.threadId, runs: [] }; byThread.set(r.threadId, t); }
    t.runs.push(r);
  }
  const q = String(query || '').trim().toLowerCase();
  const threads = [];
  for (const t of byThread.values()) {
    const latest = t.runs[0], first = t.runs[t.runs.length - 1];
    if (q && !t.runs.some((r) => matchesRunQuery(runsDir, r, q))) continue;
    const running = Boolean(live && live.runs && live.runs.has(latest.id));
    threads.push({
      id: t.id,
      title: first.goal,
      lastGoal: latest.goal,
      workspace: latest.workspace,
      folder: lastWord(latest.workspace),
      runCount: t.runs.length,
      mtimeMs: latest.mtimeMs,
      status: running ? 'running' : latest.status,
      verdict: running ? null : latest.verdict,
      outcome: running ? '' : latest.outcome,
      latestRunId: latest.id,
      runIds: t.runs.map((r) => r.id).reverse(),          // oldest first
      cost: t.runs.some((r) => r.cost !== null && r.cost !== undefined) ? t.runs.reduce((sum, r) => sum + (r.cost || 0), 0) : null,
      unmeasuredCostRuns: t.runs.filter(r => r.cost === null).length,
    });
  }
  return threads.sort((a, b) => b.mtimeMs - a.mtimeMs).slice(offset, offset + limit);
}

// What the earlier runs of a conversation did, as plain text for the lead of a NEW run in it (new terminals do not remember).
// Everything comes from files the app wrote: the goal the person typed, the verdict, the lead's closing assessment, the files changed.
function threadDigest(runsDir, threadId, { maxRuns = 6, maxChars = 7000, workspace, project } = {}) {
  if (typeof threadId !== 'string' || !ID_PATTERN.test(threadId)) throw new Error('invalid thread id');
  const runs = runsForThread(runsDir, threadId, workspace || project).reverse().slice(-maxRuns);
  if (!runs.length) return '';
  const parts = runs.map((r, i) => {
    const rep = readReport(runsDir, r.id);
    const j = rep && rep.json;
    const lines = [`### Earlier request ${i + 1} of ${runs.length}`, `Request: ${j && j.goal ? String(j.goal).trim() : (fullGoal(runsDir, r.id) || r.goalFull || r.goal)}`];
    if (j) {
      lines.push(`Outcome: ${j.verdict ? j.verdict.title || j.verdict.code : j.status}${j.outcome ? ` (${String(j.outcome).slice(0, 200)})` : ''}`);
      if (j.leadSummary) lines.push(`Your assessment at the end: ${String(j.leadSummary).replace(/\s+/g, ' ').trim().slice(0, 800)}`);
      const files = ((j.changes && j.changes.files) || []).map((f) => f.path || f.file).filter(Boolean);
      if (files.length) lines.push(`Files changed: ${files.slice(0, 25).join(', ')}${files.length > 25 ? ` and ${files.length - 25} more` : ''}`);
      else lines.push('Files changed: none');
    } else lines.push(`Outcome: ${r.status} (no delivery report)`);
    return lines.join('\n');
  });
  let text = parts.join('\n\n');
  if (text.length > maxChars) text = '...(older requests left out)\n' + text.slice(text.length - maxChars);
  return text;
}

// The agent conversations a thread's roles last used: { lead, worker }, each { engine, id } or null. Newest run first; a run that
// never got far enough to name one (Codex names its session file after the first message) does not hide an older run's.
// `roles` ({ lead: {engine}, worker: {engine} }) are the engines wanted now: a conversation of another engine does not fit.
function threadAgents(runsDir, threadId, roles, options = {}) {
  if (typeof threadId !== 'string' || !ID_PATTERN.test(threadId)) throw new Error('invalid thread id');
  const out = { lead: null, worker: null };
  for (const r of runsForThread(runsDir, threadId, options.workspace || options.project)) {
    const agents = (readState(runsDir, r.id) || {}).agents || {};
    for (const role of ['lead', 'worker']) {
      const ref = agents[role];
      if (!out[role] && ref && typeof ref.id === 'string' && (!roles || !roles[role] || roles[role].engine === ref.engine)) out[role] = { engine: ref.engine, id: ref.id };
    }
  }
  return out;
}

// The saved state of a run (see Conductor.saveState), or null.
function readState(runsDir, id) {
  return readRunState(runsDir, id);
}

// The settings a run was started with (workspace, roles, limits, verify command), so the person can carry on with the same team,
// or null (a run from before states were saved). Only the person's own window asks for this; agents never see it.
function runSettings(runsDir, id) {
  if (typeof id !== 'string' || !ID_PATTERN.test(id)) throw new Error('invalid run id');
  const st = readState(runsDir, id);
  const c = st && st.config;
  if (!c || !c.roles) return null;
  return {
    ...(c.strategyEnabled === true ? { strategyEnabled: true } : {}),
    multiWorkerEnabled: c.multiWorkerEnabled === true, ...(c.maxWorkers ? { maxWorkers: c.maxWorkers } : {}),
    workspace: c.workspace || '', roles: c.roles, verify: c.verify || '', verifyChecks: c.verifyChecks || [], verifyTimeoutMs: c.verifyTimeoutMs, hideVerify: Boolean(c.hideVerify),
    maxRounds: c.maxRounds, maxTokens: c.maxTokens, maxStagnation: c.maxStagnation, confirm: Boolean(c.confirm), autonomy: c.autonomy !== false,
    leadTimeoutMs: c.leadTimeoutMs, workerTimeoutMs: c.workerTimeoutMs, threadId: c.threadId || id,
  };
}

// The delivery report of a finished run: { markdown, json, file, dir } or null.
function readReport(runsDir, id) {
  if (typeof id !== 'string' || !ID_PATTERN.test(id)) throw new Error('invalid run id');
  const dir = path.join(runsDir, id);
  try {
    const markdown = fs.readFileSync(path.join(dir, 'report.md'), 'utf8'), json = JSON.parse(fs.readFileSync(path.join(dir, 'report.json'), 'utf8'));
    if (json.reportSet) {
      const manifest = JSON.parse(fs.readFileSync(path.join(dir, 'reports-manifest.json'), 'utf8'));
      if (manifest.reportSet !== json.reportSet) throw new Error('report set is incomplete');
      const required = ['report.json', 'report.md', 'delivery_report.json', 'delivery_report.md', 'app_observation_report.json', 'app_observation_report.md'];
      for (const name of required) if (manifest.files[name] !== crypto.createHash('sha256').update(fs.readFileSync(path.join(dir, name))).digest('hex')) throw new Error('report set changed');
    }
    let observation = null;
    try { observation = { json: JSON.parse(fs.readFileSync(path.join(dir, 'app_observation_report.json'), 'utf8')), markdown: fs.readFileSync(path.join(dir, 'app_observation_report.md'), 'utf8') }; } catch { /* legacy reports remain readable */ }
    return { markdown, json, observation, file: path.join(dir, 'report.md'), dir };
  } catch { return null; }
}

function loadRun(runsDir, id) {
  if (typeof id !== 'string' || !ID_PATTERN.test(id)) throw new Error('invalid run id');
  const file = path.join(runsDir, id, 'log.jsonl');
  if (fs.statSync(file).size > MAX_LOG_BYTES) throw new Error('log is too large to open');
  return withCurrentPrices(runsDir, id, parseLines(file));
}

// A replayed run shows what it and the earlier runs cost at today's prices: a role priced later (reprice.js) replaces the
// "unpriced" it was logged with, and so does an earlier run's in the conversation total. Nothing else in the log changes.
function withCurrentPrices(runsDir, id, events) {
  const priorGap = events.some((e) => e.prior_cost && ['lead', 'worker'].some((role) => e.prior_cost[role] === null));
  const ownGap = events.some((e) => (e.type === 'usage' && e.unpriced) || (e.type === 'run_finished' && (e.cost_unpriced?.lead || e.cost_unpriced?.worker)));
  if (!priorGap && !ownGap) return events;
  let self;
  try { self = allThreadRuns(runsDir).find((r) => r.id === id); } catch { return events; }
  if (!self) return events;
  let prior = null, priorUsage = null;
  if (priorGap) {
    prior = threadCosts(runsDir, self.threadId, id, { before: id });
    if (prior.lead === null || prior.worker === null) prior = null;
    else priorUsage = threadUsage(runsDir, self.threadId, id, { before: id });
  }
  const repriced = self.repriced || {};
  const state = readState(runsDir, id);
  const stillUnpriced = ['lead', 'worker'].some((role) => state?.usageUnpriced?.[role] && !repriced[role]);
  for (const e of events) {
    if (prior && e.prior_cost) { e.prior_cost = { ...prior }; if (e.prior_usage !== undefined) e.prior_usage = priorUsage; }
    if (!Object.keys(repriced).length) continue;
    if (e.type === 'usage' && e.unpriced && !stillUnpriced) e.unpriced = false;
    if (e.type === 'run_finished' && e.cost) {
      for (const [role, r] of Object.entries(repriced)) {
        e.cost = { ...e.cost, [role]: r.cost };
        if (e.cost_unpriced) e.cost_unpriced = { ...e.cost_unpriced, [role]: false };
        if (e.usage_detail?.[role]) e.usage_detail = { ...e.usage_detail, [role]: { ...e.usage_detail[role], usd: { ...e.usage_detail[role].usd, ...r.usd } } };
      }
    }
  }
  // a stopped run's run_finished carries no cost: its last usage event then ends the replay with the run's total
  const last = Object.keys(repriced).length ? events.findLast((e) => e.type === 'usage') : null;
  if (last) Object.assign(last, { run_cost: self.cost, costs: { ...self.costs }, unpriced: stillUnpriced, ...(self.detail ? { details: self.detail } : {}) });
  return events;
}

function readEvidenceSource(runsDir, id, sourceId, offset = 0, expectedSha256 = '') {
  if (typeof id !== 'string' || !ID_PATTERN.test(id) || typeof sourceId !== 'string' || !/^[a-f0-9]{64}$/.test(sourceId)) throw new Error('invalid evidence identity');
  const root = fs.realpathSync.native(runsDir), dir = path.join(root, id);
  if (fs.lstatSync(dir).isSymbolicLink()) throw new Error('run evidence path must not be an alias');
  const body = new EvidenceArchive(dir, { create: false }).readSource(sourceId);
  if (body.status !== 'ok') return { status: body.status, text: '', nextOffset: null };
  let start = Math.max(0, Math.min(body.text.length, Math.floor(Number(offset) || 0)));
  if (start && /[\uDC00-\uDFFF]/.test(body.text[start] || '')) start--;
  let end = Math.min(body.text.length, start + 20000);
  if (end < body.text.length && /[\uD800-\uDBFF]/.test(body.text[end - 1] || '')) end--;
  const source = body.source;
  if (expectedSha256 && expectedSha256 !== source.sha256) throw new Error('来源内容已变化，请重新核对证据');
  return { status: 'ok', offset: start, text: body.text.slice(start, end),
    nextOffset: end < body.text.length ? end : null, totalChars: body.text.length,
    source: { sourceId: source.sourceId, role: source.role, marker: source.marker, kind: source.kind, bytes: source.bytes, sha256: source.sha256 } };
}

module.exports = { readEvidenceSource, listRuns, listThreads, runsForThread, costSummary, threadCosts, threadUsage, threadDigest, threadAgents, runSettings, loadRun, readState, readReport, ID_PATTERN };
