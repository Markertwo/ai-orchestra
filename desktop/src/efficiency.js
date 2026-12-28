'use strict';
// What runs cost and what they delivered, per mode, from the run logs alone (no model call, no quota).
//
// Every figure comes from events the App itself recorded: run_started/run_finished (mode, status, rounds, seconds) and usage
// (turn_cost / turn_tokens per role, at API prices). Nothing an agent claimed is counted. A run without usage events is "unmetered",
// never "free".
const fs = require('node:fs');
const path = require('node:path');

const DONE = new Set(['done']);
const STARTUP = new Set(['transport_error']);
const median = (xs) => { if (!xs.length) return null; const s = [...xs].sort((a, b) => a - b); const m = Math.floor(s.length / 2); return s.length % 2 ? s[m] : (s[m - 1] + s[m]) / 2; };
const sum = (xs) => xs.reduce((a, b) => a + b, 0);
const round = (x, d = 2) => (x == null ? null : Math.round(x * 10 ** d) / 10 ** d);

function readRun(dir) {
  const file = path.join(dir, 'log.jsonl');
  if (!fs.existsSync(file)) return null;
  const events = [];
  for (const line of fs.readFileSync(file, 'utf8').split('\n')) { if (!line.trim()) continue; try { events.push(JSON.parse(line)); } catch { /* a torn last line */ } }
  const start = events.find((e) => e.type === 'run_started');
  if (!start) return null;
  const end = events.find((e) => e.type === 'run_finished') || null;
  const cost = { lead: 0, worker: 0 }, tokens = { lead: 0, worker: 0 };
  let metered = false;
  for (const u of events.filter((e) => e.type === 'usage')) {
    const role = u.role === 'lead' ? 'lead' : 'worker';                   // extra workers count as worker
    if (typeof u.turn_cost === 'number') { cost[role] += u.turn_cost; metered = true; }
    if (typeof u.turn_tokens === 'number') tokens[role] += u.turn_tokens;
  }
  const notices = events.filter((e) => e.type === 'notice').map((e) => e.code);
  const decisions = events.filter((e) => e.type === 'leader_decision').map((e) => e.decision);
  return {
    id: path.basename(dir), mode: start.work_mode || 'standard', status: end ? end.status : 'unfinished', rounds: end ? end.rounds || 0 : 0,
    wallSeconds: end ? (Date.parse(end.ts) - Date.parse(start.ts)) / 1000 : null, leadSeconds: end ? end.lead_seconds || 0 : 0, workerSeconds: end ? end.worker_seconds || 0 : 0,
    metered, cost, tokens, leadTurns: decisions.length,
    fastUnavailable: notices.includes('fast_unavailable'), fastEscalated: notices.includes('fast_escalated'),
    guardBlocks: events.filter((e) => e.type === 'guard_blocked').length,
    unexpectedExits: events.filter((e) => e.type === 'terminal_exited').length,
    lead: start.lead ? `${start.lead.engine}/${start.lead.model || 'default'}` : null, worker: start.worker ? `${start.worker.engine}/${start.worker.model || 'default'}` : null,
  };
}

function listRuns(runsDir, { recent = 0 } = {}) {
  if (!fs.existsSync(runsDir)) return [];
  let ids = fs.readdirSync(runsDir).filter((d) => /^\d{8}-\d{6}/.test(d)).sort();
  if (recent > 0) ids = ids.slice(-recent);
  return ids.map((id) => readRun(path.join(runsDir, id))).filter(Boolean);
}

// Per mode: how many, how they ended, how long, what they cost and who spent it; and the waste signals worth acting on.
function summarise(runs) {
  const modes = {};
  for (const r of runs) (modes[r.mode] ||= []).push(r);
  const byMode = {};
  for (const [mode, rs] of Object.entries(modes)) {
    const metered = rs.filter((r) => r.metered);
    const done = rs.filter((r) => DONE.has(r.status));
    const total = (r) => r.cost.lead + r.cost.worker;
    byMode[mode] = {
      runs: rs.length, done: done.length, startupFailures: rs.filter((r) => STARTUP.has(r.status)).length,
      outcomes: rs.reduce((o, r) => ({ ...o, [r.status]: (o[r.status] || 0) + 1 }), {}),
      medianWallMin: round(median(rs.filter((r) => r.wallSeconds != null && !STARTUP.has(r.status)).map((r) => r.wallSeconds / 60)), 1),
      metered: metered.length,
      medianCostUsd: round(median(metered.map(total))),
      medianCostDoneUsd: round(median(done.filter((r) => r.metered).map(total))),
      leadShare: metered.length ? round(sum(metered.map((r) => r.cost.lead)) / Math.max(1e-9, sum(metered.map(total)))) : null,
      leadCostlierThanWork: metered.filter((r) => r.cost.lead > r.cost.worker).length,
      fastUnavailable: rs.filter((r) => r.fastUnavailable).length,
      fastEscalated: rs.filter((r) => r.fastEscalated).length,
    };
  }
  const findings = [];
  const all = Object.values(byMode);
  const startup = sum(all.map((m) => m.startupFailures));
  if (startup) findings.push({ kind: 'startup_failures', count: startup, of: runs.length, say: `${startup} of ${runs.length} runs never got past starting the terminals (transport_error)` });
  const fu = byMode.fast ? byMode.fast.fastUnavailable : 0;
  if (fu) findings.push({ kind: 'fast_without_checks', count: fu, of: byMode.fast.runs, say: `${fu} of ${byMode.fast.runs} fast-mode runs had no check, so they took the full Lead path` });
  const heavy = runs.filter((r) => r.metered && DONE.has(r.status) && r.cost.lead > 2 * r.cost.worker);
  if (heavy.length) findings.push({ kind: 'lead_overhead', count: heavy.length, runs: heavy.map((r) => r.id), say: `${heavy.length} finished run(s) spent more than twice as much on the Lead as on the work` });
  return { runs: runs.length, byMode, findings };
}

module.exports = { readRun, listRuns, summarise };
