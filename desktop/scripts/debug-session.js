'use strict';
// Debug helper: start one real role the way the app does, wait until it is ready, send a trivial message and show the
// screen before and after. usage: node scripts/debug-session.js <claude|codex|agy> <lead|worker>
const fs = require('node:fs');
const path = require('node:path');
const { buildLaunch } = require('../src/engines');
const { AgentSession } = require('../src/pty-session');
const { createHookSnapshot } = require('../src/hook-snapshot');
const MODEL = { claude: 'claude-haiku-5-5', codex: 'gpt-6-luna', agy: 'gemini-3.8-flash-low' };

const [engine, role] = process.argv.slice(2);
if (!MODEL[engine] || !['lead', 'worker'].includes(role)) { console.error('usage: node scripts/debug-session.js <claude|codex|agy> <lead|worker>'); process.exit(2); }
const ws = require('./test-sandbox').fixturePath('term-real');
fs.mkdirSync(ws, { recursive: true });
const dir = path.join(ws, '..', '.sess', 'debug-' + Date.now());
fs.mkdirSync(dir, { recursive: true });
// Claude starts only with a verified hook snapshot outside the workspace, as the app makes one per session (hook-snapshot.js).
const hookSnapshot = createHookSnapshot(dir);
const launch = buildLaunch({
  engine, role, workspace: ws, model: MODEL[engine], effort: 'low', speed: 'standard', network: false,
  paths: { events: path.join(dir, 'events.jsonl'), audit: path.join(dir, 'audit.jsonl'), guardConfig: path.join(dir, 'guard.json'), hooks: hookSnapshot.files, hookSnapshot },
});
console.log('ARGS:', JSON.stringify(launch.args));
const s = new AgentSession({ role, engine, launch, acceptMs: 25000, autoTrust: true });
const show = (label) => console.log(`--- screen (${label}) state=${s.state} attention=${s.attention}\n` + s.screenText().split('\n').filter((l) => l.trim()).map((l) => '  | ' + l).join('\n'));
s.start();
(async () => {
  try {
    await s.waitReady(60000);
    show('ready');
    const marker = '[orchestra:debug:' + role + ':1]';
    const p = s.submit(`${marker}\nReply with the single word PONG.`, { marker, timeoutMs: 90000 });
    await new Promise((r) => setTimeout(r, 6000));
    show('6s after sending');
    const res = await p;
    console.log('REPLY:', JSON.stringify(res.text));
  } catch (e) {
    show('on error');
    console.log('ERROR:', e.message);
  } finally { s.kill(); setTimeout(() => process.exit(0), 500); }
})();
