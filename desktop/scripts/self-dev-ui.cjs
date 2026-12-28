'use strict';
const { app, BrowserWindow, ipcMain } = require('electron');
const fs = require('node:fs');
const path = require('node:path');
const assert = require('node:assert/strict');
const { sha } = require('../src/self-dev-files');
const [target, feature = 'baseline', output] = process.argv.slice(2);
const RID = '20261023-111111-000001';
const calls = [];
const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));
const API = [...fs.readFileSync(path.join(__dirname, '../src/preload.js'), 'utf8').matchAll(/^ {2}(\w+): /gm)]
  .map(match => match[1]);
process.env.ORCH_UI_API = API.join(',');
fs.mkdirSync(output, { recursive: true });
fs.mkdirSync(path.join(output, 'profile'), { recursive: true });
app.setPath('userData', path.join(output, 'profile'));
const defaults = { info: {}, listCatalog: {}, listThreads: { items: [], more: false }, interruptedRuns: [],
  getReport: { ok: true, value: null }, jobsList: { ok: true, value: [] }, loadHistory: [],
  envCheck: { ok: true, value: { items: [], checkedAt: new Date().toISOString() } } };
ipcMain.handle('ui:call', (_event, name, args) => {
  calls.push({ name, args });
  return Object.hasOwn(defaults, name) ? defaults[name] : { ok: true };
});
async function pointer(win, selector) {
  const point = await win.webContents.executeJavaScript(`(() => {
    const item = document.querySelector(${JSON.stringify(selector)});
    if (!item) return null;
    item.scrollIntoView({block:'center'});
    const box = item.getBoundingClientRect(), x = box.x + box.width / 2, y = box.y + box.height / 2;
    return { x: Math.floor(x), y: Math.floor(y), hit: !item.disabled && item.contains(document.elementFromPoint(x,y)) };
  })()`);
  assert.ok(point?.hit, selector + ' must be visibly clickable');
  win.webContents.sendInputEvent({ type: 'mouseDown', button: 'left', clickCount: 1, x: point.x, y: point.y });
  win.webContents.sendInputEvent({ type: 'mouseUp', button: 'left', clickCount: 1, x: point.x, y: point.y });
  await sleep(100);
}
async function verifyFeature(win) {
  const roles = { lead: { engine: 'codex', model: '', effort: '' }, worker: { engine: 'claude', model: '', effort: '' } };
  win.webContents.send('ui:onEvent', { type: 'run_started', run_dir: 'runs/' + RID, workspace: target,
    goal: 'visible self-development proof', lead: roles.lead, worker: roles.worker, limits: { max_rounds: 4 } });
  await sleep(150);
  await pointer(win, '#btn-more');
  await pointer(win, '#btn-show-run-id');
  assert.equal(await win.webContents.executeJavaScript("document.getElementById('modal').hidden"), false);
  assert.ok((await win.webContents.executeJavaScript("document.getElementById('modal').textContent")).includes(RID));
  await sleep(250);
  await win.webContents.executeJavaScript('new Promise(r => requestAnimationFrame(() => requestAnimationFrame(r)))');
  const image = (await win.webContents.capturePage()).toPNG();
  fs.writeFileSync(path.join(output, 'feature.png'), image);
  await pointer(win, '#modal-ok');
  assert.equal(await win.webContents.executeJavaScript("document.getElementById('modal').hidden"), true);
  return { feature, actualRunId: RID, dialogOpenedByNativePointer: true, screenshotHash: sha(image) };
}
async function main() {
  const win = new BrowserWindow({ show: false, width: 1366, height: 768,
    webPreferences: { preload: path.join(__dirname, '../test/ui/preload.cjs'), contextIsolation: true,
      nodeIntegration: false, sandbox: false, backgroundThrottling: false } });
  await win.loadFile(path.join(target, 'desktop/src/renderer/index.html'));
  await sleep(500);
  const baseline = await win.webContents.executeJavaScript(`({
    lead: !!document.getElementById('pane-lead'), worker: !!document.getElementById('pane-worker'),
    overflow: document.documentElement.scrollWidth > innerWidth,
    featurePresent: !!document.getElementById('btn-show-run-id') })`);
  assert.ok(baseline.lead && baseline.worker);
  assert.equal(baseline.overflow, false);
  await pointer(win, '#tab-report');
  assert.equal(await win.webContents.executeJavaScript("document.getElementById('report').hidden"), false);
  await pointer(win, '#tab-report');
  const detail = feature === 'run-id-dialog' ? await verifyFeature(win) : baseline;
  assert.equal(calls.some(call => ['startRun', 'startTerminals', 'selfDevStart'].includes(call.name)), false);
  const result = { status: 'PASS', target, feature, baseline, detail, additionalModelCalls: 0,
    checker: __filename, controllerPreload: path.join(__dirname, '../test/ui/preload.cjs') };
  fs.writeFileSync(path.join(output, 'result.json'), JSON.stringify(result, null, 2));
  console.log(JSON.stringify(result));
  win.destroy();
  app.exit(0);
}
app.whenReady().then(main).catch(error => { console.error(error.stack); app.exit(1); });
