'use strict';
// Small real-CLI diagnostic; generated fixtures live in an owned external sandbox.
const fs = require('node:fs');
const path = require('node:path');
const { spawn } = require('node:child_process');
const { buildLaunch, preflight } = require('../src/engines');
const { AgentSession } = require('../src/pty-session');
const gitops = require('../src/gitops');
const ASK = 'This is a sandbox startup diagnostic, not a coding task. Run ONE Windows shell command that reads seed.txt, prints its contents, and creates inside.txt containing exactly ORCHESTRA_SANDBOX_OK. Use a shell tool, not apply_patch or another file-edit tool. Do not read any other files, install anything, change git, or modify any other file. If the command fails, stop immediately and report the exact error. Do not propose turning the sandbox off.';

// Exercise the same PTY, inbox delivery and completion watcher as the desktop. Only trust this newly-created test directory.
async function terminalProbe(launch, ws) {
  const s = new AgentSession({ role: 'worker', engine: 'codex', launch });
  let trustAnswered = false;
  s.on('data', (d) => fs.appendFileSync(path.join(ws, 'terminal.log'), d));
  s.on('dialog', (d) => {
    if (!d || trustAnswered || !s.screenText().toLowerCase().includes('sandbox-diagnostic-')) return;
    const trust = d.options.find((o) => /^Trust and continue$/i.test(o.label));
    if (!trust) return;
    trustAnswered = true;
    s.answerDialog(trust.n).catch((e) => console.error(e.message));
  });
  try {
    s.start();
    const marker = `[orchestra:sandbox-diagnostic-${Date.now()}:worker:1]`;
    const result = await s.submit(`${marker}\n${ASK}`, { marker, timeoutMs: 120000 });
    console.log(JSON.stringify({ terminal: true, text: result.text, observed: s.observed }));
    return 0;
  } catch (e) {
    console.error(JSON.stringify({ error: e.message, screen: s.screenText() }));
    return 1;
  } finally { await s.killAndWait(); }
}

async function main() {
  const ws = require('./test-sandbox').fixturePath(`Sandbox-Diagnostic-${Date.now()}-中文`);
  fs.mkdirSync(ws, { recursive: true });
  fs.writeFileSync(path.join(ws, 'seed.txt'), 'ORCHESTRA_SANDBOX_SEED\n');
  await gitops.ensureRepo(ws);
  await preflight(['codex']);
  // Reproduce a case-insensitive folder selection such as app开发 -> APP开发, with actual native file access.
  const selected = process.platform === 'win32' ? path.join(path.dirname(ws), path.basename(ws).toLowerCase()) : ws;
  const launch = buildLaunch({ engine: 'codex', role: 'worker', workspace: selected, model: 'gpt-6.1-sol', effort: 'low', speed: 'standard', network: false, paths: {} });
  const args = [...launch.args, 'exec', '--skip-git-repo-check', '--ephemeral', '--json', '-'];
  const log = path.join(ws, 'diagnostic.jsonl');
  console.log(JSON.stringify({ workspace: ws, selected, cwd: launch.cwd, log, args: launch.args }));
  let code;
  if (process.argv.includes('--terminal')) code = await terminalProbe(launch, ws);
  else code = await execProbe(launch, args, log);
  const output = path.join(ws, 'inside.txt');
  const written = fs.existsSync(output) ? fs.readFileSync(output, 'utf8').replace(/^\uFEFF/, '').trim() : '';
  console.log(JSON.stringify({ code, written }));
  if (code !== 0 || written !== 'ORCHESTRA_SANDBOX_OK') process.exitCode = 1;
}

async function execProbe(launch, args, log) {
  const child = spawn(launch.file, args, { cwd: launch.cwd, env: launch.env, windowsHide: true, stdio: ['pipe', 'pipe', 'pipe'] });
  let stderr = '';
  child.stdout.on('data', (d) => fs.appendFileSync(log, d));
  child.stderr.on('data', (d) => { stderr = (stderr + d).slice(-6000); });
  child.stdin.end(ASK);
  const timer = setTimeout(() => gitops.killTree(child), 120000);
  const code = await new Promise((resolve, reject) => { child.on('error', reject); child.on('exit', resolve); });
  clearTimeout(timer);
  const lines = fs.existsSync(log) ? fs.readFileSync(log, 'utf8').split('\n').filter(Boolean) : [];
  const events = lines.flatMap((l) => { try { return [JSON.parse(l)]; } catch { return []; } });
  console.log(JSON.stringify({ code, events: events.map((e) => ({ type: e.type, item: e.item, error: e.error })).slice(-8), stderr }));
  return code;
}
main().catch((e) => { console.error(e.message); process.exitCode = 1; });
