'use strict';
// Driven by scripts/real-ui.js (ORCH_SMOKE_DRIVER + ORCH_SMOKE_REAL=1): the real window with the real Claude Code and Codex, run
// like a person would: choose the folder and cheap models, send new requests and "continue"s, and record every terminal that ends
// on its own (with its last screen and exit code) and every dialog seen while starting. Writes <OUT>/real-ui.json and screenshots.
const fs = require('node:fs');
const path = require('node:path');

exports.run = ({ win, manager, RUNS_DIR, app, quit, forceExit }) => {
  const OUT = process.env.ORCH_REAL_UI_OUT;
  const WS = process.env.ORCH_REAL_UI_WS;
  const PLAN = (process.env.ORCH_REAL_UI_PLAN || 'new,new,new,new,new,continue,continue').split(',');
  const RUN_MS = Number(process.env.ORCH_REAL_UI_RUN_MS || 360000);
  const roles = {
    lead: { engine: process.env.ORCH_REAL_UI_LEAD || 'claude', model: process.env.ORCH_REAL_UI_LEAD_MODEL || 'claude-haiku-5-5' },
    worker: { engine: process.env.ORCH_REAL_UI_WORKER || 'codex', model: process.env.ORCH_REAL_UI_WORKER_MODEL || 'gpt-6-luna' },
  };
  const facts = { plan: PLAN, roles, runs: [], unexpectedExits: [], dialogs: [], opens: 0, console: [] };
  const wait = (ms) => new Promise((r) => setTimeout(r, ms));
  const js = (code) => win.webContents.executeJavaScript(code);
  const until = async (code, ms) => { const end = Date.now() + ms; while (Date.now() < end) { if (await js(code)) return true; await wait(500); } return false; };
  const set = (id, v, ev = 'change') => js(`(() => { const e = document.getElementById(${JSON.stringify(id)}); if (!e) return false; if (e.type === 'checkbox') e.checked = ${JSON.stringify(v)}; else e.value = ${JSON.stringify(v)}; e.dispatchEvent(new Event('input', { bubbles: true })); e.dispatchEvent(new Event(${JSON.stringify(ev)}, { bubbles: true })); return true; })()`);
  const click = (sel) => js(`(() => { const e = document.querySelector(${JSON.stringify(sel)}); if (!e || e.disabled || e.hidden) return false; e.click(); return true; })()`);
  let shots = 0;
  const shot = async (name) => { try { const img = await win.webContents.capturePage(); fs.writeFileSync(path.join(OUT, `${String(++shots).padStart(2, '0')}-${name}.png`), img.toPNG()); } catch { /* screenshots are a convenience */ } };
  win.webContents.on('console-message', (e) => { const level = e.level !== undefined ? e.level : 0; if (level === 'error' || level >= 3) facts.console.push(String(e.message || '').slice(0, 300)); });
  const trace = (m) => { try { fs.appendFileSync(path.join(OUT, 'exit-trace.txt'), `${new Date().toISOString()} ${m}\n`); } catch { /* best effort */ } };
  process.on('exit', (c) => trace(`process exit ${c}`));
  // Leave through the app's own quit path (before-quit closes every terminal and waits for it), as a person's quit would, and record
  // how long it took. If it has not finished in QUIT_MS, record that (the launcher then fails) and force the exit.
  const QUIT_MS = Number(process.env.ORCH_REAL_UI_QUIT_MS || 60000);
  const save = () => fs.writeFileSync(path.join(OUT, 'real-ui.json'), JSON.stringify(facts, null, 2));
  const finish = (code) => {
    const t = Date.now();
    facts.quit = { path: 'app.quit', done: false };
    save();
    app.on('browser-window-created', () => trace('a window was opened while quitting'));
    app.once('will-quit', () => { facts.quit = { path: 'app.quit', done: true, ms: Date.now() - t }; save(); trace(`will-quit after ${Date.now() - t} ms`); });
    trace('finish: app.quit');
    quit(code);
    setTimeout(() => {
      facts.quit = { path: 'forced', done: false, ms: Date.now() - t };
      save();
      trace(`quit path not done after ${QUIT_MS} ms; forcing the exit`);
      forceExit(code);
    }, QUIT_MS);
  };

  // every terminal the manager opens: dialogs while it starts, and an end nobody asked for
  const watched = new WeakSet();
  const watch = () => {
    for (const [role, s] of Object.entries(manager.sessions || {})) {
      if (!s || watched.has(s)) continue;
      watched.add(s); facts.opens++;
      const openedAt = Date.now();
      s.on('dialog', (d) => { if (d) facts.dialogs.push({ role, kind: d.kind, question: String(d.question || '').split('\n')[0], options: d.options.map((o) => o.label), state: s.state, afterMs: Date.now() - openedAt }); });
      s.on('exit', (e) => {
        if (s.killRequested) return;
        facts.unexpectedExits.push({ role, exit: e, stateBefore: s.readyAt ? 'was ready' : 'never ready', afterMs: Date.now() - openedAt, screen: s.screenText().split('\n').filter((l) => l.trim()).slice(-16) });
      });
    }
  };
  manager.on('term-state', watch);
  const lastRunStatus = () => {
    try {
      const dirs = fs.readdirSync(RUNS_DIR).filter((d) => /^\d{8}-\d{6}/.test(d)).sort();
      const id = dirs[dirs.length - 1];
      const lines = fs.readFileSync(path.join(RUNS_DIR, id, 'log.jsonl'), 'utf8').trim().split('\n').map((l) => JSON.parse(l));
      const end = lines.find((e) => e.type === 'run_finished');
      return { runId: id, status: end ? end.status : null, outcome: end ? String(end.outcome || '').slice(0, 200) : null, rounds: end ? end.rounds : null, notices: lines.filter((e) => e.type === 'notice').map((e) => e.code) };
    } catch (e) { return { error: e.message }; }
  };

  win.webContents.once('did-finish-load', async () => {
    try {
      win.setSize(1440, 900);
      await wait(1500);
      await set('f-workspace', WS);
      await wait(600);
      for (const role of ['lead', 'worker']) {
        await set(`${role}-engine`, roles[role].engine); await wait(200);
        await js(`(() => { const s = document.getElementById('${role}-model'); if (![...s.options].some((o) => o.value === '__custom')) s.add(new Option('custom', '__custom')); })()`);
        await set(`${role}-model`, '__custom'); await wait(100);
        await set(`${role}-model-custom`, roles[role].model, 'input');
        await set(`${role}-effort`, 'low');
        await set(`${role}-speed`, 'standard');
      }
      await set('f-confirm', false);
      await shot('configured');
      for (let i = 0; i < PLAN.length; i++) {
        // a plan entry: kind[:mode[:verify]]   kind new|continue, mode fast|quick|standard|explore, verify pass|fail|none
        const [kind, runMode = '', verify = ''] = PLAN[i].split(':');
        if (kind === 'new') { await click('#h-new'); await wait(800); }
        if (runMode) { await click('#f-mode'); await wait(200); await click(`.mode-item[data-mode="${runMode}"]`); await wait(200); }
        const target = kind === 'new' ? `note${i}.txt` : `done${i}.txt`;
        if (verify) await set('f-verify', verify === 'pass' ? `node -e "process.exit(require('fs').existsSync('${target}')?0:1)"` : verify === 'fail' ? 'node -e "process.exit(1)"' : '', 'input');
        const goal = kind === 'new' ? `在当前文件夹里创建文件 note${i}.txt，内容只有一行 ok${i}。不要做别的事。` : `继续：再创建 done${i}.txt，内容只有一行 ok。不要做别的事。`;
        await set('f-goal', goal, 'input');
        const t = Date.now();
        let exited = false;
        const onExit = () => { exited = true; };
        manager.once('run-exit', onExit);
        await click('#btn-start');
        await wait(2500);
        await shot(`run${i}-${kind}-started`);
        // the lead may ask: the person here lets the lead decide, as the brief says (never wait for a real person)
        const visible = (id) => js(`(() => { const e = document.getElementById(${JSON.stringify(id)}); return Boolean(e && e.offsetParent !== null && !e.disabled); })()`).catch(() => false);
        let ended = false, asked = 0;
        const end = Date.now() + RUN_MS;
        while (Date.now() < end) {
          if (await visible('btn-q-decide')) { asked++; await click('#btn-q-decide'); await wait(1500); }
          if (await visible('btn-approve')) await click('#btn-approve');
          if (exited && !manager.running) { ended = true; break; }
          await wait(1000);
        }
        manager.removeListener('run-exit', onExit);
        if (asked) facts.runs.push({ i, note: `lead asked ${asked} time(s); let the lead decide` });
        if (!ended) { await click('#btn-stop'); await wait(5000); }
        await wait(1500);
        await shot(`run${i}-${kind}-ended`);
        const shown = await js(`document.getElementById('status').textContent`);
        const error = await js(`document.getElementById('form-error').hidden ? '' : document.getElementById('form-error').textContent`);
        facts.runs.push({ i, kind, mode: runMode || 'default', verify: verify || 'default', ms: Date.now() - t, ended, shown, error, ...lastRunStatus(), file: fs.existsSync(path.join(WS, target)) });
        save();
      }
      finish(0);
    } catch (e) {
      facts.error = String(e && e.stack || e);
      finish(1);
    }
  });
};
