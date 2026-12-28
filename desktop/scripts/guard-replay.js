'use strict';
// Every shell command the guard refused in the run logs, replayed through the guard as it is now: which refusals would still
// happen. Made for changing the guard from evidence (see .claude/skills/orchestra-iterate/SKILL.md): run it before and after.
//
//   node scripts/guard-replay.js                 all runs in ../runs
//   node scripts/guard-replay.js --runs <dir>    another runs folder
//   node scripts/guard-replay.js --show          also print the part of each command around what was refused
//
// The audit keeps 300 characters of a command; the whole one is looked up in the worker's Claude transcript
// (~/.claude/projects/<workspace>/*.jsonl). A refusal whose command is not found there is listed as such. Read-only; it prints
// pieces of the commands, so treat its output like the logs themselves.
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { decide } = require('../src/hooks/guard');

const args = process.argv.slice(2);
const opt = (name) => { const i = args.indexOf(name); return i >= 0 ? args.splice(i, 2)[1] : undefined; };
const RUNS = path.resolve(opt('--runs') || path.join(__dirname, '..', '..', 'runs'));
const show = args.includes('--show');
const squash = (s) => String(s || '').replace(/\s+/g, ' ').trim();
// Claude Code's folder name for a workspace: every character that is not a letter or digit becomes '-'
const projectDir = (ws) => path.join(os.homedir(), '.claude', 'projects', ws.replace(/[^A-Za-z0-9]/g, '-'));

const refusals = [];
for (const id of fs.readdirSync(RUNS).sort()) {
  const file = path.join(RUNS, id, 'log.jsonl');
  if (!fs.existsSync(file)) continue;
  let started = null;
  for (const line of fs.readFileSync(file, 'utf8').split('\n')) {
    if (!line.includes('"run_started"') && !line.includes('"guard_blocked"')) continue;
    let e;
    try { e = JSON.parse(line); } catch { continue; }
    if (e.type === 'run_started') started = e;
    else if (e.type === 'guard_blocked' && ['Bash', 'PowerShell'].includes(e.tool) && e.subject && started) {
      refusals.push({ id, role: e.role, tool: e.tool, detail: e.detail, subject: e.subject, workspace: started.workspace, network: Boolean(started.worker && started.worker.network) });
    }
  }
}

// the whole commands, from the transcripts of each workspace
const wanted = new Map();
for (const r of refusals) wanted.set(squash(r.subject).slice(0, 150), null);
for (const dir of new Set(refusals.map((r) => projectDir(r.workspace)))) {
  if (!fs.existsSync(dir)) continue;
  for (const f of fs.readdirSync(dir).filter((x) => x.endsWith('.jsonl'))) {
    for (const line of fs.readFileSync(path.join(dir, f), 'utf8').split('\n')) {
      if (!line.includes('"tool_use"')) continue;
      let e;
      try { e = JSON.parse(line); } catch { continue; }
      for (const c of (e.message && Array.isArray(e.message.content) ? e.message.content : [])) {
        if (c.type !== 'tool_use' || !c.input || typeof c.input.command !== 'string') continue;
        const k = squash(c.input.command).slice(0, 150);
        if (wanted.has(k) && !wanted.get(k)) wanted.set(k, { command: c.input.command, cwd: e.cwd || null });
      }
    }
  }
}

let still = 0;
let missing = 0;
const out = ['| Run | Refused then | Now |', '|---|---|---|'];
const cell = (s) => squash(s).slice(0, 110).replace(/\|/g, '\\|');
for (const r of refusals) {
  const full = wanted.get(squash(r.subject).slice(0, 150));
  if (!full) { missing++; out.push(`| ${r.id} | ${cell(r.detail)} | (command not found in the transcripts) |`); continue; }
  const cfg = { role: r.role, workspace: r.workspace, network: r.network };
  let now;
  try { now = decide(cfg, r.tool, { command: full.command }, full.cwd || r.workspace); } catch (e) { now = ['deny', `guard error: ${e.message}`]; }
  if (now[0] === 'deny') still++;
  out.push(`| ${r.id} | ${cell(r.detail)} | ${now[0] === 'deny' ? `**still refused:** ${cell(now[1])}` : 'allowed'} |`);
  if (show && now[0] === 'deny') {
    const tok = (now[1].match(/\(([^)]*)\)\.$/) || [])[1];
    const i = tok ? full.command.indexOf(tok) : -1;
    if (i >= 0) out.push(`|  | context | \`${cell(full.command.slice(Math.max(0, i - 80), i + 40))}\` |`);
  }
}
console.log(`# Guard refusals replayed\n\n${refusals.length} refused shell command(s) in ${RUNS}; ${still} still refused now, ` +
  `${refusals.length - still - missing} allowed now, ${missing} not found in the transcripts.\n\n${out.join('\n')}`);
