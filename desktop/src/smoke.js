'use strict';
// Test hook: open the real window with scripted stand-ins for the two terminals, drive it like a person (or directly),
// then dump DOM facts and a screenshot, and exit. Enabled only by the ORCH_SMOKE_CONFIG environment variable.
const fs = require('node:fs');
const { app } = require('electron');

exports.run = ({ win, manager, RUNS_DIR, runtimeHost, capabilities, ctx }) => {
  // Two ways out for a test. quit(code): the app's own quit path (before-quit -> every terminal closed and awaited -> exit), then
  // exit with `code` (app.quit alone exits 0 whatever process.exitCode says). forceExit(code): kill the terminals without waiting
  // and app.exit; the host is marked as exiting first, or main.js would reopen each window app.exit destroys and never exit.
  const quit = (code) => { app.once('will-quit', () => app.exit(code)); app.quit(); };
  const forceExit = (code, m = manager) => {
    runtimeHost.beginForcedExit();
    try { m.kill(); } catch { /* exiting anyway */ }
    setTimeout(() => app.exit(code), 300);
  };
  // another script drives the window instead (scripts/tour.js: screenshots of every state, for a visual review)
  if (process.env.ORCH_SMOKE_DRIVER) return require(process.env.ORCH_SMOKE_DRIVER).run({ win, manager, RUNS_DIR, app, runtimeHost, quit, forceExit });
  // 小屏幕（如 GitHub 的测试机）会把窗口压小，面板尺寸检查就会失败，所以固定测试窗口的大小。
  win.setContentSize(1440, 840);
  const config = JSON.parse(fs.readFileSync(process.env.ORCH_SMOKE_CONFIG, 'utf8'));
  const out = process.env.ORCH_SMOKE_OUT;
  const png = process.env.ORCH_SMOKE_PNG;
  const finish = (code, extra = {}) => {
    fs.writeFileSync(out, JSON.stringify({ code, ...extra }, null, 2));
    if (process.env.ORCH_SMOKE_QUIT) {
      process.exitCode = code;
      if (process.env.ORCH_SMOKE_LIFECYCLE === '1') app.once('will-quit', () => {
        const runtimeShutdown = { ...(capabilities && capabilities.status ? capabilities.status() : { closed: false, inflight: -1, workers: -1 }), runtimeShutdownComplete: runtimeHost.shutdownComplete };
        const valid = runtimeShutdown.closed && runtimeShutdown.inflight === 0 && runtimeShutdown.workers === 0 && runtimeShutdown.runtimeShutdownComplete;
        fs.writeFileSync(out, JSON.stringify({ code: valid ? code : 1, ...extra, facts: { ...(extra.facts || {}), runtimeShutdown } }, null, 2));
        if (!valid) process.exitCode = 1;
      });
      app.quit(); return;
    }     // the real quit path: before-quit -> terminals closed and awaited -> exit
    forceExit(code);                                    // app.exit() skips the normal shutdown, which would have closed the terminals
  };
  const ui = {};                                                  // facts gathered while driving the form
  const timer = setTimeout(() => finish(2, { error: 'smoke test timed out' }), Number(process.env.ORCH_SMOKE_TIMEOUT_MS) || 120000);
  // a script that throws in the page comes back with its own message and stack (Electron alone only says "Script failed to execute")
  const js = async (code) => {
    const r = await win.webContents.executeJavaScript(`(async () => { try { return { ok: await (${code}) }; } catch (e) { return { error: String((e && e.stack) || e) }; } })()`);
    if (r && r.error) throw new Error(`page script failed: ${r.error}`);
    return r && r.ok;
  };
  const wait = (ms) => new Promise((r) => setTimeout(r, ms));
  let startCalls = 0;
  if (process.env.ORCH_SMOKE_LIFECYCLE === '1') {
    const startRun = manager.startRun.bind(manager);
    manager.startRun = (...args) => { startCalls++; return startRun(...args); };
  }
  const exerciseBackgroundWindow = async () => {
    if (process.env.ORCH_SMOKE_LIFECYCLE !== '1') return;
    if (!manager.running || !manager.conductor) throw new Error('lifecycle probe did not catch a running task');
    const runId = manager.conductor.runId, owner = manager.owner, termDataListeners = manager.listenerCount('term-data');
    win.close();
    for (let i = 0; i < 40 && win.isVisible(); i++) await wait(50);
    if (win.isVisible() || !manager.running) throw new Error('closing the window did not hide it while keeping the run active');
    if (!runtimeHost.showWindow(ctx)) throw new Error('same runtime window could not be restored');
    await wait(100);
    if (manager.owner !== owner || manager.conductor?.runId !== runId || startCalls !== 1) throw new Error('restoration changed ownership or dispatched a duplicate run');
    if (manager.listenerCount('term-data') !== termDataListeners || ctx.flushTimer) throw new Error('visibility changes duplicated listeners or retained a hidden flush timer');
    ui.runtimeLifecycle = { hiddenKeptRun: true, restoredSameRun: true, startCalls, listenerCountStable: true, timerCleared: true, owner, runId };
  };

  // The person minimizes the window while the task runs and restores it from the taskbar after it ended: the page must show the end
  // (a minimized window is not "visible", and its events were once dropped; 2026-10-26).
  const minimizeDuringRun = () => {
    if (process.env.ORCH_SMOKE_LIFECYCLE === '1') return;
    win.minimize();
    ui.minimizedDuringRun = win.isMinimized();
  };

  win.webContents.once('did-finish-load', () => {
    manager.once('run-exit', async () => {
      if (win.isMinimized()) { ui.endedWhileMinimized = true; win.restore(); }
      await wait(2500);                                           // let the page paint the last events
      try {
        const facts = await js(`(() => {
          const q = (s) => document.querySelectorAll(s).length;
          const rect = (s) => document.querySelector(s).getBoundingClientRect();
          const txt = (s) => (document.querySelector(s) || {}).textContent || '';
          const a = rect('#pane-lead'), b = rect('#pane-worker');
          return {
            title: document.title,
            status: txt('#status'),
            paneStates: txt('#st-lead') + '|' + txt('#st-worker'),
            leadTerm: window.__termText('lead'), workerTerm: window.__termText('worker'),
            leaderCards: q('#feed .card.leader'), executorCards: q('#feed .card.executor'),
            sentMessages: q('#feed details.sent'), notices: q('#feed .notice'),
            banner: txt('#feed .banner'), bannerText: txt('#feed .banner .sub'), feedText: txt('#feed'),
            tokensText: txt('#stat-tokens'), quotaLine: txt('#bd-worker'),
            boundsRows: q('#bounds .check-row'), boundsOk: q('#bounds .lvl.ok'), boundsText: txt('#bounds'),
            diffLines: q('#diff div'), chips: q('#feed .chip'),
            blocked: txt('#stat-blocked'), round: txt('#stat-round'),
            paneSplit: a.right <= b.left + 1 && Math.abs(a.width - b.width) < 4 && a.width > 400,
            termsDrawn: q('.xterm') === 2 && rect('#term-lead').height > 150 && rect('#term-worker').height > 150,
            composerVisible: rect('#f-goal').height > 0 && rect('#f-goal').bottom <= window.innerHeight,
            // the pickers sit in a pop-up under the model name shown in each terminal's header
            pickers: ['lead','worker'].every((r) => rect('#pick-'+r).height > 0 && /\\S/.test(txt('#pick-'+r)) && ['engine','model','effort','speed'].every((p) => document.getElementById(r+'-'+p))),
            boundaryLines: txt('#bd-lead') + ' || ' + txt('#bd-worker'),
            bodyOverflowX: document.documentElement.scrollWidth > document.documentElement.clientWidth,
            startEnabledAfter: !document.getElementById('btn-start').disabled && document.getElementById('btn-stop').disabled,
            terminalsButton: txt('#btn-terminals'),
            orchKeys: Object.keys(window.orch || {}).sort(),
            hasRequire: typeof require !== 'undefined', hasProcess: typeof process !== 'undefined',
            injected: typeof window.pwned !== 'undefined' || q('#feed script') > 0,
            reportVerdict: txt('#report .verdict-title'), reportChecks: q('#report .checklist li'), reportFiles: q('#report .files li'),
            envList: txt('#env-list'), envBarHidden: document.getElementById('env-bar').hidden,
            resumeBarHidden: document.getElementById('resume-bar').hidden, phaseOn: q('#phase li.on'), modalHidden: document.getElementById('modal').hidden,
          };
        })()`);
        // The real preload / IPC boundary, with actual persisted metrics (UI mocks cannot prove this path).
        ui.diagnostics = await js(`window.orch.diagnostics().then((r) => {
          if (!r.ok) throw new Error(r.error);
          const d = r.value;
          return { logicalCpus: d.runtime.logicalCpus, sampled: d.recent.sampled, verified: d.recent.verified,
            leadCalls: d.recent.turns.lead.calls, workerCalls: d.recent.turns.worker.calls, checks: d.recent.verification.checks,
            privateFields: /"(goal|workspace|prompt|command|output|env|token)"\\s*:/.test(JSON.stringify(d)) };
        })`);
        // the verify panel (its body sits in a wrapper that must be shown too)
        await js(`document.getElementById('tab-verify').click()`);
        await wait(200);
        Object.assign(ui, await js(`({ verifyHead: document.getElementById('verify-head').textContent,
          verifyVisible: document.getElementById('verify-out').getBoundingClientRect().height > 20,
          verifyOpenShown: !document.getElementById('verify-open').hidden })`));
        await js(`document.getElementById('tab-report').click()`);
        await wait(300);
        win.webContents.invalidate();                              // repaint now: a covered window may hold an old frame
        await wait(300);
        const image = await win.webContents.capturePage();
        fs.writeFileSync(png, image.toPNG());
        // look at the whole run's diff, then take the run back through the app's own confirmation dialog
        // the banner's buttons come with the delivery report; a slow machine can still be drawing them (one flaky run, 2026-10-22)
        for (let i = 0; i < 40 && !(await js(`Boolean(document.querySelector('.banner-actions button'))`)); i++) await wait(150);
        await js(`document.querySelector('.banner-actions button').click()`);
        await wait(1200);
        ui.wholeRunNote = await js(`document.getElementById('diff-note').textContent`);
        ui.wholeRunDiff = await js(`document.getElementById('diff').textContent`);
        ui.diffScopePressed = await js(`document.getElementById('diff-all').getAttribute('aria-pressed')`);
        await js(`document.querySelector('.banner-actions .danger').click()`);
        await wait(300);
        ui.undoAsked = await js(`!document.getElementById('modal').hidden && /撤销/.test(document.getElementById('modal-title').textContent)`);
        await js(`document.getElementById('modal-ok').click()`);
        await wait(1500);
        ui.undoNotice = await js(`document.getElementById('feed').textContent.includes('已撤销本次运行')`);
        ui.undoButton = await js(`document.querySelector('.banner-actions .danger').textContent`);
        // the conversation list: the run is an entry; starting a new conversation lets go of it, opening the entry brings back its
        // workspace and team and says that the next message carries on in it
        const dom = (code) => js(`(() => { const $ = (id) => document.getElementById(id); return ${code}; })()`);
        ui.threadItems = await dom(`document.querySelectorAll('#h-list .history-item').length`);
        ui.threadItemText = await dom(`(document.querySelector('#h-list .history-item') || {}).textContent || ''`);
        ui.chipAfterRun = await dom(`!$('thread-chip').hidden && $('thread-chip-text').textContent`);
        await js(`document.getElementById('h-new').click()`);
        await wait(300);
        ui.chipAfterNew = await dom(`$('thread-chip').hidden`);
        await js(`(() => { const w = document.getElementById('f-workspace'); w.value = ''; const e = document.getElementById('lead-engine'); e.value = 'codex'; e.dispatchEvent(new Event('change')); })()`);
        await js(`document.querySelector('#h-list .history-item').click()`);
        await wait(4000);
        ui.reopened = await dom(`({ chip: !$('thread-chip').hidden, terminalsOpen: $('st-lead').textContent !== '未启动' && $('st-worker').textContent !== '未启动', toast: [...document.querySelectorAll('#toasts > *')].map((e) => e.textContent).join(' | '), workspace: $('f-workspace').value, leadEngine: $('lead-engine').value, workerModel: $('worker-model-custom').value || $('worker-model').value,
          active: document.querySelectorAll('#h-list .history-item.active').length, placeholder: $('f-goal').placeholder })`);
        // a second window: its own (empty) terminals and run, the same conversation list, and the conversation open in the first
        // window marked as such; asking for it brings the first window forward instead of opening its agents twice
        const { BrowserWindow } = require('electron');
        await js(`window.orch.newWindow()`);
        for (let i = 0; i < 40 && BrowserWindow.getAllWindows().length < 2; i++) await wait(100);
        const second = BrowserWindow.getAllWindows().find((w) => w !== win);
        if (second) {
          if (second.webContents.isLoading()) await new Promise((r) => second.webContents.once('did-finish-load', r));
          await wait(800);
          ui.secondWindow = await second.webContents.executeJavaScript(`(async () => {
            const i = await window.orch.info();
            const l = await window.orch.listThreads({ limit: 10 });
            const t = l.items[0] || {};
            return { window: i.window, windows: i.windows, open: i.open, running: i.running, openIn: t.openIn, owner: t.owner,
              mark: (document.querySelector('#h-list .history-item .where') || {}).textContent || '', focused: await window.orch.focusWindow(t.owner) };
          })()`);
          ui.firstStillOwns = await js(`window.orch.listThreads({ limit: 10 }).then((l) => l.items[0] && l.items[0].openIn)`);
        }
        clearTimeout(timer);
        finish(0, { facts: { ...facts, ...ui } });
      } catch (e) {
        clearTimeout(timer);
        // where the window stood: events reach the page only while it shows this conversation (main.js wireSession)
        finish(1, { error: String(e), window: { visible: win.isVisible(), minimized: win.isMinimized(), hidden: Boolean(ctx && ctx.hidden), active: ctx && ctx.active, sessions: ctx ? [...ctx.sessions.keys()] : [], runOwner: manager.owner } });
      }
    });
    if (process.env.ORCH_SMOKE_UI) { driveForm(config).catch((e) => { clearTimeout(timer); finish(1, { error: String(e) }); }); return; }
    manager.startRun(config).then(exerciseBackgroundWindow).then(minimizeDuringRun).catch((e) => { clearTimeout(timer); finish(1, { error: e.message }); });
  });

  // Act like a person: press Send on the empty form (expect a message), fill the form, pick models, press Send.
  async function driveForm(cfg) {
    await js(`document.getElementById('btn-start').click()`);
    await wait(300);
    ui.errorOnEmpty = await js(`document.getElementById('form-error').hidden ? '' : document.getElementById('form-error').textContent`);
    ui.rolesBefore = await js(`document.getElementById('lead-engine').value + '/' + document.getElementById('worker-engine').value`);
    await js(`(() => {
      const set = (id, v, ev = 'change') => { const e = document.getElementById(id); e.value = v; e.dispatchEvent(new Event(ev)); };
      // a model that is not in the list is typed under "custom"
      const pick = (id, v) => { const s = document.getElementById(id); s.value = [...s.options].some((o) => o.value === v) ? v : '__custom'; s.dispatchEvent(new Event('change')); if (s.value === '__custom') set(id + '-custom', v, 'input'); };
      set('f-workspace', ${JSON.stringify(cfg.workspace)});
      set('f-verify', ${JSON.stringify(cfg.verify)});
      // the mode is picked from its menu like a person does (it fills the round preset, so the rounds are set after it)
      if (${JSON.stringify(cfg.mode || '')}) document.querySelector('#mode-list [data-mode=' + ${JSON.stringify(cfg.mode || '')} + ']').click();
      set('f-rounds', ${JSON.stringify(cfg.maxRounds)});
      set('f-verify-timeout', ${JSON.stringify(cfg.verifyTimeoutSec || 300)});
      for (const check of ${JSON.stringify(cfg.verifyChecks || [])}) {
        document.querySelector('[data-add-check]').click();
        const row = document.querySelector('[data-checks]').lastElementChild;
        for (const [field, value] of Object.entries({ name: check.name, command: check.command, timeout: check.timeoutMs / 1000 })) {
          const n = row.querySelector('[data-field=' + field + ']'); n.value = value; n.dispatchEvent(new Event('input'));
        }
      }
      set('f-goal', ${JSON.stringify(cfg.goal)}, 'input');
      set('lead-engine', ${JSON.stringify(cfg.lead.engine)});
      pick('lead-model', ${JSON.stringify(cfg.lead.model)});
      set('lead-effort', ${JSON.stringify(cfg.lead.effort)});
      set('lead-speed', ${JSON.stringify(cfg.lead.speed)});
      set('worker-engine', ${JSON.stringify(cfg.worker.engine)});
      pick('worker-model', ${JSON.stringify(cfg.worker.model)});
      set('worker-effort', ${JSON.stringify(cfg.worker.effort)});
      set('worker-speed', ${JSON.stringify(cfg.worker.speed)});
      const net = document.getElementById('worker-network'); net.checked = ${Boolean(cfg.worker.network)}; net.dispatchEvent(new Event('change'));
      document.getElementById('btn-start').click();
    })()`);
    // the run is "启动中" until its first event arrives (git set-up takes a moment on Windows), then "运行中"
    for (let i = 0; i < 40 && (await js(`document.getElementById('status').textContent`)) !== '运行中'; i++) await wait(150);
    ui.lockedWhileRunning = await js(`['f-workspace','f-verify','lead-engine','worker-model','btn-terminals'].every((id) => document.getElementById(id).disabled)
      && !document.getElementById('btn-stop').disabled && !document.getElementById('btn-kill').disabled`);
    ui.sendWhileRunning = await js(`document.getElementById('btn-start').textContent`);
    ui.promptStaysOpen = await js(`!document.getElementById('f-goal').disabled`);
    ui.promptClearedAfterSend = await js(`document.getElementById('f-goal').value === ''`);
    ui.statusWhileRunning = await js(`document.getElementById('status').textContent`);
    // a new conversation while this one runs: it starts next to it in this window, this one goes on in the background
    await js(`document.getElementById('h-new').click()`);
    await wait(700);
    ui.parallelInfo = await js(`window.orch.info().then((i) => ({ session: i.session, running: i.running }))`);
    for (let i = 0; i < 20 && !(await js(`document.querySelectorAll('#h-list .history-item .where').length`)); i++) await wait(150);
    ui.parallel = await js(`(() => ({ status: document.getElementById('status').textContent, send: document.getElementById('btn-start').textContent,
      tags: [...document.querySelectorAll('#h-list .history-item .where')].map((n) => n.textContent) }))()`);
    // back to it from the list (whether its run is still going or has just ended there)
    await js(`(document.querySelector('#h-list .history-item') || document.body).click()`);
    await wait(1500);
    ui.backTo = await js(`window.orch.info().then((i) => ({ session: i.session, feed: document.getElementById('feed').textContent }))`);
  }
};
