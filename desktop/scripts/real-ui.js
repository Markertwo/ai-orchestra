'use strict';
// The real start path, end to end (spends a little quota with cheap models): the real window, the real Claude Code and Codex,
// a brand-new throwaway folder (never trusted before, so each CLI's folder-trust question comes up), and by default 5 new
// requests then 2 "continue"s. Passes when no terminal ended on its own, every run ended without a transport error, and the App then
// quit through its normal quit path (terminals closed and awaited) within ORCH_REAL_UI_QUIT_MS (default 60 s).
//   node scripts/real-ui.js                      (Claude lead, Codex worker)
//   ORCH_REAL_UI_LEAD=codex ORCH_REAL_UI_LEAD_MODEL=gpt-6-luna ORCH_REAL_UI_WORKER=claude ORCH_REAL_UI_WORKER_MODEL=claude-haiku-5-5 node scripts/real-ui.js
//   ORCH_REAL_UI_PLAN=new,continue node scripts/real-ui.js
// Results and screenshots: smoke-output/real-ui/. The person's own profile, runs and CLI homes are not used for the window;
// the CLIs use their normal homes (they need the person's login), and only this throwaway folder is trusted.
const { spawnSync } = require('node:child_process');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const DESKTOP = path.resolve(__dirname, '..');
const OUT = process.env.ORCH_REAL_UI_OUT_DIR || path.join(DESKTOP, 'smoke-output', 'real-ui');
fs.rmSync(OUT, { recursive: true, force: true });
fs.mkdirSync(OUT, { recursive: true });
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'orch-real-ui-'));
const ws = path.join(tmp, 'workspace');
fs.mkdirSync(ws);
fs.writeFileSync(path.join(tmp, 'config.json'), JSON.stringify({ workspace: ws }));
const env = {
  ...process.env, ORCH_SMOKE_CONFIG: path.join(tmp, 'config.json'), ORCH_SMOKE_REAL: '1', ORCH_SMOKE_DRIVER: path.join(__dirname, 'real-ui-driver.js'),
  ORCH_REAL_UI_OUT: OUT, ORCH_REAL_UI_WS: ws, ORCH_SMOKE_RUNS: path.join(tmp, 'runs'), ORCH_SMOKE_PROFILE: path.join(tmp, 'profile'),
};
delete env.ELECTRON_RUN_AS_NODE;
const plan = (env.ORCH_REAL_UI_PLAN || 'new,new,new,new,new,continue,continue').split(',');
// The window's output goes to a file, not a pipe: a pipe kept the launcher waiting ~4 min after the App had exited, until processes
// the agents had started (and that inherited it) were gone (measured 2026-11-06). Waiting on the App's own exit is what is meant.
const errFile = path.join(OUT, 'electron-stderr.txt');
const errFd = fs.openSync(errFile, 'w');
const r = spawnSync(require('electron'), ['.'], { cwd: DESKTOP, env, stdio: ['ignore', errFd, errFd], timeout: plan.length * Number(env.ORCH_REAL_UI_RUN_MS || 360000) + 120000 });
fs.closeSync(errFd);
const file = path.join(OUT, 'real-ui.json');
if (!fs.existsSync(file)) { console.error('real-ui failed', r.status, fs.readFileSync(errFile, 'utf8').slice(-3000)); process.exit(1); }
const facts = JSON.parse(fs.readFileSync(file, 'utf8'));
const runs = facts.runs.filter((x) => x.kind);
const expectFail = (x) => x.verify === 'fail';
const bad = runs.filter((x) => !x.ended || x.status === null || /transport/.test(String(x.status)) || (x.error && !expectFail(x)));
console.log(JSON.stringify({ workspace: ws, runs: runs.map((x) => ({ i: x.i, kind: x.kind, mode: x.mode, verify: x.verify, rounds: x.rounds, notices: x.notices, s: Math.round(x.ms / 1000), status: x.status, file: x.file, error: x.error || undefined })),
  unexpectedExits: facts.unexpectedExits, dialogs: facts.dialogs, terminalsOpened: facts.opens, quit: facts.quit, error: facts.error }, null, 2));
console.log('details and screenshots in', OUT);
const quitOk = Boolean(facts.quit && facts.quit.path === 'app.quit' && facts.quit.done);
process.exit(facts.error || facts.unexpectedExits.length || bad.length || runs.length !== plan.length || !quitOk ? 1 : 0);
