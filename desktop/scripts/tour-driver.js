'use strict';
// Driven by scripts/tour.js (through the smoke hook): one person's day with the app, one screenshot per state.
const fs = require('node:fs');
const path = require('node:path');
const { BrowserWindow, nativeTheme } = require('electron');

exports.run = ({ win, manager, app, forceExit }) => {
  const OUT = process.env.ORCH_TOUR_OUT;
  const WS = process.env.ORCH_TOUR_WS;
  const notes = { console: [], steps: [], facts: {} };
  const wait = (ms) => new Promise((r) => setTimeout(r, ms));
  const js = (code, w = win) => w.webContents.executeJavaScript(code);
  const watchConsole = (w, name) => w.webContents.on('console-message', (e) => {
    const level = e.level !== undefined ? e.level : e;                      // (the event's shape differs between Electron versions)
    const msg = e.message !== undefined ? e.message : arguments[2];
    if (level === 'warning' || level === 'error' || level >= 2) notes.console.push(`${name}: ${msg}`);
  });
  watchConsole(win, 'w1');
  let n = 0;
  async function shot(name, w = win) {
    w.webContents.invalidate();
    await wait(250);
    const img = await w.webContents.capturePage();
    const file = `${String(++n).padStart(2, '0')}-${name}.png`;
    fs.writeFileSync(path.join(OUT, file), img.toPNG());
    notes.steps.push(file);
  }
  const until = async (code, ms = 30000) => { const end = Date.now() + ms; while (Date.now() < end) { if (await js(code)) return true; await wait(150); } return false; };
  const set = (id, v, ev = 'change') => js(`(() => { const e = document.getElementById(${JSON.stringify(id)}); if (e.type === 'checkbox') e.checked = ${JSON.stringify(v)}; else e.value = ${JSON.stringify(v)}; e.dispatchEvent(new Event('input')); e.dispatchEvent(new Event(${JSON.stringify(ev)})); })()`);
  const click = (sel) => js(`document.querySelector(${JSON.stringify(sel)}).click()`);
  const finish = (code) => {
    fs.writeFileSync(path.join(OUT, 'notes.json'), JSON.stringify(notes, null, 2));
    forceExit(code);
  };

  win.webContents.once('did-finish-load', async () => {
    try {
      win.setSize(1440, 900);
      await wait(1500);
      await shot('first-start');
      await set('f-workspace', WS);
      await wait(800);
      await shot('workspace-chosen');
      await click('#btn-settings'); await wait(300);
      await set('f-verify', 'python -m unittest -q');
      await set('f-confirm', true);
      await shot('settings');
      await click('#sheet-close'); await wait(200);
      await click('#pick-lead'); await wait(250);
      await shot('role-picker');
      await js(`document.body.dispatchEvent(new PointerEvent('pointerdown', { bubbles: true }))`); await wait(150);
      await set('f-goal', '让 todo.py 的 add 不再重复添加同一项，并补一个单元测试', 'input');
      await shot('ready-to-send');
      await click('#btn-start');
      await wait(2500);
      await shot('running');
      notes.facts.approvalShown = await until(`!document.getElementById('approval').hidden`, 40000);
      await shot('approval');
      // a reload while the task waits: the approval must come back
      win.webContents.reload();
      await new Promise((r) => win.webContents.once('did-finish-load', r));
      await wait(1500);
      notes.facts.approvalAfterReload = await js(`!document.getElementById('approval').hidden`);
      await shot('approval-after-reload');
      await click('#btn-approve');
      const ended = await until(`!document.getElementById('btn-start').disabled && document.getElementById('status').textContent !== '运行中'`, 60000);
      notes.facts.ended = ended;
      await wait(1500);
      await shot('delivered');
      await click('#tab-log'); await wait(300);
      await js(`document.getElementById('feed').scrollTop = 0`);
      await shot('log-top');
      await js(`document.getElementById('feed').scrollTop = 1e9`);
      await shot('log-bottom');
      await click('#tab-diff'); await wait(200);
      await click('#diff-all'); await wait(1200);
      await set('diff-search', 'items', 'input'); await wait(200);
      await shot('diff');
      await click('#tab-verify'); await wait(300);
      await shot('verify');
      await click('#tab-bounds'); await wait(300);
      await shot('bounds');
      notes.facts.statusText = await js(`document.getElementById('status').textContent`);
      notes.facts.title = await js(`document.title`);
      notes.facts.history = await js(`[...document.querySelectorAll('#h-list .history-item')].map((n) => n.textContent)`);
      // a narrow window, then dark mode
      win.setSize(1000, 680); await wait(800);
      await shot('narrow');
      win.setSize(1440, 900);
      nativeTheme.themeSource = 'dark'; await wait(800);
      await shot('dark');
      nativeTheme.themeSource = 'light'; await wait(300);
      // a second window
      await js(`window.orch.newWindow()`);
      let second = null;
      for (let i = 0; i < 40 && !second; i++) { await wait(100); second = BrowserWindow.getAllWindows().find((w) => w !== win) || null; }
      if (second) {
        watchConsole(second, 'w2');
        if (second.webContents.isLoading()) await new Promise((r) => second.webContents.once('did-finish-load', r));
        second.setSize(1440, 900);
        await wait(1500);
        await shot('second-window', second);
        // the same folder in the second window, a run going in the first is not needed: the list marks the conversation
        notes.facts.secondList = await js(`[...document.querySelectorAll('#h-list .history-item')].map((n) => n.textContent)`, second);
        await js(`(() => { const e = document.getElementById('f-workspace'); e.value = 'C:\\\\no\\\\such\\\\folder'; e.dispatchEvent(new Event('input')); e.dispatchEvent(new Event('change')); })()`, second);
        await js(`(() => { const g = document.getElementById('f-goal'); g.value = 'x'; g.dispatchEvent(new Event('input')); document.getElementById('btn-start').click(); })()`, second);
        await wait(1200);
        await shot('missing-folder', second);
        notes.facts.missingFolderError = await js(`document.getElementById('form-error').textContent`, second);
        second.destroy();
      }
      // the empty state of a new conversation after all that
      await click('#h-new'); await wait(600);
      await shot('new-conversation');
      finish(0);
    } catch (e) {
      notes.error = String(e && e.stack || e);
      finish(1);
    }
  });
};
