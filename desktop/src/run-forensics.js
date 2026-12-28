'use strict';
// Shared deterministic, read-only forensics core. All source access is rooted in an explicit runsDir.
const fs = require('node:fs');
const path = require('node:path');

function canonicalRun(runsDir, id) {
  if (typeof id !== 'string' || !/^[A-Za-z0-9_-]{1,64}$/.test(id)) throw new Error('invalid run id');
  const root = fs.realpathSync.native(path.resolve(runsDir)), dir = path.join(root, id);
  const dirStat = fs.lstatSync(dir); if (!dirStat.isDirectory() || dirStat.isSymbolicLink() || fs.realpathSync.native(dir) !== dir) throw new Error('run directory is not a real directory');
  const file = path.join(dir, 'log.jsonl'), logStat = fs.lstatSync(file); if (!logStat.isFile() || logStat.isSymbolicLink() || logStat.size > 64 * 1024 * 1024) throw new Error('run log is missing, linked, or too large');
  for (const name of ['state.json', 'state.json.bak']) { try { const st=fs.lstatSync(path.join(dir,name)); if (!st.isFile() || st.isSymbolicLink()) throw new Error('run state contains a symlink or non-file'); } catch(e) { if(e.code!=='ENOENT') throw e; } }
  return { root, dir, file };
}
const SILENT_MS = 10 * 60000;            // a stretch this long without any event inside a turn is worth a look
const ACTIVE_BEFORE_MS = 3 * 60000;      // a turn that timed out with activity this close to the end was cut off while working

const t = (e) => Date.parse(e.ts);
const mins = (ms) => (ms >= 60000 ? `${(ms / 60000).toFixed(1)} min` : `${Math.round(ms / 1000)} s`);
const one = (s, n = 100) => String(s || '').replace(/\s+/g, ' ').trim().slice(0, n);
const cell = (s) => one(s, 140).replace(/\|/g, '\\|');

function readLog(runsDir, id) {
  const file = canonicalRun(runsDir, id).file;
  return parseLogSnapshot(fs.readFileSync(file));
}
function parseLogSnapshot(bytes) {
  if (!Buffer.isBuffer(bytes) && !(bytes instanceof Uint8Array)) throw new Error('run log snapshot must be bytes');
  return Buffer.from(bytes).toString('utf8').split('\n').flatMap((l) => { try { const e = JSON.parse(l); return e && e.type ? [e] : []; } catch { return []; } });
}
function runIds(runsDir) {
  const root = fs.realpathSync.native(path.resolve(runsDir));
  return fs.readdirSync(root, { withFileTypes: true }).filter((d) => d.isDirectory() && /^[A-Za-z0-9_-]{1,64}$/.test(d.name)).filter((d) => { try { canonicalRun(root, d.name); return true; } catch { return false; } }).map((d) => d.name).sort();
}

// Everything the report needs from one log.
function analyseEvents(id, ev) {
  const of = (type) => ev.filter((e) => e.type === type);
  const start = ev.length ? t(ev[0]) : 0;
  const end = ev.length ? t(ev[ev.length - 1]) : 0;
  const refused = of('run_preflight_failed')[0];
  // a start refused before the run (no run_started) still names its goal and mode
  const started = of('run_started')[0] || (refused ? { goal: refused.goal, work_mode: refused.work_mode } : {});
  const finished = of('run_finished').at(-1) || null;
  // turns: a lead turn runs from leader_started to its decision; a worker turn from executor_started to executor_finished
  const turns = [];
  let open = null;
  for (const e of ev) {
    if (e.type === 'leader_started' || e.type === 'executor_started') { open = { role: e.type === 'leader_started' ? 'lead' : 'worker', round: e.round, from: t(e), events: [] }; continue; }
    if (open) open.events.push(e);
    if (open && ((open.role === 'lead' && e.type === 'leader_decision') || (open.role === 'worker' && e.type === 'executor_finished'))) {
      turns.push({ ...open, to: t(e), end: e });
      open = null;
    } else if (open && ['run_finished', 'run_held', 'run_aborted'].includes(e.type)) {
      // a turn the run ended in (a quota stop): its time counts, though it has no result of its own (runs of 2026-11-21..22 showed 0 s)
      turns.push({ ...open, to: t(e), end: { problems: [], report: '(the run ended during this turn)' }, cut: true });
      open = null;
    }
  }
  const lastHold = [...ev].reverse().find((e) => ['run_held', 'run_resumed', 'run_finished'].includes(e.type));
  const held = lastHold && lastHold.type === 'run_held' ? lastHold : null;
  const verifies = [];
  let vstart = null;
  for (const e of ev) {
    if (e.type === 'verify_started') vstart = e;
    if (e.type === 'verify_result' && vstart) { verifies.push({ phase: e.phase, round: e.round, status: e.status, ms: e.duration_ms ?? t(e) - t(vstart) }); vstart = null; }
  }

  const findings = [];
  const add = (level, text) => findings.push({ level, text });
  for (const w of turns.filter((x) => x.role === 'worker')) {
    const f = w.end;
    const timedOut = (f.problems || []).some((p) => /no reply within|no activity for|still working after/.test(p));
    const lastWork = [...w.events].reverse().find((e) => ['agent_progress', 'guard_blocked', 'usage'].includes(e.type));
    if (timedOut && lastWork && w.to - t(lastWork) < ACTIVE_BEFORE_MS) {
      add('bad', `Round ${w.round}: the worker was cut off at its limit while still working (last activity ${mins(w.to - t(lastWork))} before the end, after ${mins(w.to - w.from)}).`);
    } else if (timedOut) add('warn', `Round ${w.round}: the worker timed out after ${mins(w.to - w.from)} with no activity at the end (a hang, or a dialog waiting in the terminal).`);
    if (w.cut) add('warn', `Round ${w.round}: the run ended during the worker's turn, after ${mins(w.to - w.from)}.`);
    else if (!String(f.report || '').trim()) add(timedOut ? 'bad' : 'warn', `Round ${w.round}: the lead got an empty worker report${f.late === false && timedOut ? '' : ''}.`);
    else if (f.late) add('info', `Round ${w.round}: the report was written after the stop (wrap-up), ${one(f.report, 80)}…`);
    // long silences inside the turn
    let prev = w.from;
    for (const e of [...w.events.filter((x) => x.type !== 'usage_live'), { ts: new Date(w.to).toISOString() }]) {
      if (t(e) - prev > SILENT_MS) add('info', `Round ${w.round}: ${mins(t(e) - prev)} without any recorded event inside the worker's turn (a long command, or a terminal waiting for someone).`);
      prev = t(e);
    }
  }
  // the run stood still for a person: how long, and what the terminal asked (logs before 2026-11-22 did not record what)
  const waits = of('notice').filter((n) => n.code === 'dialog_waiting');
  for (const w of waits) {
    const cleared = ev.find((e) => e.type === 'notice' && e.code === 'dialog_cleared' && e.role === w.role && e.seq > w.seq);
    const ms = cleared ? (Number.isFinite(cleared.waited_ms) ? cleared.waited_ms : t(cleared) - t(w)) : end - t(w);
    if (ms < 60000) continue;
    const asked = (w.dialog && w.dialog.question) || String(w.screen_tail || '').split('\n').filter((l) => l.trim()).slice(-2).join(' / ');
    add(ms >= 10 * 60000 ? 'warn' : 'info', `The ${w.role}'s terminal waited ${mins(ms)} for a person${cleared ? '' : ' (still waiting when the log ends)'}: ${asked
      ? `\`${one(asked, 160)}\`${w.dialog && w.dialog.options && w.dialog.options.length ? ` [${w.dialog.options.map((o) => one(o, 40)).join(' | ')}]` : ''} (seen by ${w.seen_by || '?'})`
      : 'what it showed was not recorded (logs before 2026-11-22 did not keep it).'}`);
  }
  for (const b of of('guard_blocked')) add('warn', `Guard refused the ${b.role}'s ${b.tool}: ${one(b.detail, 80)} — command: \`${one(b.subject, 120)}\` (check it is not a false positive).`);
  for (const m of of('terminal_input_missing')) add('warn', `Typed line never showed up in the ${m.role}'s input box (${m.retrying ? 'typed again' : 'given up, Enter not pressed'}); the screen showed: \`${one(m.screen_tail, 160)}\`.`);
  const notes = of('user_note');
  const delivered = of('user_note_delivered').reduce((n, e) => n + (e.count || 0), 0);
  const lost = of('notice').filter((n) => n.code === 'notes_undelivered').flatMap((n) => n.notes || []);
  if (lost.length) add('warn', `${lost.length} message(s) from the person never reached the lead (handed back to the window): ${lost.map((x) => `"${one(x, 60)}"`).join(', ')}`);
  else if (notes.length > delivered && finished) add('bad', `${notes.length - delivered} message(s) from the person were written but never delivered, and the run did not say so (a version before notes_undelivered).`);
  const codes = of('notice').map((n) => n.code);
  const count = (c) => codes.filter((x) => x === c).length;
  if (count('invalid_decision')) add('warn', `The lead's reply had no usable decision block ${count('invalid_decision')} time(s).`);
  if (count('no_progress') || count('stagnation')) add('warn', `No-progress rounds: ${count('no_progress')} warning(s)${count('stagnation') ? ', and the run was stopped for it' : ''}.`);
  const consults = of('lead_consult');
  if (consults.length) add('info', `Notes read during the worker's turn: ${consults.length} (the worker stopped for ${consults.filter((c) => c.applied).length}).`);
  if (count('consult_failed')) add('warn', `The lead could not read a note right away ${count('consult_failed')} time(s).`);
  if (count('provider_busy')) add('warn', `The model provider was at capacity ${count('provider_busy')} time(s); ${[...new Set(of('notice').filter((n) => n.code === 'provider_busy').map((n) => n.role || 'lead'))].join(', ')}'s turn waited and was sent again.`);
  if (count('explore_repeat')) add('info', `Exploration: ${count('explore_repeat')} repeated hypothesis(es) sent back.`);
  if (count('explore_retry')) add('info', `Exploration: ${count('explore_retry')} experiment(s) sent again because they did not run.`);
  // with no verify command, whether the lead chose the project's checks, and whether it still had the worker run tests itself
  const offered = (started && started.offered_checks) || [];
  const chosen = of('checks_chosen');
  const testTasks = of('executor_started').filter((e) => /\b(npm (--prefix \S+ )?(run )?test|pytest|unittest|node --test|go test|cargo test)\b/.test(e.task || '')).length;
  if (offered.length) add(chosen.length ? 'info' : 'warn', `Checks offered to the lead: ${offered.length}; ${chosen.length ? `chosen: ${chosen[chosen.length - 1].checks.map((c) => c.command).join(', ') || 'none'}` : 'it chose none'}.`);
  for (const d of chosen.flatMap((e) => e.dropped || [])) add(d.last === 'fail' ? 'warn' : 'info', `Round ${d.round}: the lead dropped the check \`${d.command}\`${d.last ? ` (it last ended ${d.last})` : ''}.`);
  if (!(started && started.verify && started.verify.configured) && !chosen.some((e) => e.checks.length) && testTasks) add('warn', `No verify ran, but ${testTasks} worker task(s) asked for tests: their results are only the worker's word.`);
  if (count('ask_pushed_back') || of('awaiting_answer').length) add('info', `Questions: ${count('ask_pushed_back')} sent back to the lead, ${of('awaiting_answer').length} reached the person.`);

  const sum = (role) => turns.filter((x) => x.role === role).reduce((n, x) => n + (x.to - x.from), 0);
  const verifyMs = verifies.reduce((n, v) => n + (v.ms || 0), 0);
  for (const finding of findings) {
    const roundMatch = /^Round (\d+):/.exec(finding.text);
    const candidates = roundMatch ? ev.filter((e) => e.round === Number(roundMatch[1]) && ['agent_progress', 'executor_finished', 'guard_blocked', 'notice', 'verify_result', 'user_note', 'user_note_delivered'].includes(e.type))
      : finding.text.startsWith('Guard refused') ? of('guard_blocked')
        : finding.text.startsWith('Typed line never') ? of('terminal_input_missing')
        : finding.text.includes('message(s)') ? [...of('user_note'), ...of('user_note_delivered'), ...of('notice').filter((e) => e.code === 'notes_undelivered')]
          : of('notice').filter((e) => /invalid_decision|no_progress|stagnation|consult_failed|explore_repeat|explore_retry|ask_pushed_back/.test(e.code || ''));
    const events = candidates.filter((e) => Number.isSafeInteger(e.seq));
    finding.source = { runId: id, events: (events.length ? events : (finished && Number.isSafeInteger(finished.seq) ? [finished] : [])).map((e) => ({ seq: e.seq, type: e.type })) };
  }
  return { id, ev, started, finished, held, turns, verifies, findings, wall: end - start, lead: sum('lead'), worker: sum('worker'), verifyMs };
}

function analyseSnapshot(bytes, id) { return analyseEvents(id, parseLogSnapshot(bytes)); }
function analyse(runsDir, id) {
  const file = canonicalRun(runsDir, id).file;
  return analyseSnapshot(fs.readFileSync(file), id);
}

function report(a) {
  const out = [];
  const goal = one(a.started.goal, 120) || '(no goal recorded)';
  out.push(`# Run ${a.id}`, '', `**Goal:** ${goal}`, '');
  const f = a.finished;
  out.push(`- Outcome: **${f ? f.status : a.held ? `held (the ${a.held.role}'s account stopped; resumable)` : 'unfinished (no run_finished: interrupted, or still running)'}**${f && f.outcome ? ` — ${one(f.outcome, 120)}` : !f && a.held ? ` — ${one(a.held.message, 120)}` : ''}`);
  out.push(`- Mode: ${a.started.work_mode || 'standard'} · rounds: ${f ? f.rounds : '?'}${a.started.limits ? ` of ${a.started.limits.max_rounds}` : ''} · worker limit: ${a.started.limits ? `${a.started.limits.worker_timeout} s` : '?'}`);
  const pct = (ms) => (a.wall ? `${Math.round((100 * ms) / a.wall)}%` : '–');
  out.push(`- Wall time ${mins(a.wall)}: lead ${mins(a.lead)} (${pct(a.lead)}), worker ${mins(a.worker)} (${pct(a.worker)}), verify ${mins(a.verifyMs)} (${pct(a.verifyMs)})`);
  if (f && f.cost) {
    const known = n => typeof n === 'number' && Number.isFinite(n) && n >= 0;
    const money = n => known(n) ? '$' + n.toFixed(2) : '未计量';
    const total = known(f.cost.lead) && known(f.cost.worker) ? f.cost.lead + f.cost.worker : null;
    out.push(`- Cost at API prices: ${money(total)} (lead ${money(f.cost.lead)} / worker ${money(f.cost.worker)})`);
  }
  out.push('', '## Rounds', '', '| Round | Role | Time | Result | Detail |', '|---:|---|---:|---|---|');
  for (const x of a.turns) {
    const e = x.end;
    const result = x.role === 'lead' ? e.decision : e.ok ? 'ok' : 'FAILED';
    const detail = x.role === 'lead' ? (e.decision === 'delegate' ? e.title || e.task : e.decision === 'ask' ? e.question : e.summary) : (e.ok ? e.report : (e.problems || []).join('; '));
    out.push(`| ${x.round} | ${x.role} | ${mins(x.to - x.from)} | ${result} | ${cell(detail)} |`);
  }
  if (a.verifies.some((v) => v.status !== 'na')) {
    out.push('', '## Verification', '', '| Phase | Round | Result | Time |', '|---|---:|---|---:|');
    for (const v of a.verifies.filter((x) => x.status !== 'na')) out.push(`| ${v.phase} | ${v.round} | ${v.status} | ${mins(v.ms || 0)} |`);
  }
  out.push('', '## Findings', '');
  if (!a.findings.length) out.push('Nothing unusual found in the log.');
  for (const x of a.findings) out.push(`- ${x.level === 'bad' ? '❌' : x.level === 'warn' ? '⚠️' : 'ℹ️'} ${x.text}`);
  return out.join('\n');
}

// What the last N runs have in common: the patterns worth fixing first are the ones that repeat.
function summary(runsDir, ids) {
  const rows = [];
  const tally = new Map();
  for (const id of ids) {
    let a;
    try { a = analyse(runsDir, id); } catch { continue; }
    rows.push(a);
    for (const f of a.findings) {
      const key = f.text.replace(/^Round \d+: /, '').replace(/\d+(\.\d+)? (min|s)\b/g, 'N').replace(/`[^`]*`/g, '`…`').replace(/"[^"]*"/g, '"…"').slice(0, 90);
      const k = tally.get(key) || { level: f.level, n: 0, runs: new Set() };
      k.n++; k.runs.add(id); tally.set(key, k);
    }
  }
  const out = [`# The last ${rows.length} runs`, '', '| Run | Mode | Outcome | Rounds | Wall | Lead | Worker | Verify |', '|---|---|---|---:|---:|---:|---:|---:|'];
  for (const a of rows) out.push(`| ${a.id} | ${a.started.work_mode || 'standard'} | ${a.finished ? a.finished.status : a.held ? 'held' : 'unfinished'} | ${a.finished ? a.finished.rounds : '?'} | ${mins(a.wall)} | ${mins(a.lead)} | ${mins(a.worker)} | ${mins(a.verifyMs)} |`);
  const status = new Map();
  for (const a of rows) { const s = a.finished ? a.finished.status : a.held ? 'held' : 'unfinished'; status.set(s, (status.get(s) || 0) + 1); }
  out.push('', `Outcomes: ${[...status].map(([s, n]) => `${s} ${n}`).join(', ')}`, '', '## Recurring findings (most runs first)', '');
  const sorted = [...tally].sort((x, y) => y[1].runs.size - x[1].runs.size || y[1].n - x[1].n).slice(0, 25);
  if (!sorted.length) out.push('None.');
  for (const [text, k] of sorted) out.push(`- ${k.runs.size} run(s), ${k.n}×: ${k.level === 'bad' ? '❌' : k.level === 'warn' ? '⚠️' : 'ℹ️'} ${text}`);
  return out.join('\n');
}

function listRuns(runsDir) { return runIds(runsDir); }
module.exports = { analyse, analyseSnapshot, parseLogSnapshot, report, summary, listRuns, canonicalRun };
