'use strict';
// UI regression tests: the real page (src/renderer) in a real Electron window, with the app behind it replaced by scripted answers.
// Each scenario is a state change the page must get right: a reload while a task waits for approval, a resume in another project,
// fast clicks through the conversation list, a draft typed while a run starts, the verdict colours, a state that cannot be saved,
// a conversation open in another window... Run with `npm run test:ui` (scripts/ui-test.js starts this file in Electron).
const { app, BrowserWindow, ipcMain, nativeTheme } = require('electron');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { pointerClick: nativePointerClick } = require('./pointer-driver.cjs');

const testUserData = require('../../scripts/test-sandbox').fixturePath(`ui-harness-${process.pid}`);
fs.mkdirSync(testUserData, { recursive: true });
app.setPath('userData', testUserData);
app.on('window-all-closed', () => {});
const INDEX = path.resolve(__dirname, '../../src/renderer/index.html');
// the page gets exactly the functions of the real preload
const API = [...fs.readFileSync(path.resolve(__dirname, '../../src/preload.js'), 'utf8').matchAll(/^ {2}(\w+): /gm)].map((m) => m[1]);
process.env.ORCH_UI_API = API.join(',');

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const A = 'C:\\fixtures\\project-A', B = 'C:\\fixtures\\project-B';
const RID = '20261018-010000-000001', RID2 = '20261018-020000-000001';
const roles = { lead: { engine: 'claude', model: '', effort: '', speed: 'standard' }, worker: { engine: 'codex', model: '', effort: 'medium', speed: 'standard', network: false, permission: 'auto' } };
const settingsOf = (workspace, threadId = RID) => ({ workspace, roles, verify: '', hideVerify: false, maxRounds: 5, maxTokens: 0, maxStagnation: 2, confirm: false, leadTimeoutMs: 600000, workerTimeoutMs: 1200000, threadId });
const started = (id = RID, goal = 'first-request', workspace = A, thread = RID) => ({ v: 1, type: 'run_started', run_dir: 'runs/' + id, thread_id: thread, workspace, goal, lead: roles.lead, worker: roles.worker, verify: { configured: false }, limits: { max_rounds: 5 } });
const ended = (extra = {}) => ({ v: 1, type: 'run_finished', status: 'stopped', outcome: 'stopped by user', rounds: 1, ...extra });
const thread = (id, title, workspace, runIds, extra = {}) => ({ id, title, lastGoal: title, folder: path.win32.basename(workspace), workspace, status: 'done', verdict: 'accepted', runCount: runIds.length, latestRunId: runIds[runIds.length - 1], runIds, mtimeMs: Date.now(), ...extra });

let win, active, calls;
const defaults = {
  info: {}, listCatalog: { claude: [], codex: [] }, listThreads: { items: [], more: false }, interruptedRuns: [],
  envCheck: { ok: true, value: { items: [], checkedAt: new Date().toISOString() } }, getReport: { ok: true, value: null }, loadHistory: [],
  startTerminals: { ok: true, value: { resumed: { lead: true, worker: true } } }, termSnapshot: '', respond: true,
  workspaceStatus: { workspace: A, exists: true, repo: true, dirty: 0, runningElsewhere: false, error: '' }, focusWindow: true,
  threadSettings: { ok: true, value: null }, runDiff: { ok: true, value: { files: [], diff: '', stat: '', truncated: false } },
  capabilityList: { ok: true, value: { manifests: [], autoAnalysis: true } }, capabilityRuns: { ok: true, value: [] },   // the real replies always carry a value
  jobsList: { ok: true, value: [] }, laneData: { ok: true, value: { runs: 0, kept: 0, bytes: 0, files: 0, branches: 0 } },
};
ipcMain.handle('ui:call', async (_e, name, args) => {
  calls.push({ name, args });
  if (active[name]) return active[name](...args);
  return Object.prototype.hasOwnProperty.call(defaults, name) ? defaults[name] : { ok: true };
});
const emit = (name, payload) => win.webContents.send('ui:' + name, payload);

// Script errors on the page (an uncaught exception, a rejected promise nobody handled) are collected per scenario: the page is
// split over several files sharing one object, and a name missing from it fails only when that code runs.
const pageErrors = [];
let currentScenario = '';
function watchPageErrors(w) {
  w.webContents.on('console-message', (e, level, message) => {
    const lvl = typeof e.level === 'string' ? e.level : level, text = typeof e.message === 'string' ? e.message : message;
    if (lvl === 'error' || lvl === 3) pageErrors.push({ scenario: currentScenario, text: String(text).slice(0, 300) });
  });
}

async function open(handlers = {}, display = {}) {
  active = handlers; calls = [];
  nativeTheme.themeSource = display.theme || 'system';
  win = new BrowserWindow({ show: false, enableLargerThanScreen: true, width: display.width || 1440, height: display.height || 900, webPreferences: { preload: path.join(__dirname, 'preload.cjs'), contextIsolation: true, nodeIntegration: false, sandbox: false, backgroundThrottling: false } });
  watchPageErrors(win);
  // 小屏幕（如 GitHub 的测试机）会把新窗口压窄，应用随之收起侧边面板。所以创建后总是明确设定内容区大小，并核对结果。
  const width = display.width || 1440, height = display.height || 840;
  win.setContentSize(width, height);
  const actual = win.getContentSize();
  if (Math.abs(actual[0] - width) > 1 || Math.abs(actual[1] - height) > 1) throw new Error(`test window is ${actual.join('x')}, expected ${width}x${height}`);
  win.webContents.setZoomFactor(display.zoom || 1);
  await win.webContents.session.clearStorageData({ storages: ['localstorage'] });
  await win.loadFile(INDEX);
  win.webContents.setZoomFactor(display.zoom || 1);
  await sleep(400);
  if ((display.zoom || 1) !== 1) await nextFrame();
}
// 缩放后，窄窗口样式立即生效，但页面要到下一帧才收到 matchMedia 的 change 事件并收起侧边面板。
// 隐藏窗口大约每秒才刷新一帧，所以先等一帧再检查，避免量到中间状态。
async function nextFrame() {
  const drawn = await js('new Promise((r) => { requestAnimationFrame(() => r(true)); setTimeout(() => r(false), 10000); })');
  if (!drawn) throw new Error('test window did not draw a frame within 10 s');
}
async function close() { if (win && !win.isDestroyed()) win.destroy(); await sleep(30); }
const js = (s) => win.webContents.executeJavaScript(s);
const q = (expr) => js(`(() => { const $ = (id) => document.getElementById(id); return ${expr}; })()`);
const set = (id, value) => js(`(() => { const e = document.getElementById(${JSON.stringify(id)}); e.value = ${JSON.stringify(value)}; e.dispatchEvent(new Event('input')); e.dispatchEvent(new Event('change')); })()`);
const click = (selector) => js(`document.querySelector(${JSON.stringify(selector)}).click()`);
// A DOM .click() also succeeds on controls clipped outside the window. Panel controls must work with a real pointer.
async function pointerClick(selector) {
  const tracing = process.env.ORCH_UI_POINTER_TRACE === '1';
  if (tracing) await js(`(() => {
      window.__uiPointerEvents = [];
      if (!window.__uiPointerListener) {
        window.__uiPointerListener = e => window.__uiPointerEvents.push({ type:e.type, id:e.target.id || e.target.closest('[id]')?.id || '', x:e.clientX, y:e.clientY });
        for (const type of ['mousedown','mouseup','click']) document.addEventListener(type,window.__uiPointerListener,true);
      }
  })()`);
  const proof = await nativePointerClick(win, selector, { sleep });
  if (tracing) console.log('UI_POINTER_TRACE '+JSON.stringify({selector,...proof,after:await js(`({events:window.__uiPointerEvents,progressHidden:document.getElementById('work-progress').hidden,documentFocused:document.hasFocus(),viewportWidth:innerWidth,viewportHeight:innerHeight})`)}));
}
const called = (name) => calls.filter((c) => c.name === name);
// ORCH_UI_SHOTS=<folder>: a screenshot of the states worth looking at (for a visual review; the tests do not need them)
const shot = async (name) => {
  if (!process.env.ORCH_UI_SHOTS) return;
  fs.mkdirSync(process.env.ORCH_UI_SHOTS, { recursive: true });   // (a missing folder failed 50 of 128 scenarios with ENOENT)
  // a hidden window paints lazily: the first capture can return an older frame, so it is taken twice
  for (let i = 0; i < 2; i++) { win.webContents.invalidate(); await sleep(400); await win.webContents.capturePage(); }
  fs.writeFileSync(path.join(process.env.ORCH_UI_SHOTS, name + '.png'), (await win.webContents.capturePage()).toPNG(), { flag: 'wx' });
  console.log(`  [shot ${name}] attn shown: ${await q(`!$('attn').hidden`)}`);
};

const scenarios = [];
const scenario = (name, fn) => scenarios.push({ name, fn });

// ---- the eight findings of the third review ------------------------------------------------------------
scenario('F1: a reload while a task waits for approval shows the approval again (from the run snapshot)', async () => {
  await open({
    info: () => ({ running: true, runId: RID, window: 'w1', terminals: { lead: { state: 'idle' }, worker: { state: 'idle' } },
      run: { runId: RID, threadId: RID, workspace: B, goal: 'first-request', stage: 'confirm', round: 1, maxRounds: 5, awaiting: { round: 1, task: 'Implement the confirmed task.' }, saveError: null, startedAt: Date.now() - 65000, stopping: false, tokens: 1200, maxTokens: 0, settings: settingsOf(B) } }),
    loadHistory: () => [started(RID, 'first-request', B), { v: 1, type: 'round_started', round: 1, max_rounds: 5 }, { v: 1, type: 'awaiting_confirmation', round: 1, task: 'Implement the confirmed task.' }],
  });
  const r = await q(`({ approval: !$('approval').hidden, task: $('approval-task').textContent, status: $('status').textContent, phase: document.querySelector('#phase li.on')?.dataset.step || null,
    chip: !$('thread-chip').hidden, ws: $('f-workspace').value, time: $('stat-time').textContent })`);
  assert.equal(r.approval, true, 'the approval is shown again');
  assert.equal(r.task, 'Implement the confirmed task.');
  assert.equal(r.status, '等待你确认');
  assert.equal(r.phase, 'confirm');
  assert.equal(r.chip, true, 'the conversation the run belongs to is shown');
  assert.equal(r.ws, B, 'the form shows the folder the run works in');
  assert.match(r.time, /^1:0\d$/, 'the clock counts from the run\'s real start');
  await click('#btn-approve');
  await sleep(50);
  assert.deepEqual(called('respond').map((c) => c.args[0]), [true]);
  await close();
});

scenario('F2: resuming a run of another project brings that project\'s folder, team and conversation', async () => {
  await open({
    interruptedRuns: () => [{ id: RID, goal: 'restore-project-B', workspace: B, round: 2, maxRounds: 5, phase: 'worker', resumable: true, roles }],
    resumeCheck: () => ({ ok: true, value: { ok: true } }),
    threadSettings: () => ({ ok: true, value: settingsOf(B, 'thread-B') }),
    loadHistory: () => [started(RID, 'restore-project-B', B, 'thread-B')],
    resumeRun: async () => { setTimeout(() => emit('onEvent', { v: 1, type: 'run_resumed', round: 2, resumed: 1, workspace: B, thread_id: 'thread-B', goal: 'restore-project-B' }), 30); return { ok: true, value: { runId: RID } }; },
  });
  await set('f-workspace', A);
  await sleep(100);
  await click('#resume-go'); await sleep(80); await click('#modal-ok'); await sleep(300);
  const r = await q(`({ ws: $('f-workspace').value, chip: !$('thread-chip').hidden, chipText: $('thread-chip-text').textContent })`);
  assert.equal(r.ws, B, 'the workspace field follows the resumed run');
  assert.equal(r.chip, true, 'the next message joins the resumed run\'s conversation');
  assert.match(r.chipText, /restore-project-B/);
  emit('onEvent', ended()); emit('onRunExit', {}); await sleep(100);
  await set('f-goal', 'follow-up'); await click('#btn-start'); await sleep(100);
  const sent = called('startRun').pop();
  assert.ok(sent, 'the follow-up was sent');
  assert.equal(sent.args[0].workspace, B, 'with the resumed project\'s folder');
  assert.equal(sent.args[0].threadId, 'thread-B', 'into its conversation');
  await close();
});

scenario('F2b: without saved settings, the resume still takes the folder from the interrupted run', async () => {
  await open({
    interruptedRuns: () => [{ id: RID, goal: 'old-B', workspace: B, round: 1, maxRounds: 5, phase: 'lead', resumable: true, roles }],
    resumeCheck: () => ({ ok: true, value: { ok: true } }),
    resumeRun: async () => ({ ok: true, value: { runId: RID } }),
  });
  await set('f-workspace', A);
  await click('#resume-go'); await sleep(80); await click('#modal-ok'); await sleep(250);
  assert.equal(await q(`$('f-workspace').value`), B);
  await close();
});

// run-hold.js: a run held at an account quota says why on the resume bar, and continues with another engine for that role
scenario('Q1: a run held at a worker quota says why, and continues with another engine for the worker', async () => {
  const hold = { kind: 'quota', role: 'worker', engine: 'codex', model: '', resetsAt: null, at: new Date().toISOString() };
  await open({
    interruptedRuns: () => [{ id: RID, goal: 'held-B', workspace: B, round: 2, maxRounds: 5, phase: 'worker', resumable: true, roles, hold }],
    resumeCheck: () => ({ ok: true, value: { ok: true } }),
    threadSettings: () => ({ ok: true, value: settingsOf(B, 'thread-B') }),
    loadHistory: () => [started(RID, 'held-B', B, 'thread-B')],
    resumeRun: async () => ({ ok: true, value: { runId: RID } }),
  });
  await sleep(150);
  const bar = await q(`$('resume-text').textContent`);
  assert.match(bar, /有一次运行已暂停/);
  assert.match(bar, /执行者（Codex CLI）的账户额度用完/);
  await shot('q1-held-bar');
  await click('#resume-go'); await sleep(100);
  await shot('q1-resume-dialog');
  assert.equal(await q(`document.querySelectorAll('.resume-role select').length`), 2, 'engine and model of the worker');
  assert.equal(await q(`document.querySelector('.resume-role select').value`), 'codex', 'the engine it had is preselected');
  await js(`const s = document.querySelector('.resume-role select'); s.value = 'claude'; s.dispatchEvent(new Event('change'));`);
  await click('#modal-ok'); await sleep(300);
  const sent = called('resumeRun').pop();
  assert.ok(sent, 'the resume was sent');
  assert.deepEqual(sent.args[1].roles, { worker: { engine: 'claude', model: '' } });
  assert.equal(await q(`OrchApp.cfg.worker.engine`), 'claude', 'the form follows, so the next message uses the same team');
  emit('onEvent', { v: 1, type: 'run_held', kind: 'quota', role: 'worker', engine: 'claude', message: 'worker: out of credits', resets_at: null, partial_commit: 'abc1234' });
  await sleep(100);
  assert.match(await q(`$('feed').textContent`), /运行已暂停，可以继续[\s\S]*abc1234/);
  await shot('q1-held-banner');
  await close();
});

scenario('F3: clicking quickly through conversations: the last click wins, a slow answer for an earlier one is dropped', async () => {
  await open({
    listThreads: () => ({ items: [thread(RID, 'project-A-thread', A, [RID]), thread(RID2, 'project-B-thread', B, [RID2])], more: false }),
    threadSettings: async (id) => { await sleep(id === RID ? 250 : 10); return { ok: true, value: settingsOf(id === RID ? A : B, id) }; },
    loadHistory: (id) => [started(id, id === RID ? 'project-A-thread' : 'project-B-thread', id === RID ? A : B, id), ended()],
  });
  await js(`document.querySelectorAll('.history-item')[0].click()`); await sleep(10);
  await js(`document.querySelectorAll('.history-item')[1].click()`); await sleep(600);
  const r = await q(`({ ws: $('f-workspace').value, active: document.querySelector('.history-item.active .history-goal')?.textContent, feed: $('feed').textContent })`);
  assert.equal(r.ws, B);
  assert.equal(r.active, 'project-B-thread');
  assert.match(r.feed, /project-B-thread/);
  assert.doesNotMatch(r.feed, /project-A-thread/, 'the earlier click does not replace the log');
  assert.deepEqual(called('startTerminals').map((c) => c.args[0].threadId), [RID2], 'only the last conversation\'s terminals were opened');
  await close();
});

scenario('F3m: after a restart the saved models are sent even when the model list arrives after the page has drawn them', async () => {
  const codexModel = (slug, name) => ({ slug, name, main: true, efforts: ['low', 'medium', 'high', 'max'], fast: true });
  const catalog = { claude: [], codex: [codexModel('gpt-6.1-sol', 'GPT-6.1-Sol'), codexModel('gpt-6-luna', 'GPT-6-Luna')] };
  // measured in the real App: the list comes from the installed CLIs and lands after the saved settings are drawn
  await open({ listCatalog: async () => { await sleep(500); return catalog; } });
  await js(`localStorage.setItem('orch.v2', ${JSON.stringify(JSON.stringify({ workspace: A, mode: 'explore', roles: {
    lead: { engine: 'codex', model: 'gpt-6.1-sol', effort: 'max', speed: 'standard' },
    worker: { engine: 'codex', model: 'gpt-6-luna', effort: 'max', speed: 'standard', network: true, permission: 'auto' } } }))})`);
  win.webContents.reload(); await sleep(1200);
  assert.match(await q(`$('pick-worker').textContent`), /GPT-6-Luna/);
  await set('f-goal', 'after-restart'); await click('#btn-start'); await sleep(150);
  const sent = called('startRun').pop();
  assert.ok(sent, 'the request was sent');
  assert.equal(sent.args[0].lead.model, 'gpt-6.1-sol', 'the saved Lead model, not the CLI default');
  assert.equal(sent.args[0].worker.model, 'gpt-6-luna', 'the saved Worker model, not the CLI default');
  assert.equal(sent.args[0].worker.effort, 'max');
  // choosing "custom" still waits for a typed name instead of falling back to a listed model
  await q(`(() => { const s = $('worker-model'); s.value = '__custom'; s.dispatchEvent(new Event('change')); })()`);
  assert.equal(await q(`$('worker-model').value`), '__custom'); assert.equal(await q(`$('worker-model-custom').hidden`), false);
  await close();
});

scenario('F4: what is typed while a run starts is kept; only the sent text is cleared', async () => {
  await open({ startRun: async () => { await sleep(250); return { ok: true, value: { runId: RID } }; } });
  await set('f-workspace', A); await set('f-goal', 'submit-this-goal');
  await click('#btn-start'); await sleep(60);
  await set('f-goal', 'new-draft-typed-during-start'); await sleep(350);
  assert.equal(await q(`$('f-goal').value`), 'new-draft-typed-during-start');
  assert.equal(called('startRun')[0].args[0].goal, 'submit-this-goal');
  await close();
  await open({ startRun: async () => { await sleep(100); return { ok: true, value: { runId: RID } }; } });
  await set('f-workspace', A); await set('f-goal', 'unchanged'); await click('#btn-start'); await sleep(250);
  assert.equal(await q(`$('f-goal').value`), '', 'an untouched box is cleared after sending');
  await close();
});

scenario('F5: a conversation shows all its requests, and each one\'s report can be picked', async () => {
  await open({
    listThreads: () => ({ items: [thread(RID, 'first-request-unique', A, [RID, RID2])], more: false }),
    threadSettings: () => ({ ok: true, value: settingsOf(A) }),
    loadHistory: (id) => [started(id, id === RID ? 'first-request-unique' : 'second-request-unique', A), ended()],
    getReport: (id) => ({ ok: true, value: { json: { verdict: { code: 'accepted', title: `report-of-${id}` }, rounds: 1, usage: { tokens: { lead: 1, worker: 1 } }, changes: { files: [], added: 0, deleted: 0 }, verify: {}, boundary: { checks: {}, blocked: [], violations: [] }, open: [] } } }),
  });
  await click('.history-item'); await sleep(400);
  const r = await q(`({ feed: $('feed').textContent, picker: !$('run-pick-wrap').hidden, options: $('run-select').options.length, value: $('run-select').value, report: $('report').textContent })`);
  assert.match(r.feed, /first-request-unique/, 'the first request is in the log');
  assert.match(r.feed, /second-request-unique/, 'and so is the second');
  assert.equal(r.picker, true);
  assert.equal(r.options, 2);
  assert.equal(r.value, RID2, 'the newest is shown first');
  assert.match(r.report, new RegExp(`report-of-${RID2}`));
  await set('run-select', RID); await sleep(150);
  assert.match(await q(`$('report').textContent`), new RegExp(`report-of-${RID}`), 'picking the first shows its report');
  await close();
});

scenario('F5b: a long conversation shows its latest requests and offers the earlier ones', async () => {
  const ids = Array.from({ length: 10 }, (_, i) => `20261018-0${i}0000-000001`);
  await open({
    listThreads: () => ({ items: [thread(ids[0], 'long', A, ids)], more: false }),
    threadSettings: () => ({ ok: true, value: settingsOf(A, ids[0]) }),
    loadHistory: (id) => [started(id, 'goal-' + id, A, ids[0]), ended()],
  });
  await click('.history-item'); await sleep(500);
  assert.equal(called('loadHistory').length, 8, 'the latest 8 at first');
  assert.match(await q(`$('feed').textContent`), /更早的 2 条/);
  await js(`[...document.querySelectorAll('#feed button')].find((b) => /更早/.test(b.textContent)).click()`); await sleep(400);
  assert.equal(await q(`$('run-select').options.length`), 10, 'then all of them');
  await close();
});

scenario('F6: status, banner and list use one verdict: "unclean" is a warning, "reviewed" is not green', async () => {
  await open();
  emit('onEvent', started());
  emit('onEvent', ended({ status: 'done', outcome: 'done (verify passed, diff approved)', verdict: { code: 'accepted_unclean' }, report: 'report.md', uncommitted_count: 1 }));
  await sleep(100);
  let r = await q(`({ status: $('status').textContent, cls: $('status').className, banner: document.querySelector('.banner').className })`);
  assert.notEqual(r.status, '完成');
  assert.match(r.status, /不一致/);
  assert.equal(r.cls, 'pill warn');
  assert.match(r.banner, /\bwarn\b/);
  emit('onEvent', started(RID2));
  emit('onEvent', ended({ status: 'done', outcome: 'done (diff approved, no verify configured)', verdict: { code: 'reviewed' } }));
  await sleep(100);
  r = await q(`({ status: $('status').textContent, cls: $('status').className })`);
  assert.equal(r.cls, 'pill info', 'reviewed only: not the green "done"');
  assert.match(r.status, /未经自动验收/);
  await close();
  await open({ listThreads: () => ({ items: [thread(RID, 'reviewed-one', A, [RID], { verdict: 'reviewed' }), thread(RID2, 'accepted-one', A, [RID2])], more: false }) });
  r = await q(`[...document.querySelectorAll('.history-item')].map((n) => n.querySelector('.sdot')?.className || 'none')`);
  assert.deepEqual(r, ['sdot info', 'none'], 'the list marks the reviewed one, not the verified one');
  await close();
});

scenario('F7: a state that cannot be saved is shown while the run goes on, and cleared when it heals', async () => {
  await open();
  emit('onEvent', started());
  emit('onEvent', { v: 1, type: 'notice', level: 'warn', code: 'state_save_failed', detail: 'EPERM', message: 'x' });
  await sleep(80);
  const r = await q(`({ shown: !$('save-warn').hidden, title: $('save-warn').title, feed: $('feed').textContent })`);
  assert.equal(r.shown, true);
  assert.match(r.title, /EPERM/);
  assert.match(r.feed, /运行进度无法保存/);
  emit('onEvent', { v: 1, type: 'notice', level: 'info', code: 'state_save_recovered', message: 'x' });
  await sleep(50);
  assert.equal(await q(`$('save-warn').hidden`), true);
  await close();
});

// ---- several windows ---------------------------------------------------------------------------------
scenario('a conversation open in another window is switched to, not opened twice', async () => {
  await open({ listThreads: () => ({ items: [thread(RID, 'open-elsewhere', A, [RID], { openIn: 'elsewhere', owner: 'w2' })], more: false }) });
  assert.equal(await q(`document.querySelector('.history-item .where')?.textContent`), '其他窗口');
  await click('.history-item'); await sleep(150);
  assert.deepEqual(called('focusWindow').map((c) => c.args[0]), ['w2']);
  assert.equal(called('startTerminals').length, 0);
  assert.equal(called('threadSettings').length, 0, 'this window\'s form is left as it was');
  await close();
});

scenario('a send refused because another window runs in the folder offers to switch to it', async () => {
  await open({ startRun: () => ({ ok: false, error: '另一个窗口正在这个工作目录里运行', code: 'elsewhere', owner: 'w3' }) });
  await set('f-workspace', A); await set('f-goal', 'x'); await click('#btn-start'); await sleep(100);
  assert.match(await q(`$('form-error').textContent`), /另一个窗口/);
  await click('#form-error button'); await sleep(50);
  assert.deepEqual(called('focusWindow').map((c) => c.args[0]), ['w3']);
  assert.equal(await q(`$('f-goal').value`), 'x', 'the text is kept');
  await close();
});

scenario('a worker sandbox without pipes offers the elevated sandbox, a Claude worker or a knowing start', async () => {
  let n = 0;
  const pipes = () => (++n === 1 ? { ok: false, error: 'Codex 执行者的 Windows 沙箱不允许…spawn EPERM', code: 'env_pipes', elevatedSetup: 'missing' } : { ok: true, value: { runId: RID } });
  await open({ startRun: pipes, enableElevatedSandbox: () => ({ ok: true, value: { windowsSandbox: 'elevated' } }) });
  await set('f-workspace', A); await set('f-goal', 'x'); await click('#btn-start'); await sleep(150);
  assert.match(await q(`$('modal-body').textContent`), /换成 Claude Code 执行者/);
  assert.match(await q(`$('modal-ok').textContent`), /启用提升沙箱/);
  await click('#modal-ok'); await sleep(250);
  assert.deepEqual(called('enableElevatedSandbox').map((c) => c.args[0]), [A]);
  assert.equal(called('startRun').length, 2);
  assert.equal(called('startRun')[1].args[0].allowPipeLimit, undefined, 'the elevated start needs no acknowledgement');
  await close();
  n = 0;
  await open({ startRun: pipes });
  await set('f-workspace', A); await set('f-goal', 'x'); await click('#btn-start'); await sleep(150);
  await js(`[...document.querySelectorAll('#modal-body .modal-choices button')].find((b) => /Claude/.test(b.textContent)).click()`); await sleep(250);
  assert.equal(called('startRun')[1].args[0].worker.engine, 'claude');
  assert.equal(await q(`$('worker-engine').value`), 'claude');
  await close();
});

scenario('Ctrl+Shift+N and the sidebar button open a new window', async () => {
  await open();
  await click('#h-window');
  await js(`document.dispatchEvent(new KeyboardEvent('keydown', { key: 'N', ctrlKey: true, shiftKey: true, bubbles: true }))`);
  await sleep(50);
  assert.equal(called('newWindow').length, 2);
  await close();
});

// ---- using it every day ------------------------------------------------------------------------------
scenario('drafts stay with their conversation', async () => {
  await open({
    listThreads: () => ({ items: [thread(RID, 'conv-A', A, [RID]), thread(RID2, 'conv-B', B, [RID2])], more: false }),
    threadSettings: (id) => ({ ok: true, value: settingsOf(id === RID ? A : B, id) }),
    loadHistory: (id) => [started(id, id === RID ? 'conv-A' : 'conv-B', id === RID ? A : B, id), ended()],
  });
  await js(`document.querySelectorAll('.history-item')[0].click()`); await sleep(250);
  await set('f-goal', 'half-written for A');
  await js(`document.querySelectorAll('.history-item')[1].click()`); await sleep(250);
  assert.equal(await q(`$('f-goal').value`), '', 'B has its own (empty) draft');
  await js(`document.querySelectorAll('.history-item')[0].click()`); await sleep(250);
  assert.equal(await q(`$('f-goal').value`), 'half-written for A', 'back in A, the draft is there again');
  await close();
});

scenario('the launch summary says what a send would do before it is sent', async () => {
  await open({ workspaceStatus: (ws) => ({ workspace: ws, exists: true, repo: true, dirty: 3, runningElsewhere: false, error: '' }) });
  await set('f-workspace', A); await sleep(400);
  let t = await q(`$('launch-info').textContent`);
  assert.match(t, /project-A/);
  assert.match(t, /3 个未提交改动：会先单独提交为检查点/);
  assert.match(t, /验收：未设置/);
  assert.match(t, /预算：不限 token/);
  await set('f-max-tokens', '500'); await set('f-verify', 'npm test'); await sleep(50);
  t = await q(`$('launch-info').textContent`);
  assert.match(t, /预算 500\.0k token/);
  assert.match(t, /验收：npm test/);
  await close();
  await open({ workspaceStatus: (ws) => ({ workspace: ws, exists: true, repo: true, dirty: 0, runningElsewhere: true, error: '' }) });
  await set('f-workspace', B); await sleep(400);
  assert.match(await q(`$('launch-info').textContent`), /另一个对话正在这个文件夹里运行/);
  await close();
});

scenario('no verify command: the summary says the lead chooses among the project\'s checks, and the log shows its choice', async () => {
  const checks = [{ name: '测试（calc）', command: 'npm --prefix calc test', why: 'package.json 里的 test' }, { name: '测试（web）', command: 'npm --prefix web test', why: 'package.json 里的 test' }];
  await open({ workspaceStatus: (ws) => ({ workspace: ws, exists: true, repo: true, dirty: 0, runningElsewhere: false, error: '', checks }) });
  await set('f-workspace', A); await sleep(400);
  assert.match(await q(`$('launch-info').textContent`), /验收：领导从项目自带的 2 项检查里挑/);
  assert.match(await q(`$('launch-info').textContent`), /用「测试（calc）」验收/, 'pinning one yourself stays one click away');
  await q(`(() => { const c = $('f-auto-checks'); c.checked = false; c.dispatchEvent(new Event('change')); })()`); await sleep(50);
  assert.match(await q(`$('launch-info').textContent`), /验收：未设置，只由领导审查/);
  await q(`(() => { const c = $('f-auto-checks'); c.checked = true; c.dispatchEvent(new Event('change')); })()`); await sleep(50);
  await close();
  await open({ info: () => runningInfo('s1'), loadHistory: () => [{ ...started(), offered_checks: checks.map((c, i) => ({ id: 'c' + (i + 1), ...c })) }] });
  await sleep(80);
  assert.match(await q(`$('feed').textContent`), /验收：领导从 2 项项目检查里挑/);
  emit('onEvent', { v: 1, type: 'checks_chosen', round: 1, checks: [{ id: 'c1', name: '测试（calc）', command: 'npm --prefix calc test' }], dropped: [], sid: 's1' });
  emit('onEvent', { v: 1, type: 'checks_chosen', round: 3, checks: [], dropped: [{ id: 'c1', name: '测试（calc）', command: 'npm --prefix calc test', round: 3, last: 'fail' }], sid: 's1' });
  await sleep(60);
  const feed = await q(`$('feed').textContent`);
  assert.match(feed, /验收：领导选了 测试（calc），app 每轮之后自己运行/);
  assert.match(feed, /撤下：测试（calc）（撤下时未通过）/);
  await shot('checks-chosen');
  await close();
});

// ---- several conversations in one window ----------------------------------------------------------------
const runningInfo = (sid, extra = {}) => ({ running: true, runId: RID, session: sid, owner: 'w1.' + sid, window: 'w1', terminals: { lead: { state: 'busy' }, worker: { state: 'idle' } },
  run: { runId: RID, threadId: RID, workspace: A, goal: 'first-request', stage: 'lead', round: 1, maxRounds: 5, awaiting: null, saveError: null, startedAt: Date.now(), stopping: false, tokens: 0, maxTokens: 0, cost: 0.5, costs: { lead: 0.3, worker: 0.2 }, settings: settingsOf(A) }, ...extra });

scenario('new conversation while one runs: it starts next to it, the running one goes on in the background', async () => {
  await open({
    info: () => runningInfo('s1'),
    loadHistory: () => [started()],
    newSession: () => ({ session: 's2', owner: 'w1.s2', window: 'w1', running: false, terminals: {}, snapshots: { lead: '', worker: '' } }),
  });
  assert.equal(await q(`$('btn-start').textContent`), '插话', 'while running, the box talks to the lead');
  await click('#h-new'); await sleep(200);
  assert.equal(called('newSession').length, 1, 'a new session was asked for');
  assert.equal(called('stop').length + called('kill').length, 0, 'the running one was not stopped');
  const r = await q(`({ btn: $('btn-start').textContent, status: $('status').textContent, feed: $('feed').textContent, chip: $('thread-chip').hidden, stop: $('btn-stop').disabled })`);
  assert.equal(r.btn, '发送');
  assert.equal(r.status, '空闲');
  assert.equal(r.chip, true, 'the new conversation is not the old one');
  assert.equal(r.stop, true);
  assert.doesNotMatch(r.feed, /first-request/, 'the log is the new conversation\'s (empty)');
  // what the old conversation still sends is not drawn here
  emit('onEvent', { v: 1, type: 'leader_started', round: 2, sid: 's1' }); await sleep(50);
  assert.equal(await q(`document.querySelectorAll('#feed .card').length`), 0);
  await close();
});

scenario('a conversation running in the background is switched to from the list, without reopening anything', async () => {
  await open({
    listThreads: () => ({ items: [thread(RID, 'bg-thread', A, [RID], { status: 'running', runningIn: 'background', openIn: 'background', session: 's1' }), thread(RID2, 'needs-me', B, [RID2], { openIn: 'background', session: 's3', needsYou: true })], more: false }),
    switchSession: (sid) => ({ ok: true, value: { ...runningInfo(sid), snapshots: { lead: 'LEAD-SCREEN', worker: '' } } }),
    loadHistory: () => [started(RID, 'bg-thread')],
  });
  const tags = await q(`[...document.querySelectorAll('.history-item .where')].map((n) => n.textContent)`);
  assert.deepEqual(tags, ['运行中', '需要你']);
  await js(`document.querySelectorAll('.history-item')[0].click()`); await sleep(300);
  assert.deepEqual(called('switchSession').map((c) => c.args[0]), ['s1']);
  assert.equal(called('startTerminals').length, 0, 'nothing is reopened');
  const r = await q(`({ status: $('status').textContent, screen: window.__termText('lead'), cost: $('stat-cost').textContent, lead: $('cost-lead').textContent, worker: $('cost-worker').textContent })`);
  assert.equal(r.status, '运行中');
  assert.match(r.screen, /LEAD-SCREEN/, 'the terminal shows what that conversation\'s terminal shows');
  assert.equal(r.cost, '$0.50');
  assert.equal(r.lead, '$0.30', 'each role\'s cost at the top right of its terminal');
  assert.equal(r.worker, '$0.20');
  await close();
});

scenario('a notification about a background conversation shows it', async () => {
  await open({ switchSession: (sid) => ({ ok: true, value: { session: sid, owner: 'w1.' + sid, running: false, terminals: {}, snapshots: { lead: '', worker: '' } } }) });
  emit('onSessionShow', { sid: 's4' }); await sleep(150);
  assert.deepEqual(called('switchSession').map((c) => c.args[0]), ['s4']);
  await close();
});

// ---- when something needs you -----------------------------------------------------------------------------
scenario('a question in a terminal is offered as buttons; a click answers it through the app', async () => {
  await open({ info: () => runningInfo('s1'), loadHistory: () => [started()], answerDialog: () => ({ ok: true, value: { pressed: 2 } }) });
  emit('onTermState', { role: 'worker', state: 'busy', attention: true, sid: 's1',
    dialog: { question: 'Bash command\nnpm install foo\nDo you want to proceed?', hint: 'Esc to cancel · Tab to amend', canEsc: true, options: [{ n: 1, label: 'Yes' }, { n: 2, label: "Yes, and don't ask again" }, { n: 3, label: 'No' }], selected: 1 } });
  await sleep(80);
  const r = await q(`({ shown: !$('attn').hidden, text: $('attn').textContent, buttons: [...document.querySelectorAll('#attn .attn-opts button')].map((b) => b.textContent), status: $('status').textContent, title: document.title })`);
  assert.equal(r.shown, true);
  assert.match(r.text, /执行者终端在等你回答/);
  assert.match(r.text, /npm install foo/);
  assert.deepEqual(r.buttons, ['1. Yes', "2. Yes, and don't ask again", '3. No', 'Esc', '到终端里自己处理']);
  assert.equal(r.status, '等你处理');
  assert.match(r.title, /^⏸/);
  await shot('needs-you');
  await js(`document.querySelectorAll('#attn .attn-opts button')[1].click()`); await sleep(80);
  assert.deepEqual(called('answerDialog').map((c) => c.args), [['worker', 2]]);
  emit('onTermState', { role: 'worker', state: 'busy', attention: false, dialog: null, sid: 's1' }); await sleep(50);
  assert.equal(await q(`$('attn').hidden`), true);
  assert.equal(await q(`$('status').textContent`), '运行中');
  await close();
});

scenario('while a run goes on, the box sends a note to the lead; the log shows it and when it arrived', async () => {
  await open({ info: () => runningInfo('s1'), loadHistory: () => [started()], sendNote: () => ({ ok: true, value: { pending: 1, stage: 'worker' } }) });
  await set('f-goal', 'please also keep the old API'); await click('#btn-start'); await sleep(80);
  assert.deepEqual(called('sendNote').map((c) => c.args[0]), ['please also keep the old API']);
  assert.equal(called('startRun').length, 0, 'not a new request');
  assert.equal(await q(`$('f-goal').value`), '');
  emit('onEvent', { v: 1, type: 'user_note', text: 'please also keep the old API', pending: 1, sid: 's1' }); await sleep(30);
  assert.match(await q(`document.querySelector('#feed .card.note').textContent`), /等领导下一次收到消息时交给领导/);
  emit('onEvent', { v: 1, type: 'user_note_delivered', count: 1, sid: 's1' }); await sleep(30);
  assert.match(await q(`document.querySelector('#feed .card.note').textContent`), /已交给领导/);
  await close();
});

scenario('a note while the worker works: the lead reads it at once, and its answer (go on / stop the worker) shows in the log', async () => {
  await open({ info: () => runningInfo('s1'), loadHistory: () => [started()], sendNote: () => ({ ok: true, value: { pending: 1, stage: 'worker', consult: true } }) });
  await set('f-goal', '先只做 parser'); await click('#btn-start'); await sleep(80);
  assert.match(await q(`$('toasts').textContent`), /执行者继续工作，领导马上会看/);
  emit('onEvent', { v: 1, type: 'user_note', text: '先只做 parser', pending: 1, consult: true, sid: 's1' }); await sleep(30);
  assert.match(await q(`document.querySelector('#feed .card.note').textContent`), /领导马上会看（执行者继续工作）/);
  emit('onEvent', { v: 1, type: 'lead_consult', round: 1, decision: 'redirect', applied: true, readable: true, summary: '只做 parser：叫停执行者。', sid: 's1' });
  emit('onEvent', { v: 1, type: 'notice', level: 'info', code: 'worker_wrap_up', reason: 'redirect', round: 1, message: 'x', sid: 's1' });
  emit('onEvent', { v: 1, type: 'executor_started', round: 1, task: 'build the parser and the UI', sid: 's1' });
  emit('onEvent', { v: 1, type: 'executor_finished', round: 1, ok: false, redirected: true, late: true, problems: ['stopped by the lead after a message from the person'], seconds: 30, report: 'ui.txt half done', sid: 's1' });
  emit('onEvent', { v: 1, type: 'lead_consult', round: 2, decision: 'continue', applied: false, readable: true, summary: '好的，这轮之后加上。', sid: 's1' });
  await sleep(60);
  const feed = await q(`$('feed').textContent`);
  assert.match(feed, /看了你的留言：叫停执行者，重新安排只做 parser：叫停执行者。/);
  assert.match(feed, /领导根据你的留言叫停了执行者/);
  assert.match(feed, /被领导叫停后补写/);
  assert.match(feed, /执行者 · 第 1 轮被叫停/, 'a change of plan, not "失败"');
  assert.match(feed, /问题：领导看了你的留言后叫停了这一步/);
  assert.match(feed, /看了你的留言：当前任务继续好的，这轮之后加上。/);
  await shot('note-consult');
  await close();
});

scenario('a task waiting for approval can be sent back to the lead with feedback', async () => {
  await open({ info: () => runningInfo('s1', { run: { ...runningInfo('s1').run, stage: 'confirm', awaiting: { round: 1, task: 'Delete the tests' } } }), loadHistory: () => [started()] });
  assert.equal(await q(`$('approval').hidden`), false);
  await click('#btn-feedback'); await sleep(30);
  await set('approval-feedback', 'Keep the tests, fix the code instead');
  await click('#btn-feedback-send'); await sleep(50);
  assert.deepEqual(called('respond').map((c) => c.args), [[false, 'Keep the tests, fix the code instead']]);
  assert.equal(await q(`$('approval').hidden`), true);
  await close();
});

scenario('a lead that is blocked gets your answer: the next message carries his question with it', async () => {
  await open({ info: () => runningInfo('s1'), loadHistory: () => [started()], startRun: async () => ({ ok: true, value: { runId: RID2 } }) });
  emit('onEvent', { v: 1, type: 'run_finished', status: 'blocked', outcome: 'blocked: Which database should I use?', rounds: 1, sid: 's1', cost: { lead: 0.1, worker: 0 } });
  emit('onRunExit', { sid: 's1' }); await sleep(100);
  const r = await q(`({ chip: !$('reply-chip').hidden, text: $('reply-chip-text').textContent, banner: document.querySelector('#feed .banner').textContent })`);
  assert.equal(r.chip, true, 'the box is ready to answer him');
  assert.match(r.text, /Which database should I use\?/);
  assert.match(r.banner, /成本 \$0\.10/);
  await set('f-goal', 'Use SQLite'); await click('#btn-start'); await sleep(100);
  const sent = called('startRun').pop().args[0];
  assert.equal(sent.threadId, RID, 'in the same conversation');
  assert.match(sent.goal, /^Use SQLite/);
  assert.match(sent.goal, /Which database should I use\?/);
  assert.equal(await q(`$('reply-chip').hidden`), true);
  await close();
});

scenario('the lead asks while the run goes on: one click on an answer, or the input box, answers him and the run continues', async () => {
  await open({ info: () => runningInfo('s1'), loadHistory: () => [started()], answer: () => true, sendNote: () => ({ ok: true, value: {} }) });
  emit('onEvent', { v: 1, type: 'awaiting_answer', round: 2, question: 'Which API key should I use?', options: ['The test key in .env', 'Stop here'], sid: 's1' }); await sleep(60);
  let r = await q(`({ shown: !$('question').hidden, text: $('question-text').textContent, opts: [...document.querySelectorAll('#question-options button')].map((b) => b.textContent), status: $('status').textContent, ph: $('f-goal').placeholder })`);
  assert.equal(r.shown, true);
  assert.equal(r.text, 'Which API key should I use?');
  assert.deepEqual(r.opts, ['1.The test key in .env领导推荐', '2.Stop here']);
  assert.equal(r.status, '等你回答');
  assert.match(r.ph, /写下你的回答/);
  await shot('question');
  await click('#question-options button'); await sleep(60);
  assert.deepEqual(called('answer').map((c) => c.args[0]), ['The test key in .env'], 'the option text goes to the lead as the answer');
  assert.equal(await q(`$('question').hidden`), true);
  // the next question, answered in the input box: an answer, not a note and not a new run
  emit('onEvent', { v: 1, type: 'awaiting_answer', round: 3, question: 'Where is the key?', options: [], sid: 's1' }); await sleep(60);
  await set('f-goal', 'In C:\\keys\\api.txt'); await click('#btn-start'); await sleep(60);
  assert.deepEqual(called('answer').map((c) => c.args[0]).slice(1), ['In C:\\keys\\api.txt']);
  assert.equal(called('sendNote').length + called('startRun').length, 0);
  assert.equal(await q(`$('f-goal').value`), '');
  // "you decide" answers him with "go with your recommendation"
  emit('onEvent', { v: 1, type: 'awaiting_answer', round: 4, question: 'Tabs or spaces?', options: ['Spaces'], sid: 's1' }); await sleep(60);
  await click('#btn-q-decide'); await sleep(60);
  assert.match(called('answer').pop().args[0], /按你自己推荐的方案做/);
  emit('onEvent', { v: 1, type: 'person_answered', round: 4, answer: 'ok', sid: 's1' }); await sleep(40);
  assert.match(await q(`document.querySelector('#feed').textContent`), /你（回答）/);
  await close();
});

scenario('a reload while the lead waits for an answer shows the question again (from the run snapshot)', async () => {
  await open({ info: () => runningInfo('s1', { run: { ...runningInfo('s1').run, stage: 'confirm', awaiting: { kind: 'question', round: 1, question: 'Need the password', options: ['Skip it'] } } }), loadHistory: () => [started()] });
  assert.equal(await q(`$('question').hidden`), false);
  assert.equal(await q(`$('approval').hidden`), true);
  assert.equal(await q(`$('question-text').textContent`), 'Need the password');
  await close();
});

scenario('cost: the conversation\'s total keeps adding up across its requests (an answer never restarts it at $0)', async () => {
  await open({ info: () => runningInfo('s1'), loadHistory: () => [] });
  emit('onEvent', { ...started(RID2, 'second-request', A, RID), prior_cost: { lead: 2, worker: 1 }, sid: 's1' });
  emit('onEvent', { v: 1, type: 'usage_live', live: true, run_tokens: 100, run_cost: 0.5, costs: { lead: 0.25, worker: 0.25 }, sid: 's1' }); await sleep(40);
  const r = await q(`({ cost: $('stat-cost').textContent, lead: $('cost-lead').textContent, worker: $('cost-worker').textContent, title: $('stat-cost-wrap').title })`);
  assert.deepEqual([r.cost, r.lead, r.worker], ['$3.50', '$2.25', '$1.25']);
  assert.match(r.title, /之前的请求 \$3\.00，这一次 \$0\.50/);
  await close();
});

scenario('cost: clicking it opens the split per role (input, cache hits, cache writes, output), for the conversation or this request', async () => {
  const split = (input, cacheRead, cacheWrite, output, reasoning, usd) => ({ input, cacheRead, cacheWrite, output, reasoning, usd });
  await open({ info: () => runningInfo('s1'), loadHistory: () => [] });
  emit('onEvent', { ...started(RID2, 'second-request', A, RID), prior_cost: { lead: 2, worker: 1 }, sid: 's1',
    prior_usage: { lead: split(1000, 9000, 500, 200, 0, { input: 1, cacheRead: 0.5, cacheWrite: 0.25, output: 0.25 }), worker: split(0, 0, 0, 0, 0, { input: 0, cacheRead: 0, cacheWrite: 0, output: 0 }), missing: 1 } });
  emit('onEvent', { v: 1, type: 'usage_live', live: true, run_tokens: 100, run_cost: 0.5, costs: { lead: 0.25, worker: 0.25 }, sid: 's1',
    details: { lead: split(100, 900, 0, 50, 0, { input: 0.1, cacheRead: 0.05, cacheWrite: 0, output: 0.1 }), worker: split(2000, 18000, 0, 400, 300, { input: 0.05, cacheRead: 0.1, cacheWrite: 0, output: 0.1 }) } });
  await sleep(40);
  assert.equal(await q(`$('cost-pop').hidden`), true, 'closed until clicked');
  await click('#stat-cost-wrap'); await sleep(40);
  let r = await q(`({ hidden: $('cost-pop').hidden, expanded: $('stat-cost-wrap').getAttribute('aria-expanded'), rows: [...document.querySelectorAll('#cost-split tbody tr')].map((tr) => [...tr.children].map((td) => td.textContent)), head: $('cost-split').querySelector('thead').textContent, note: $('cost-pop-note').textContent })`);
  assert.equal(r.hidden, false);
  assert.equal(r.expanded, 'true');
  assert.match(r.head, /领导.*执行者.*合计/);
  const row = (label) => r.rows.find((x) => x[0].startsWith(label));
  // the conversation: the earlier requests' split plus this one's
  assert.deepEqual(row('输入').slice(1), ['1.1k$1.10', '2.0k$0.05', '3.1k$1.15']);
  assert.deepEqual(row('缓存命中').slice(1), ['9.9k$0.55', '18.0k$0.10', '27.9k$0.65']);
  assert.deepEqual(row('缓存写入').slice(1), ['500$0.25', '0$0', '500$0.25']);
  assert.deepEqual(row('其中思考').slice(1), ['0', '300', '300'], 'Codex reports its thinking');
  assert.deepEqual(row('缓存命中率').slice(1), ['86%', '90%', '89%']);
  assert.match(r.note, /这个对话累计 \$3\.50 = 这一次请求 \$0\.50 \+ 之前的请求 \$3\.00/);
  assert.match(r.note, /之前有 1 条请求未取得完整分项/);
  await shot('cost-split');
  await click('#cost-scope-run'); await sleep(30);
  r = await q(`[...document.querySelectorAll('#cost-split tbody tr')].map((tr) => [...tr.children].map((td) => td.textContent))`);
  assert.deepEqual(r.find((x) => x[0].startsWith('输入')).slice(1), ['100$0.10', '2.0k$0.05', '2.1k$0.15'], 'this request only');
  assert.equal(r.find((x) => x[0].startsWith('缓存写入')), undefined, 'no cache writes in this request: no row');
  // it follows the live figures while it is open
  emit('onEvent', { v: 1, type: 'usage_live', live: true, run_tokens: 200, run_cost: 0.6, costs: { lead: 0.35, worker: 0.25 }, sid: 's1',
    details: { lead: split(200, 900, 0, 50, 0, { input: 0.2, cacheRead: 0.05, cacheWrite: 0, output: 0.1 }), worker: split(2000, 18000, 0, 400, 300, { input: 0.05, cacheRead: 0.1, cacheWrite: 0, output: 0.1 }) } });
  await sleep(40);
  r = await q(`[...document.querySelectorAll('#cost-split tbody tr')].map((tr) => [...tr.children].map((td) => td.textContent))`);
  assert.deepEqual(r.find((x) => x[0].startsWith('输入')).slice(1, 2), ['200$0.20']);
  await js(`document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape' }))`); await sleep(30);
  assert.equal(await q(`$('cost-pop').hidden`), true, 'Esc closes it');
  await close();
});

// ---- cost -------------------------------------------------------------------------------------------------
scenario('cost: live in the top bar and per terminal, and per folder / per conversation in the settings', async () => {
  await open({
    info: () => runningInfo('s1'), loadHistory: () => [started()],
    costSummary: () => ({ ok: true, value: { total: 3.5, unmeasured: 2,
      folders: [{ workspace: A, folder: 'project-A', cost: 3.5, threads: 2, runs: 4, unmeasured: 2, mtimeMs: Date.now() }],
      threads: [{ id: RID, title: 'first-request', workspace: A, folder: 'project-A', runCount: 3, measuredRuns: 3, cost: 3.5, mtimeMs: Date.now() }, { id: RID2, title: 'old', workspace: A, folder: 'project-A', runCount: 1, measuredRuns: 0, cost: null, mtimeMs: Date.now() }] } }),
  });
  emit('onEvent', { v: 1, type: 'usage_live', live: true, run_tokens: 1200, run_cost: 1.25, costs: { lead: 1, worker: 0.25 }, sid: 's1' }); await sleep(40);
  let r = await q(`({ cost: $('stat-cost').textContent, lead: $('cost-lead').textContent, worker: $('cost-worker').textContent })`);
  assert.deepEqual(r, { cost: '$1.25', lead: '$1.00', worker: '$0.25' });
  await click('#btn-settings'); await sleep(150);
  r = await q(`({ total: $('cost-total').textContent, table: $('cost-table').textContent })`);
  assert.match(r.total, /合计 \$3\.50/);
  assert.match(r.total, /2 次运行未计量/);
  assert.match(r.table, /project-A/);
  await shot('cost-by-folder');
  await click('#cost-by-thread'); await sleep(30);
  await shot('cost-by-thread');
  r = await q(`$('cost-table').textContent`);
  assert.match(r, /first-request/);
  assert.match(r, /未计量/, 'a conversation from before the cost was measured is not shown as $0');
  await close();
});

scenario('the conversation list searches through the app and pages', async () => {
  const many = Array.from({ length: 60 }, (_, i) => thread(`20261018-0000${String(i).padStart(2, '0')}-000001`, 'c' + i, A, [`20261018-0000${String(i).padStart(2, '0')}-000001`]));
  await open({ listThreads: (o) => ({ items: o.query ? many.slice(0, 1) : many.slice(0, o.limit), more: !o.query && o.limit < 120 }) });
  assert.equal(await q(`document.querySelectorAll('.history-item').length`), 60);
  await click('.history-more'); await sleep(100);
  assert.equal(called('listThreads').pop().args[0].limit, 120, 'more is asked for');
  await set('h-search', 'needle'); await sleep(350);
  assert.equal(called('listThreads').pop().args[0].query, 'needle', 'the search goes to the app (all requests, all history)');
  assert.equal(await q(`document.querySelectorAll('.history-item').length`), 1);
  await close();
});

scenario('diff review: jump to a file, search, export the full patch', async () => {
  await open({ exportDiff: () => ({ ok: true, value: 'C:\\out.patch' }) });
  emit('onEvent', started());
  const diff = ['diff --git a/src/one.js b/src/one.js', '--- a/src/one.js', '+++ b/src/one.js', '@@ -1 +1 @@', '-old', '+needle here',
    'diff --git a/two.txt b/two.txt', '--- a/two.txt', '+++ b/two.txt', '@@ -1 +1 @@', '+needle again'].join('\n');
  emit('onEvent', { v: 1, type: 'commit', round: 1, sha: 'abc', changed: true, stat: '', diff });
  emit('onEvent', ended({ changed_count: 2 }));
  await sleep(100);
  await click('#tab-diff'); await sleep(50);
  const r = await q(`({ files: [...$('diff-files').options].map((o) => o.value).filter(Boolean), exportOn: !$('diff-export').disabled })`);
  assert.deepEqual(r.files, ['src/one.js', 'two.txt']);
  assert.equal(r.exportOn, true, 'a finished run can be exported');
  await set('diff-search', 'needle'); await sleep(50);
  assert.equal(await q(`$('diff-count').textContent`), '1 / 2');
  await js(`$=document.getElementById.bind(document); $('diff-search').dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true }))`); await sleep(30);
  assert.equal(await q(`$('diff-count').textContent`), '2 / 2');
  await set('diff-files', 'two.txt'); await sleep(30);
  assert.equal(await q(`!$('diff-reveal').disabled`), true, 'a picked file can be shown in its folder');
  await click('#diff-export'); await sleep(50);
  assert.deepEqual(called('exportDiff').map((c) => c.args[0]), [RID]);
  await close();
});

scenario('dialogs keep the focus inside and give it back', async () => {
  await open();
  await js(`document.getElementById('f-goal').focus()`);
  await click('#btn-settings'); await sleep(60);
  assert.equal(await q(`$('sheet-settings').contains(document.activeElement)`), true, 'the settings take the focus');
  await js(`(() => { const box = document.getElementById('sheet-settings'); const f = [...box.querySelectorAll('button, input, select')].filter((n) => !n.disabled && n.offsetParent !== null); f[f.length - 1].focus();
    f[f.length - 1].dispatchEvent(new KeyboardEvent('keydown', { key: 'Tab', bubbles: true })); })()`);
  assert.equal(await q(`$('sheet-settings').contains(document.activeElement)`), true, 'Tab from the last control stays inside');
  await js(`document.activeElement.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }))`); await sleep(30);
  assert.equal(await q(`document.activeElement === $('f-goal')`), true, 'closing gives the focus back');
  await close();
});

// ---- found by using it (scripts/tour.js) ---------------------------------------------------------------
scenario('a reload redraws the terminals without answering their old queries into the agents\' input', async () => {
  await open({
    info: () => ({ running: false, window: 'w1', terminals: { lead: { state: 'idle' }, worker: { state: 'idle' } } }),
    termSnapshot: () => 'OpenAI Codex\r\n\x1b[c\x1b[6n\x1b[>c\x1b[5n> Ask Codex to do anything\r\n',
  });
  await sleep(300);
  assert.deepEqual(called('termInput'), [], 'nothing was typed into the agents');
  assert.match(await js(`window.__termText('worker')`), /Ask Codex/, 'the terminal was redrawn');
  await close();
});

scenario('cards never stay "thinking": a re-ask and the end of the run close them', async () => {
  await open();
  emit('onEvent', started());
  emit('onEvent', { v: 1, type: 'leader_started', round: 1 });
  emit('onEvent', { v: 1, type: 'notice', level: 'warn', code: 'invalid_decision', message: 'no decision block found' });
  emit('onEvent', { v: 1, type: 'leader_started', round: 1 });
  emit('onEvent', { v: 1, type: 'executor_started', round: 2, task: 't' });
  emit('onEvent', ended({ status: 'error', outcome: 'error: the lead did not produce a usable decision after 3 tries' }));
  await sleep(100);
  const r = await q(`({ badges: [...document.querySelectorAll('#feed .card .badge')].map((b) => b.textContent), feed: $('feed').textContent })`);
  assert.ok(!r.badges.some((b) => /中…$/.test(b)), 'no card is left working: ' + r.badges.join(','));
  assert.deepEqual(r.badges, ['回复不可用', '未完成', '未完成']);
  assert.match(r.feed, /回复里没有决定块/, 'the re-ask reason is in Chinese');
  assert.match(r.feed, /领导连续 3 次都没有给出可用的决定块/, 'so is why the run ended');
  assert.doesNotMatch(r.feed, /no decision block|did not produce/, 'no raw English');
  await close();
});

scenario('a Windows sandbox startup failure is red, explains recovery and clears running cards and plan', async () => {
  await open();
  emit('onEvent', started());
  emit('onEvent', { v: 1, type: 'executor_started', round: 1, task: 'Read the inbox' });
  emit('onEvent', ended({ status: 'sandbox_error', outcome: 'worker: Codex stopped the turn: windows_sandbox (native error)', verdict: { code: 'not_done' } }));
  await sleep(100);
  const r = await q(`({ status: $('status').textContent, feed: $('feed').textContent, cls: document.querySelector('#feed .banner')?.className, askHidden: $('question').hidden, badges: [...document.querySelectorAll('#feed .card .badge')].map((b) => b.textContent) })`);
  assert.equal(r.status, '沙箱无法启动');
  assert.match(r.feed, /Windows 沙箱.*命令没有启动/);
  assert.match(r.feed, /重新打开终端/);
  assert.match(r.cls, /bad/);
  assert.equal(r.askHidden, true, 'no misleading question is shown');
  assert.ok(!r.badges.some((b) => /中…$/.test(b)));
  await shot('sandbox-startup-error');
  await close();
});

scenario('a report that did not finish says why at the top, in the colour of its conclusion', async () => {
  const report = (status, outcome, verdict) => ({ ok: true, value: { json: { status, outcome, verdict, rounds: 3, usage: { tokens: { lead: 1, worker: 1 } }, changes: { files: [], added: 0, deleted: 0 }, verify: {}, boundary: { checks: {}, blocked: [], violations: [] }, open: [] } } });
  await open({ getReport: () => report('error', 'error: lead: no reply within 600s (the terminal may be waiting for you)', { code: 'not_done', title: '未完成：运行出错', icon: '⛔' }) });
  emit('onEvent', started());
  emit('onEvent', ended({ status: 'error', outcome: 'x', verdict: { code: 'not_done' }, report: 'report.md' }));
  await sleep(50);
  await click('#feed .banner-actions button'); await sleep(150);
  const r = await q(`({ cls: document.querySelector('#report .verdict').className, why: document.querySelector('#report .verdict-why')?.textContent })`);
  assert.match(r.cls, /\bfailed\b/, 'an error is red, not a yellow warning');
  assert.equal(r.why, '领导：600 秒内没有回复（终端里可能有东西在等你操作）');
  await close();
});

scenario('the verify tab\'s red dot follows the latest result', async () => {
  await open();
  emit('onEvent', started());
  emit('onEvent', { v: 1, type: 'verify_result', phase: 'initial', round: 0, status: 'fail', output: 'x' });
  await sleep(50);
  assert.equal(await q(`$('tab-verify').classList.contains('alert')`), true);
  emit('onEvent', { v: 1, type: 'verify_result', phase: 'on_done', round: 2, status: 'pass', output: 'ok' });
  await sleep(50);
  assert.deepEqual(await q(`[$('tab-verify').classList.contains('alert'), $('tab-verify').classList.contains('fresh')]`), [false, true]);
  await close();
});

scenario('the environment check reads across, not one character per line', async () => {
  await open({ envCheck: () => new Promise(() => {}) });                   // still checking
  await click('#btn-settings'); await sleep(100);
  const r = await q(`(() => { const h = document.querySelector('#env-list > .hint'); const b = h.getBoundingClientRect(); return { text: h.textContent, w: b.width, h: b.height }; })()`);
  assert.equal(r.text, '检查中…');
  assert.ok(r.w > r.h * 2, `laid out on one line (${Math.round(r.w)}×${Math.round(r.h)})`);
  await close();
});

scenario('the diff toolbar keeps its search box on the same row', async () => {
  await open();
  await click('#tab-diff'); await sleep(50);
  const r = await q(`({ bar: document.querySelector('#diff-wrap .diff-bar').getBoundingClientRect().height, search: $('diff-search').getBoundingClientRect().width })`);
  assert.ok(r.search < 300, `the search box is compact (${Math.round(r.search)}px)`);
  assert.ok(r.bar < 45, `one row (${Math.round(r.bar)}px)`);
  await close();
});

scenario('trust fix: explicit trust choice, no generic Enter, exited terminal clears stale prompts', async () => {
  await open({ answerDialog: () => ({ ok: true, value: { pressed: 2 } }) });
  const dialog = { kind: 'trust', question: 'Security guide', hint: 'Enter to confirm · Esc to cancel', canEsc: true, canEnter: false,
    options: [{ n: 1, label: 'No, exit' }, { n: 2, label: 'Yes, I trust this folder' }], selected: 1 };
  emit('onTermState', { role: 'lead', state: 'starting', attention: true, dialog });
  await sleep(80);
  assert.doesNotMatch(await q(`$('attn').textContent`), /继续（Enter）/);
  assert.match(await q(`$('attn').textContent`), /信任此文件夹并继续/);
  assert.equal(await q(`document.querySelector('#attn button.primary').title`), 'Yes, I trust this folder');
  await js(`document.querySelectorAll('#attn .attn-opts button')[1].click()`); await sleep(80);
  assert.deepEqual(called('answerDialog').map((c) => c.args), [['lead', 2]]);
  emit('onTermState', { role: 'lead', state: 'exited', attention: true, dialog });
  await sleep(80);
  assert.equal(await q(`$('attn').hidden`), true);
  assert.equal(await q(`$('st-lead').textContent`), '已退出');
  assert.match(await q(`$('hint-lead').textContent`), /重新打开终端/);
  assert.equal(await q(`document.querySelector('#hint-lead button').disabled`), false);
  await close();
});

scenario('progress sidebar: real plan, live task steps, compact ETA and paused waits', async () => {
  await open({ info: () => runningInfo('s1'), loadHistory: () => [started()] });
  const plan = [{ step: '检查终端交互', status: 'completed' }, { step: '修复信任提示并实现进度侧栏', status: 'in_progress', estimated_minutes: 80 }, { step: '运行验收并审查结果', status: 'pending', estimated_minutes: 3 }];
  emit('onEvent', { type: 'leader_decision', round: 1, decision: 'delegate', title: '修复终端与工作计划', summary: '已定位菜单识别问题，开始实现。', plan, task: '修复信任菜单并添加侧栏', sid: 's1' });
  emit('onEvent', { type: 'executor_started', round: 1, task: '修复信任菜单并添加侧栏', sid: 's1' });
  emit('onTermData', { role: 'lead', data: 'Claude Code\r\n已完成排查，执行者正在修复信任菜单。\r\n', sid: 's1' });
  emit('onTermData', { role: 'worker', data: 'OpenAI Codex\r\n正在添加侧边计划和实时进度。\r\n', sid: 's1' });
  emit('onEvent', { type: 'agent_progress', role: 'worker', text: '正在运行终端交互回归测试', plan: [
    { step: '识别没有编号的信任选项', status: 'completed' }, { step: '验证 Enter 选择和退出清理', status: 'in_progress' }, { step: '检查侧栏布局与计时', status: 'pending' }], sid: 's1' });
  await sleep(120);
  let r = await q(`({ eta: $('progress-eta').textContent, count: $('progress-count').textContent, steps: $('progress-plan').children.length, taskSteps: $('progress-task-plan').children.length, activity: $('progress-activity').textContent })`);
  assert.equal(r.eta, '1h23m'); assert.equal(r.count, '1 / 3 已完成');
  assert.equal(r.steps, 3); assert.equal(r.taskSteps, 3); assert.match(r.activity, /回归测试/);
  await shot('progress-sidebar');
  emit('onTermState', { role: 'worker', state: 'busy', attention: true, dialog: null, sid: 's1' }); await sleep(70);
  assert.match(await q(`$('progress-stage').textContent`), /计时已暂停/);
  const eta = await q(`$('progress-eta').textContent`);
  await sleep(1100);
  assert.equal(await q(`$('progress-eta').textContent`), eta);
  emit('onTermState', { role: 'worker', state: 'busy', attention: false, dialog: null, sid: 's1' });
  emit('onEvent', { type: 'leader_decision', round: 2, decision: 'delegate', summary: '接着验收', plan: plan.map((s, i) => ({ ...s, status: i < 2 ? 'completed' : 'in_progress', estimated_minutes: 5 })), sid: 's1' }); await sleep(70);
  assert.equal(await q(`$('progress-eta').textContent`), '5m');
  assert.equal(await q(`$('progress-count').textContent`), '2 / 3 已完成');
  emit('onEvent', ended({ status: 'stopped', sid: 's1' })); await sleep(70);
  assert.equal(await q(`$('progress-eta').textContent`), '已结束');
  assert.equal(await q(`document.querySelectorAll('#progress-plan .completed').length`), 2, 'stopping never marks unfinished work complete');
  // HTML from an agent remains text.
  emit('onEvent', { type: 'agent_progress', role: 'worker', text: '<img src=x onerror=window.pwned=1>', sid: 's1' }); await sleep(50);
  assert.equal(await q(`$('progress-activity').querySelector('img')`), null);
  await close();
});

scenario('progress sidebar: reload and chat switch restore their own plan; narrow layout stays usable', async () => {
  const { createProgress, reduceProgress } = require('../../src/shared/progress');
  let p = reduceProgress(createProgress(), { type: 'run_started' });
  p = reduceProgress(p, { type: 'leader_decision', plan: [{ step: '计划 A', status: 'in_progress', estimated_minutes: 83 }] });
  const info = (sid, prog) => { const i = runningInfo(sid); i.run.progress = prog; return i; };
  await open({ info: () => info('s1', p), loadHistory: () => [started()], switchSession: () => ({ ok: true, value: info('s2', { ...createProgress(), status: 'running' }) }) });
  assert.match(await q(`$('progress-plan').textContent`), /计划 A/);
  await win.loadFile(INDEX); await sleep(500);
  assert.match(await q(`$('progress-plan').textContent`), /计划 A/);
  assert.equal(await q(`$('progress-eta').textContent`), '1h23m');
  win.setSize(1000, 740); await sleep(200);
  assert.equal(await q(`document.documentElement.scrollWidth > window.innerWidth`), false);
  assert.ok(await q(`$('progress-close').getBoundingClientRect().right <= window.innerWidth`));
  await click('#progress-close'); await sleep(70);
  assert.equal(await q(`$('work-progress').hidden`), true);
  await click('#btn-progress'); await sleep(70);
  assert.equal(await q(`$('work-progress').hidden`), false);
  await shot('progress-narrow');
  emit('onSessionShow', { sid: 's2' }); await sleep(300);
  assert.equal(await q(`$('progress-plan').children.length`), 0);
  emit('onEvent', { type: 'agent_progress', role: 'worker', text: 'OLD-CHAT', sid: 's1' }); await sleep(60);
  assert.doesNotMatch(await q(`$('work-progress').textContent`), /计划 A|OLD-CHAT/);
  await close();
});

scenario('progress sidebar: collapse and reopen remain clickable in a crowded narrow toolbar', async () => {
  await open({ info: () => runningInfo('s1'), loadHistory: () => [started()] });
  // Explicitly choose the open drawer; automatic narrow-window defaults must not override the person's choice.
  await pointerClick('#progress-close'); await pointerClick('#progress-expand');
  win.setSize(1000, 740); await sleep(150);
  emit('onEvent', { type: 'leader_started', round: 1, sid: 's1' });
  emit('onEvent', { type: 'notice', code: 'state_save_failed', level: 'warn', detail: 'fixture', sid: 's1' });
  emit('onEvent', { type: 'usage_live', run_tokens: 123456789, run_cost: 1234.56, sid: 's1' });
  await sleep(80);
  await pointerClick('#progress-close');
  assert.equal(await q(`$('work-progress').hidden`), true);
  assert.equal(await q(`$('progress-expand').hidden`), false);
  assert.equal(await q(`$('btn-progress').getAttribute('aria-expanded')`), 'false');
  // Monitoring keeps updating while hidden, and opening it never restarts any agent.
  emit('onEvent', { type: 'agent_progress', role: 'worker', text: '折叠期间仍在更新进度', plan: [{ step: '保持任务运行', status: 'in_progress' }], sid: 's1' });
  await pointerClick('#progress-expand');
  assert.equal(await q(`$('work-progress').hidden`), false);
  assert.match(await q(`$('progress-activity').textContent`), /折叠期间仍在更新进度/);
  assert.equal(await q(`$('progress-task-plan').children.length`), 1);
  assert.equal(await q(`document.activeElement.id`), 'progress-close');
  // Both the permanent toolbar icon and the panel's own folding arrow work repeatedly at different widths.
  for (const width of [1000, 1440, 1900]) {
    win.setSize(width, 900); await sleep(150);
    await pointerClick('#progress-close');
    await pointerClick('#btn-progress');
    assert.equal(await q(`$('work-progress').hidden`), false);
    const expanded = await q(`$('stage').getBoundingClientRect().width`);
    // In narrow windows the overlay covers the main toolbar, so its own folding arrow is the visible close control.
    await pointerClick(width <= 1350 ? '#progress-close' : '#btn-progress');
    assert.equal(await q(`$('work-progress').hidden`), true);
    if (width > 1350) assert.ok(await q(`$('stage').getBoundingClientRect().width`) > expanded + 200, 'folding gives the terminal area its width back');
    await pointerClick('#progress-expand');
  }
  win.setSize(1000, 740);
  for (const zoom of [1.25, 1.5]) {
    win.webContents.setZoomFactor(zoom); await sleep(150);
    await pointerClick('#progress-close');
    assert.equal(await q(`$('work-progress').hidden`), true);
    await pointerClick('#btn-progress');
    await pointerClick('#progress-close');
    await pointerClick('#progress-expand');
    assert.equal(await q(`$('work-progress').hidden`), false);
  }
  win.webContents.setZoomFactor(1); win.setSize(1440, 900); await sleep(150);
  await pointerClick('#progress-close');
  await win.loadFile(INDEX); await sleep(400);
  assert.equal(await q(`$('work-progress').hidden`), true, 'the folded state survives reload');
  await shot('progress-folded');
  await pointerClick('#progress-expand');
  assert.equal(await q(`$('progress-expand').hidden`), true);
  await shot('progress-expanded');
  win.webContents.sendInputEvent({ type: 'keyDown', keyCode: 'Escape' });
  win.webContents.sendInputEvent({ type: 'keyUp', keyCode: 'Escape' });
  await sleep(100);
  assert.equal(await q(`$('work-progress').hidden`), true);
  assert.equal(await q(`document.activeElement.id`), 'btn-progress');
  await pointerClick('#btn-progress');
  assert.equal(await q(`$('work-progress').hidden`), false);
  assert.equal(called('startRun').length, 0);
  assert.equal(called('closeTerminals').length, 0);
  await close();
});

scenario('native terminal protocol: compaction and free-text questions remain interactive', async () => {
  await open();
  emit('onTermState', { role: 'worker', state: 'busy', attention: false, transport: 'app-server', activity: { phase: 'compacting' }, sid: 's1' });
  await sleep(80);
  assert.equal(await q(`$('st-worker').textContent`), '压缩上下文中…');
  await shot('native-compaction');
  emit('onTermState', { role: 'worker', state: 'busy', attention: true, sid: 's1',
    dialog: { kind: 'input', question: 'Which folder?', hint: '', canEsc: true, canEnter: false, options: [], selected: null } });
  await sleep(80);
  assert.equal(await q(`$('attn').hidden`), false);
  await js(`document.querySelector('#attn input').value = 'chosen-folder'; document.querySelector('#attn input').dispatchEvent(new Event('input'));`);
  await js(`Array.from(document.querySelectorAll('#attn button')).find(b => b.textContent === '回答').click();`);
  await sleep(80);
  assert.deepEqual(called('answerDialog').at(-1).args, ['worker', { text: 'chosen-folder' }]);
  await shot('native-question');
  await close();
});

scenario('quality settings: named acceptance gates and timeouts survive draft saving and reach the run intact', async () => {
  await open({ startRun: () => ({ ok: true, value: { runId: RID } }) });
  await set('f-workspace', A); await set('f-goal', 'quality goal');
  await click('#btn-settings');
  await js(`document.getElementById('verify-suite-editor').open = true;`);
  await click('[data-add-check]');
  await js(`(() => {
    const row = document.querySelector('.verify-check-row');
    for (const [field, value] of Object.entries({ name: '构建', command: 'npm run build', timeout: '45' })) {
      const e = row.querySelector('[data-field=' + field + ']'); e.value = value; e.dispatchEvent(new Event('input'));
    }
  })()`);
  await set('f-verify', 'npm test'); await set('f-verify-timeout', '31');
  await js(`document.getElementById('f-hide').checked = true; document.getElementById('f-hide').dispatchEvent(new Event('change'));`);
  assert.match(await q(`$('launch-info').textContent`), /2 项全部通过/);
  assert.equal(await js(`JSON.parse(localStorage.getItem('orch.v2')).verifyChecks[0].timeoutMs`), 45000);
  await shot('quality-settings');
  await click('#sheet-close'); await click('#btn-start'); await sleep(80);
  const cfg = called('startRun').at(-1).args[0];
  assert.equal(cfg.verify, 'npm test'); assert.equal(cfg.verifyTimeoutSec, 31); assert.equal(cfg.hideVerify, true);
  assert.deepEqual(cfg.verifyChecks, [{ name: '构建', command: 'npm run build', timeoutMs: 45000 }]);
  await close();
});

scenario('diagnostics: resources, failure patterns and a private export remain accessible from settings', async () => {
  const diagnostic = { v: 1, generatedAt: new Date().toISOString(), runtime: { logicalCpus: 8, freeMemoryBytes: 2 * 1024 ** 3, totalMemoryBytes: 16 * 1024 ** 3, appRssBytes: 0.5 * 1024 ** 3, eventLoopP95Ms: 21 },
    active: [{ running: true }], recent: { sampled: 12, verified: 7, reviewed: 2, statuses: { transport_error: 3 }, storage: { recovered: 1 }, verification: { checks: 20, failed: 2, timedOut: 1 },
      turns: { lead: { calls: 10, failed: 1, averageMs: 1000 }, worker: { calls: 8, failed: 2, averageMs: 2000 } }, compactions: { lead: 1, worker: 3 } }, recommendations: [{ code: 'memory_pressure', message: '可用内存偏低' }] };
  await open({ diagnostics: () => ({ ok: true, value: diagnostic }), exportDiagnostics: () => ({ ok: true, value: 'C:\\diagnostics.json' }), openFeedback: () => ({ ok: true, value: true }) });
  await click('#btn-settings'); await sleep(80);
  assert.equal(called('diagnostics').length, 1);
  assert.match(await js(`document.querySelector('[data-diagnostics-body]').textContent`), /8 个逻辑 CPU/);
  assert.match(await js(`document.querySelector('[data-diagnostics-body]').textContent`), /终端连接故障 3/);
  await js(`document.getElementById('diagnostics-panel').scrollIntoView({ block: 'center' });`);
  await pointerClick('[data-diagnostics-export]');
  assert.equal(called('exportDiagnostics').length, 1);
  assert.match(await js(`document.querySelector('[data-diagnostics-feedback]').textContent`), /已导出/);
  await pointerClick('[data-feedback-open]');
  assert.equal(called('openFeedback').length, 1);
  assert.match(await js(`document.querySelector('[data-diagnostics-feedback]').textContent`), /已在浏览器中打开反馈页/);
  await pointerClick('[data-diagnostics-refresh]');
  assert.equal(called('diagnostics').length, 2);
  await shot('diagnostics-panel');
  await pointerClick('#sheet-close');
  assert.equal(await q(`$('sheet').hidden`), true, 'settings can still be closed after scrolling to diagnostics');
  await close();
});

scenario('lane data: settings say what ended multi-Worker runs left; the cleanup asks first and reports what it freed', async () => {
  let left = { runs: 2, kept: 1, bytes: 300 * 1024 ** 2, files: 1200, branches: 3 };
  await open({ laneData: () => ({ ok: true, value: left }),
    cleanLaneData: () => { left = { runs: 0, kept: 1, bytes: 0, files: 0, branches: 0 }; return { ok: true, value: { cleaned: [{ id: 'A' }, { id: 'B' }], kept: [{ id: 'C' }], failed: [], bytes: 300 * 1024 ** 2, branches: 3 } }; } });
  await click('#btn-settings'); await sleep(80);
  assert.equal(await q(`$('lanes-summary').textContent`), '2 次已结束的运行留下 300.0 MB（1200 个文件）、3 个 orchestra/ 分支；1 次运行还在进行或可以继续，不会动');
  assert.equal(await q(`$('lanes-clean').disabled`), false);
  await js(`document.getElementById('lanes-clean').scrollIntoView({ block: 'center' });`);
  await pointerClick('#lanes-clean'); await sleep(60);
  assert.equal(await q(`$('modal').hidden`), false, 'it asks before deleting');
  assert.match(await q(`$('modal-body').textContent`), /不能找回.*存档的补丁、报告和运行记录都保留/);
  await shot('lane-data-confirm');
  await click('#modal-cancel'); await sleep(40);
  assert.equal(called('cleanLaneData').length, 0, 'cancel deletes nothing');
  await pointerClick('#lanes-clean'); await sleep(60); await click('#modal-ok'); await sleep(80);
  assert.equal(called('cleanLaneData').length, 1);
  assert.match(await q(`$('toasts').textContent`), /已清理 2 次运行：释放 300\.0 MB，删除 3 个分支/);
  assert.equal(await q(`$('lanes-summary').textContent`), '没有可清理的数据；1 次运行还在进行或可以继续，不会动');
  assert.equal(await q(`$('lanes-clean').disabled`), true);
  await close();
});

// ---- the input box: mode, folders, @ files; what the run says back ----------------------------------------------------
// 2026-11-06: all four "fast" runs of the person's week had no check, so fast mode was silently not used (full Opus-Lead cost).
scenario('fast mode without any check says before sending that it will take the full path; with a check it says fast mode', async () => {
  await open({ workspaceStatus: (ws) => ({ workspace: ws, exists: true, repo: true, dirty: 0, runningElsewhere: false, error: '', checks: [] }) });
  await set('f-workspace', A); await set('f-goal', 'fix the typo'); await sleep(400);
  assert.equal(await q(`$('f-mode').textContent`), '快速 ▾');
  let t = await q(`$('launch-info').textContent`);
  assert.match(t, /快速模式用不上：没有验收命令/);
  assert.doesNotMatch(t, /快速模式(?!用不上)/, 'the plain fast-mode chip is not shown as if it applied');
  await set('f-verify', 'npm test'); await sleep(50);
  t = await q(`$('launch-info').textContent`);
  assert.doesNotMatch(t, /用不上/);
  assert.match(t, /快速模式/);
  await close();
});

scenario('mode: the chip picks fast / daily / standard / explore, fills its preset, is said before sending and reaches the run', async () => {
  await open({ startRun: () => ({ ok: true, value: { runId: RID } }) });
  await set('f-workspace', A); await set('f-goal', 'why is start-up slow?');
  assert.equal(await q(`$('f-mode').textContent`), '快速 ▾', 'a new conversation starts in fast mode');
  await pointerClick('#f-mode');
  assert.equal(await q(`!$('mode-pop').hidden`), true, 'the modes open from the chip');
  assert.deepEqual(await q(`[...document.querySelectorAll('#mode-list .mode-item')].map((b) => b.dataset.mode)`), ['fast', 'quick', 'standard', 'explore'], 'fast mode is offered first');
  await shot('mode-pop');
  await pointerClick('#mode-list [data-mode=explore]');
  const r = await q(`({ open: !$('mode-pop').hidden, chip: $('f-mode').textContent, cls: $('f-mode').className, rounds: $('f-rounds').value, stag: $('f-max-stagnation').value,
    info: $('launch-info').textContent, saved: JSON.parse(localStorage.getItem('orch.v2')).mode, checked: document.querySelector('#mode-list [aria-checked=true]').dataset.mode })`);
  assert.deepEqual(r, { open: false, chip: '探索 ▾', cls: 'mode-chip explore', rounds: '24', stag: '3', info: r.info, saved: 'explore', checked: 'explore' });
  assert.match(r.info, /探索模式/, 'the line above the input says it before sending');
  await click('#btn-start'); await sleep(80);
  const cfg = called('startRun').at(-1).args[0];
  assert.equal(cfg.mode, 'explore');
  assert.equal(cfg.maxRounds, 24);
  assert.equal(cfg.maxStagnation, 3);
  await close();
});

scenario('mode: fast is the default; a form saved before starts in fast, a mode picked from the chip is kept after a restart', async () => {
  await open({ startRun: () => ({ ok: true, value: { runId: RID } }) });
  assert.deepEqual(await q(`[$('f-mode').textContent, $('f-rounds').value]`), ['快速 ▾', '6'], 'nothing saved: fast, with its preset');
  // what an earlier version saved: always a mode, never whether the person chose it
  await js(`localStorage.setItem('orch.v2', ${JSON.stringify(JSON.stringify({ workspace: A, mode: 'standard', rounds: '10' }))})`);
  win.webContents.reload(); await sleep(900);
  assert.deepEqual(await q(`[$('f-mode').textContent, $('f-rounds').value]`), ['快速 ▾', '6'], 'an earlier saved form starts in fast mode');
  await pointerClick('#f-mode'); await pointerClick('#mode-list [data-mode=standard]');
  win.webContents.reload(); await sleep(900);
  assert.deepEqual(await q(`[$('f-mode').textContent, $('f-rounds').value]`), ['标准 ▾', '10'], 'a picked mode is remembered');
  await set('f-goal', 'x'); await click('#btn-start'); await sleep(80);
  assert.equal(called('startRun').at(-1).args[0].mode, 'standard');
  await close();
});

scenario('mode: fast is picked from the chip, says before sending that the Lead joins only when needed, and reaches the run', async () => {
  await open({ startRun: () => ({ ok: true, value: { runId: RID } }) });
  await set('f-workspace', A); await set('f-goal', 'add a --version flag'); await set('f-verify', 'npm test');
  await pointerClick('#f-mode');
  await pointerClick('#mode-list [data-mode=fast]');
  const r = await q(`({ chip: $('f-mode').textContent, cls: $('f-mode').className, rounds: $('f-rounds').value, stag: $('f-max-stagnation').value, info: $('launch-info').textContent })`);
  assert.deepEqual({ ...r, info: undefined }, { chip: '快速 ▾', cls: 'mode-chip fast', rounds: '6', stag: '2', info: undefined });
  assert.match(r.info, /快速模式/, 'the line above the input says it before sending');
  await click('#btn-start'); await sleep(80);
  const cfg = called('startRun').at(-1).args[0];
  assert.deepEqual([cfg.mode, cfg.maxRounds, cfg.maxStagnation], ['fast', 6, 2]);
  await close();
});

scenario('the folders the agents may change: ticked in the workspace\'s folders, shown on the chip, sent with the request, kept per workspace', async () => {
  const all = [{ path: 'src', dir: true }, { path: 'docs', dir: true }, { path: 'docs/api', dir: true }, { path: 'docs/guide', dir: true }];
  await open({
    startRun: () => ({ ok: true, value: { runId: RID } }),
    workspaceEntries: (ws, query, dirsOnly) => all.filter((e) => (!dirsOnly || e.dir) && (query.endsWith('/') ? e.path.startsWith(query) && !e.path.slice(query.length).includes('/') : !e.path.includes('/'))),
  });
  await set('f-workspace', A); await set('f-goal', 'fix the docs'); await sleep(100);
  assert.equal(await q(`$('f-scope').textContent`), '可改：全部 ▾');
  await pointerClick('#f-scope'); await sleep(150);
  const rows = () => q(`[...document.querySelectorAll('#scope-list .scope-row')].map((r) => r.querySelector('.scope-tick').textContent + r.querySelector('.pop-item').textContent)`);
  assert.deepEqual(await rows(), ['☐📁src ›', '☐📁docs ›']);
  await js(`document.querySelector('#scope-list .scope-tick').click()`); await sleep(120);
  assert.equal(await q(`$('f-scope').textContent`), '只改：src ▾');
  await js(`document.querySelectorAll('#scope-list .pop-item')[1].click()`); await sleep(120);
  assert.match(await q(`$('scope-here').textContent`), /project-A \/ docs/);
  assert.deepEqual(await rows(), ['☐📁api ›', '☐📁guide ›'], 'a folder opens to choose deeper');
  await js(`document.querySelector('#scope-list .scope-tick').click()`); await sleep(120);
  assert.match(await q(`$('scope-sum').textContent`), /已选：src\/、docs\/api\//);
  await shot('scope-pop');
  await click('#scope-up'); await sleep(120);
  await js(`document.querySelectorAll('#scope-list .scope-tick')[1].click()`); await sleep(120);
  assert.equal(await q(`$('scope-sum').textContent`), '已选：src/、docs/', 'ticking docs takes in docs/api');
  await js(`document.querySelectorAll('#scope-list .pop-item')[1].click()`); await sleep(120);
  assert.deepEqual(await q(`[...document.querySelectorAll('#scope-list .scope-tick')].map((t) => [t.textContent, t.disabled])`), [['☑', true], ['☑', true]], 'inside a ticked folder: included, not separately');
  await js(`document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }))`); await sleep(60);
  assert.match(await q(`$('launch-info').textContent`), /只改：src\/、docs\//);
  await click('#btn-start'); await sleep(80);
  assert.deepEqual(called('startRun').at(-1).args[0].scope, ['src', 'docs']);
  await set('f-workspace', B); await sleep(60);
  assert.equal(await q(`$('f-scope').textContent`), '可改：全部 ▾', 'another workspace has no scope');
  await set('f-workspace', A); await sleep(60);
  assert.equal(await q(`$('f-scope').textContent`), '只改：src、docs ▾', 'and the first one keeps its own');
  await close();
});

scenario('@ in the input: the list opens at once, narrows, a folder opens to its contents, and Enter inserts instead of sending', async () => {
  const all = [{ path: 'src', dir: true }, { path: 'README.md', dir: false }, { path: 'src/app.js', dir: false }, { path: 'src/util', dir: true }];
  await open({
    startRun: () => ({ ok: true, value: { runId: RID } }),
    workspaceEntries: (ws, query) => (query.endsWith('/') ? all.filter((e) => e.path.startsWith(query) && !e.path.slice(query.length).includes('/'))
      : !query ? all.filter((e) => !e.path.includes('/')) : all.filter((e) => e.path.toLowerCase().includes(query.toLowerCase()))),
  });
  await set('f-workspace', A);
  const type = (value) => js(`(() => { const g = document.getElementById('f-goal'); g.focus(); g.value = ${JSON.stringify(value)}; g.setSelectionRange(g.value.length, g.value.length); g.dispatchEvent(new Event('input')); })()`);
  const key = (k) => js(`document.getElementById('f-goal').dispatchEvent(new KeyboardEvent('keydown', { key: ${JSON.stringify(k)}, bubbles: true, cancelable: true }))`);
  const items = () => q(`[...document.querySelectorAll('#mention-pop .pop-item')].map((b) => b.textContent)`);
  await type('fix @'); await sleep(120);
  assert.equal(await q(`!$('mention-pop').hidden`), true, 'a bare @ opens the list');
  assert.deepEqual(await items(), ['📁src/', '📄README.md']);
  await shot('mention-pop');
  await type('fix @read'); await sleep(120);
  assert.deepEqual(await items(), ['📄README.md'], 'it narrows as you type');
  await type('fix @'); await sleep(120);
  await key('Enter'); await sleep(150);
  assert.equal(await q(`$('f-goal').value`), 'fix @src/', 'Enter inserted the folder');
  assert.deepEqual(await items(), ['📄app.jssrc', '📁util/src'], 'and the list shows what is inside it');
  await key('Enter'); await sleep(120);
  assert.equal(await q(`$('f-goal').value`), 'fix @src/app.js ');
  assert.equal(await q(`$('mention-pop').hidden`), true, 'a file closes the list');
  assert.equal(called('startRun').length, 0, 'none of those Enters sent the request');
  await type('fix @'); await sleep(120); await key('Escape'); await sleep(50);
  assert.equal(await q(`$('mention-pop').hidden`), true, 'Esc closes it');
  await type('mail me at a@b.com'); await sleep(120);
  assert.equal(await q(`$('mention-pop').hidden`), true, 'an @ inside a word is not a mention');
  await key('Enter'); await sleep(80);
  assert.equal(called('startRun').length, 1, 'with the list closed, Enter sends');
  await close();
});

scenario('requirement ledger in the plan panel: the lead\'s judgement shows per requirement; the person withdraws one through ⋯ and a confirm', async () => {
  const ledger = (withdrawn = false) => ({ revision: withdrawn ? 3 : 2, items: [
    { requirementId: 'R-001', text: 'ok.txt exists and the check passes', kind: 'required', status: 'active' },
    { requirementId: 'R-002', text: 'a CHANGELOG entry', kind: 'required', status: withdrawn ? 'withdrawn' : 'active' }] });
  await open({
    info: () => runningInfo('s1', { run: { ...runningInfo('s1').run, requirements: ledger(), reviewResults: {} } }),
    loadHistory: () => [started()],
    editRequirement: (op) => ({ ok: true, value: { uiOpId: 'ui-001', ledger: ledger(op.action === 'withdraw') } }),
  });
  await sleep(200);
  assert.equal(await q(`$('req-wrap').hidden`), false);
  assert.deepEqual(await q(`[...document.querySelectorAll('.req-item .req-id')].map((n) => n.textContent)`), ['R-001', 'R-002']);
  emit('onEvent', { v: 1, type: 'leader_decision', round: 2, decision: 'delegate', summary: 's', task: 'add CHANGELOG', protocol: 2, review: { batchId: 'b-001', results: [{ requirementId: 'R-001', status: 'met', evidenceRefs: ['ev-check-2'], basis: 'read it' }] }, sid: 's1' });
  await sleep(60);
  assert.equal(await q(`document.querySelector('.req-item .req-mark').textContent`), '已满足', 'the lead\'s judgement from the review');
  assert.match(await q(`document.querySelector('#feed .checklist').textContent`), /R-001 已满足 — ev-check-2：read it/);
  await js(`document.querySelectorAll('.req-item')[1].querySelector('.item-more').focus()`); await sleep(30);
  await pointerClick('.req-item:nth-child(2) .item-more'); await sleep(100);
  assert.equal(await q(`$('req-menu').hidden`), false);
  await shot('requirements');
  await click('#req-withdraw'); await sleep(120);
  assert.match(await q(`$('modal-title').textContent`), /撤回 R-002/);
  await click('#modal-ok'); await sleep(200);
  assert.deepEqual(called('editRequirement').map((c) => c.args[0]).map((o) => [o.action, o.id]), [['withdraw', 'R-002']]);
  assert.equal(await q(`document.querySelectorAll('.req-item.withdrawn').length`), 1);
  assert.equal(await q(`$('req-rev').textContent`), '第 3 版');
  await close();
});

scenario('delete a conversation: ⋯ on hover or a right click, a confirm, then its runs go to runs\\.trash\\; a running one is refused', async () => {
  let items = [thread(RID, 'old work', A, [RID]), thread(RID2, 'still going', B, [RID2], { status: 'running', runningIn: 'background' })];
  await open({
    listThreads: () => ({ items, more: false }),
    deleteThread: (id) => { items = items.filter((t) => t.id !== id); return { ok: true, value: { moved: 1 } }; },
  });
  await sleep(200);
  assert.equal(await q(`getComputedStyle(document.querySelector('.history-item .item-more')).opacity`), '0', '⋯ stays out of the way until hover or focus');
  await js(`document.querySelector('.history-item').focus()`); await sleep(50);   // keyboard focus shows it like a hover does
  await pointerClick('.history-item .item-more'); await sleep(100);
  assert.equal(await q(`$('thread-menu').hidden`), false, 'the ⋯ menu opens');
  await shot('thread-menu');
  await click('#thread-delete'); await sleep(150);
  assert.equal(await q(`$('modal').hidden`), false, 'a confirm comes first');
  assert.match(await q(`$('modal-body').textContent`), /runs\\\.trash\\/);
  await click('#modal-cancel'); await sleep(100);
  assert.equal(called('deleteThread').length, 0, 'cancel deletes nothing');
  await js(`document.querySelector('.history-item').dispatchEvent(new MouseEvent('contextmenu', { bubbles: true }))`); await sleep(100);
  assert.equal(await q(`$('thread-menu').hidden`), false, 'a right click opens the same menu');
  await click('#thread-delete'); await sleep(150);
  await click('#modal-ok'); await sleep(400);
  assert.deepEqual(called('deleteThread').map((c) => c.args[0]), [RID]);
  assert.deepEqual(await q(`[...document.querySelectorAll('.history-goal')].map((n) => n.textContent)`), ['still going'], 'the list no longer shows it');
  await js(`document.querySelector('.history-item').dispatchEvent(new MouseEvent('contextmenu', { bubbles: true }))`); await sleep(100);
  await click('#thread-delete'); await sleep(150);
  assert.equal(await q(`$('modal').hidden`), true, 'no confirm for a running conversation');
  assert.equal(called('deleteThread').length, 1, 'a running conversation is not deleted');
  await close();
});

scenario('folder chip (as in Claude Code): the folders used before with the current one ticked, or the system dialog; no typed path', async () => {
  const C = 'C:\\fixtures\\other-project';
  await open({
    listThreads: () => ({ items: [thread(RID, 'a', A, [RID]), thread(RID2, 'b', C, [RID2]), thread('t3', 'c', A.toLowerCase(), ['t3'])], more: false }),
    pickFolder: () => 'C:\\fixtures\\Picked',
    workspaceStatus: (ws) => ({ workspace: ws.toLowerCase() === A.toLowerCase() ? A : ws, exists: true, repo: true, dirty: 0, runningElsewhere: false, error: '' }),
  });
  assert.equal(await q(`$('f-workspace').type`), 'hidden', 'the path is not a text box');
  await set('f-workspace', A); await sleep(400);
  assert.equal(await q(`$('ws-chip-name').textContent`), 'project-A', 'the chip shows the folder name');
  await pointerClick('#f-browse'); await sleep(150);
  const r = await q(`({ open: !$('ws-pop').hidden, items: [...document.querySelectorAll('#ws-pop-recent .pop-item')].map((b) => [b.title, b.getAttribute('aria-checked')]) })`);
  assert.equal(r.open, true);
  assert.deepEqual(r.items, [[A, 'true'], [C, 'false']], 'each folder once (letter case aside), the current one first and ticked');
  await shot('folder-pop');
  await js(`document.querySelectorAll('#ws-pop-recent .pop-item')[1].click()`); await sleep(50);
  assert.equal(await q(`$('f-workspace').value`), C, 'an earlier folder');
  assert.equal(await q(`$('ws-pop').hidden`), true);
  await pointerClick('#f-browse'); await sleep(100);
  await click('#ws-pop-browse'); await sleep(100);
  assert.equal(await q(`$('f-workspace').value`), 'C:\\fixtures\\Picked', 'or the system dialog');
  await set('f-workspace', A.toLowerCase()); await sleep(500);
  assert.equal(await q(`$('f-workspace').value`), A, 'a remembered lower-cased path takes the spelling the app reports');
  await close();
});

scenario('what the person wrote that never reached the lead comes back into the input; the lead\'s brief and the exploration show in the log', async () => {
  await open();
  await set('f-goal', '');
  emit('onEvent', started());
  emit('onEvent', { v: 1, type: 'explore_charter', round: 1, question: 'Why is start-up slow?', success: 'a measured cause', stop: '3 empty rounds' });
  emit('onEvent', { v: 1, type: 'lead_brief', round: 2, text: '启动时从磁盘读了 40 MB，下一步看缓存。' });
  emit('onEvent', { v: 1, type: 'explore_step', round: 2, hypothesis: 'the cache is cold', learned: 'start-up reads 40 MB' });
  emit('onEvent', { v: 1, type: 'executor_started', round: 2, task: 't' });
  emit('onEvent', { v: 1, type: 'executor_finished', round: 2, ok: false, problems: ['still working after 4800s, the limit for one turn'], seconds: 4800, report: 'ran half', late: true });
  emit('onEvent', ended({ status: 'max_rounds', outcome: 'max rounds reached', undelivered_notes: ['也请顺便更新 README'] }));
  emit('onRunExit', {});
  await sleep(150);
  const r = await q(`({ goal: $('f-goal').value, feed: $('feed').textContent, toasts: $('toasts').textContent })`);
  assert.equal(r.goal, '也请顺便更新 README', 'the note is back in the input, to be sent as the next request');
  assert.match(r.toasts, /没有送到/);
  assert.match(r.feed, /启动时从磁盘读了 40 MB/);
  assert.match(r.feed, /算作回答的标准：a measured cause/);
  assert.match(r.feed, /这一轮验证：the cache is cold/);
  assert.match(r.feed, /到时间上限后补写/);
  assert.match(r.feed, /一直在忙，但已到单步上限 4800 秒/);
  await shot('brief-and-lost-note');
  await close();
});

scenario('no verify command: the project\'s own checks are offered before sending, and one click makes it the verify command', async () => {
  await open({
    startRun: () => ({ ok: true, value: { runId: RID } }),
    workspaceStatus: () => ({ workspace: A, exists: true, repo: true, dirty: 0, runningElsewhere: false, error: '',
      checks: [{ name: '快速检查', command: 'npm run check && npm run test:unit', why: 'package.json 里的 check / test:unit' }, { name: '测试', command: 'npm test', why: 'package.json 里的 test' }] }),
  });
  await set('f-workspace', A); await set('f-goal', 'fix it'); await sleep(500);
  const chips = await q(`[...document.querySelectorAll('#launch-info .suggest')].map((b) => b.textContent)`);
  assert.deepEqual(chips, ['用「快速检查」验收', '用「测试」验收']);
  await shot('verify-suggestions');
  await pointerClick('#launch-info .suggest');
  const r = await q(`({ verify: $('f-verify').value, sheet: !$('sheet').hidden, chips: document.querySelectorAll('#launch-info .suggest').length, info: $('launch-info').textContent })`);
  assert.equal(r.verify, 'npm run check && npm run test:unit');
  assert.equal(r.sheet, false, 'the click sets it; it does not open the settings like the rest of the line');
  assert.equal(r.chips, 0, 'once a verify command is set, nothing is offered');
  assert.match(r.info, /验收：npm run check/);
  await click('#btn-start'); await sleep(80);
  assert.equal(called('startRun').at(-1).args[0].verify, 'npm run check && npm run test:unit');
  await close();
});

scenario('the settings manage evidence-backed experience and show sources as read-only text', async () => {
  const lesson = { id: 'a'.repeat(64), status: 'candidate', claim: '曾在 lint focused unit test 失败。', check: { id: 'check-1', name: 'lint focused unit test' },
    source: { runId: RID, eventSeq: 4 }, validation: null, validationReason: '尚无干净交付通过记录。' };
  await open({ lessonsList: () => ({ ok: true, value: [lesson] }), lessonReadSource: (_id, _which, offset = 0) => ({ ok: true, value: offset === 0
    ? { runId: RID, eventSeq: 4, text: '{"type":"verify_result"}\\n', offset: 0, totalChars: 43, truncated: true, nextOffset: 24 }
    : { runId: RID, eventSeq: 4, text: 'read-only source', offset: 24, totalChars: 43, truncated: false, nextOffset: null } }) });
  await click('#btn-settings'); await sleep(150);
  assert.match(await q(`$('lessons-list').textContent`), /候选.*lint focused unit test/);
  await click('#lessons-list button'); await sleep(100);
  assert.match(await q(`$('modal-body').textContent`), /节选.*24\/43 字符/);
  await click('#modal-body button'); await sleep(80);
  assert.match(await q(`$('modal-body').textContent`), /read-only source/);
  assert.match(await q(`$('modal-body').textContent`), /已显示全部 43 字符/);
  await click('#modal-ok'); await close();
});

scenario('experience validation binds the selected run id and refreshes each lifecycle state', async () => {
  const id = 'b'.repeat(64), secondId = 'c'.repeat(64), validateRunIds = [];
  const candidate = { id, status: 'candidate', claim: '失败检查的有限观察。', check: { id: 'check-1', name: '中文构建检查' }, source: { runId: RID, eventSeq: 4 }, validation: null, validationReason: '等待核验' };
  let state = { ...candidate };
  let failSecondCandidate = false;
  let returnSecondFailure = false;
  const handlers = {
    lessonsList: () => ({ ok: true, value: [state] }),
    lessonValidationRuns: () => ({ ok: true, value: [
      { runId: RID, goal: 'older candidate' }, { runId: RID2, goal: 'selected clean run' },
    ] }),
    lessonValidate: (_lessonId, runId) => {
      validateRunIds.push(runId);
      if (failSecondCandidate) throw new Error('选定运行的验收证据已变化');
      if (returnSecondFailure) return { ok: false, error: '选定运行的验收证据已变化' };
      state = { ...state, status: 'validated', validation: { source: { runId }, commit: 'abc' } };
      return { ok: true, value: state };
    },
    lessonActivate: () => { state = { ...state, status: 'active' }; return { ok: true, value: state }; },
    lessonRevoke: () => { state = { ...state, status: 'revoked' }; return { ok: true, value: state }; },
  };
  await open(handlers); await click('#btn-settings'); await sleep(120);
  const clickLessonAction = (label) => js(`(() => { const b = [...document.querySelectorAll('#lessons-list button')].find((x) => x.textContent === ${JSON.stringify(label)}); if (!b) throw new Error('missing action ' + ${JSON.stringify(label)}); b.click(); })()`);
  await clickLessonAction('关联验证运行'); await sleep(80);
  await js(`(() => { const s = document.getElementById('modal').querySelector('select'); s.selectedIndex = 1; s.dispatchEvent(new Event('change')); })()`);
  await click('#modal-ok'); await sleep(120);
  assert.deepEqual(validateRunIds, [RID2], 'validation receives the selected option value, not its display label');
  assert.match(await q(`$('lessons-list').textContent`), /已验证/);
  await clickLessonAction('启用'); await sleep(100);
  assert.match(await q(`$('lessons-list').textContent`), /已启用/);
  await clickLessonAction('撤回'); await sleep(100);
  assert.match(await q(`$('lessons-list').textContent`), /已撤回/);

  state = { ...candidate, id: secondId }; failSecondCandidate = true;
  await click('#lessons-refresh'); await sleep(100);
  await clickLessonAction('关联验证运行'); await sleep(80); await click('#modal-ok'); await sleep(100);
  assert.match(await q(`$('toasts').textContent`), /验证失败：选定运行的验收证据已变化/);

  await js(`document.getElementById('toasts').replaceChildren()`);
  state = { ...candidate, id: 'd'.repeat(64) }; failSecondCandidate = false; returnSecondFailure = true;
  await click('#lessons-refresh'); await sleep(100);
  await clickLessonAction('关联验证运行'); await sleep(80); await click('#modal-ok'); await sleep(100);
  assert.match(await q(`$('toasts').textContent`), /验证失败：选定运行的验收证据已变化/);
  await close();
});

scenario('persistent job queue saves intent and exposes pause, cancel and reconciling states', async () => {
  let job = null, requestId = null;
  await open({
    workspaceStatus: () => ({ workspace: A, exists: true, repo: true, dirty: 0, runningElsewhere: false, error: '' }),
    jobsList: () => ({ ok: true, value: job ? [job] : [] }),
    jobEnqueue: (cfg, req) => { requestId = req; assert.equal(cfg.goal, 'queued task'); assert.equal(cfg.workspace, A); job = { jobId: 'job-ui', status: 'queued', config: cfg, runId: null, waitReason: '', result: null }; return { ok: true, value: job }; },
    jobPause: (id) => { assert.equal(id, 'job-ui'); job.status = 'paused'; job.waitReason = '由用户暂停'; return { ok: true, value: job }; },
    jobCancel: (id) => { assert.equal(id, 'job-ui'); job.status = 'cancelled'; job.waitReason = ''; return { ok: true, value: job }; },
  });
  await set('f-workspace', A); await set('f-goal', 'queued task');
  await click('#btn-queue'); await sleep(180);
  assert.ok(requestId && requestId.length >= 16, 'queue request has a stable id for a client retry');
  assert.match(await q(`$('job-queue-list').textContent`), /已排队/);
  assert.match(await q(`$('toasts').textContent`), /排入队列/);
  await click('#job-queue-list button'); await sleep(100);
  assert.match(await q(`$('job-queue-list').textContent`), /已暂停/);
  await click('#job-queue-list button'); await sleep(100);
  assert.match(await q(`$('job-queue-list').textContent`), /已取消/);
  job.status = 'reconciling'; job.runId = 'run-old'; job.waitReason = '仅有检查点，不能证明旧 CLI 已退出';
  await click('#job-queue-refresh'); await sleep(100);
  assert.match(await q(`$('job-queue-list').textContent`), /待核对/);
  assert.match(await q(`$('job-queue-list').textContent`), /不会自动重派/);
  assert.equal(called('startRun').length, 0, 'queue UI never makes the ordinary send path pretend the task is running');
  await close();
});

scenario('persistent job queue exposes its dedicated session separately from the manual session', async () => {
  let focused = '';
  await open({
    jobsList: () => ({ ok: true, value: [{ jobId: 'job-owner-ui', status: 'running', config: { goal: 'queue owned task' }, runId: 'run-job-owner', session: 'q2', sessionOwner: 'w1.q2', sessionKind: 'job-queue', waitReason: '', result: null }] }),
    focusWindow: (owner) => { focused = owner; return { ok: true, value: true }; },
  });
  await sleep(100);
  const row = await q(`$('job-queue-list').textContent`);
  assert.match(row, /队列专用会话/);
  assert.match(row, /与手动会话分开/);
  await click('#job-queue-list button'); await sleep(80);
  assert.equal(focused, 'w1.q2', 'the view action targets the queue-owned session even when it lives in another window');
  assert.equal(called('startRun').length, 0, 'viewing the queue session never dispatches another run');
  await close();
});

scenario('run-analysis capability shows a cited deterministic finding and adds it to the durable queue once', async () => {
  const request = 'analysis-' + RID;
  const analysisRequests = [];
  let holdRerun = false, rerunEnteredResolve, releaseRerun;
  const rerunEntered = new Promise((resolve) => { rerunEnteredResolve = resolve; });
  const rerunGate = new Promise((resolve) => { releaseRerun = resolve; });
  const findingId = 'f'.repeat(48);
  const analysis = { analysis: { findings: [{ level: 'bad', text: 'worker timeout in round 1', source: { runId: RID, events: [{ seq: 4, type: 'executor_finished' }] } }] }, report: 'read-only report' };
  let queued = null, enqueues = [];
  await open({
    capabilityList: () => ({ ok: true, value: { manifests: [{ id: 'orchestra.run-analysis', version: 1, name: '运行只读取证分析' }], autoAnalysis: true } }),
    capabilityRuns: () => ({ ok: true, value: [RID] }),
    capabilityGet: () => ({ ok: true, value: null }),
    capabilityAnalyse: async (runId, req) => { assert.equal(runId, RID); analysisRequests.push(req); if (holdRerun && req !== request) { rerunEnteredResolve(); await rerunGate; } return { ok: true, value: { receipt: { requestId: req, sourceRunId: RID, sourceHash: 'a'.repeat(64), capabilityId: 'orchestra.run-analysis', capabilityVersion: 1, manifestHash: 'b'.repeat(64), findingIds: [findingId], status: 'succeeded' }, result: analysis } }; },
    capabilityEnqueueFinding: (payload) => { enqueues.push(payload); queued ||= { jobId: 'job-analysis', status: 'queued', config: { goal: payload.config.goal } }; return { ok: true, value: queued }; },
    jobsList: () => ({ ok: true, value: queued ? [queued] : [] }),
  });
  await set('f-workspace', A); await set('f-goal', 'current queue form task');
  await click('#btn-settings'); await sleep(100);
  assert.equal(await q(`$('capability-run').value`), RID);
  await click('#capability-analyse'); await sleep(80);
  assert.equal(analysisRequests[0], request);
  assert.match(await q(`$('capability-results').textContent`), /worker timeout in round 1/);
  assert.match(await q(`$('capability-results').textContent`), /Run 20261018-010000-000001 #4 executor_finished/);
  const addButton = await q(`[...document.querySelectorAll('#capability-results button')].some((b) => b.textContent === '作为改进任务加入队列')`);
  assert.equal(addButton, true);
  holdRerun = true;
  await click('#capability-reanalyse'); await rerunEntered;
  await click('#capability-reanalyse'); // disabled synchronously while this operation is pending
  releaseRerun(); await sleep(80); holdRerun = false;
  assert.equal(analysisRequests.length, 2, 'explicit rerun starts a new operation');
  assert.notEqual(analysisRequests[1], analysisRequests[0], 'new source snapshot uses a new stable request id');
  assert.match(analysisRequests[1], new RegExp(`^analysis-${RID}-`));
  await click('#capability-results button'); await sleep(100);
  assert.equal(enqueues.length, 1); assert.equal(enqueues[0].requestId, `finding-${findingId}`);
  assert.equal(enqueues[0].capabilityRequestId, analysisRequests[1]); assert.equal(enqueues[0].runId, RID); assert.equal(enqueues[0].findingId, findingId);
  assert.equal(enqueues[0].config.workspace, A, 'the queued request uses the current validated project form');
  assert.match(await q(`$('job-queue-list').textContent`), /已排队|queued/i);
  await close();
});

scenario('public event source opens a paged text-only dialog from its stable run and source identity', async () => {
  const sourceId = 'a'.repeat(64), readCalls = [];
  await open({ readEvidenceSource: (runId, id, offset) => {
    readCalls.push([runId, id, offset]);
    return { ok: true, value: { status: 'ok', text: offset ? 'LAST中文🙂' : 'FIRST <img src=x onerror="alert(1)">', nextOffset: offset ? null : 20000 } };
  } });
  emit('onEvent', started());
  emit('onEvent', { type: 'public_events', role: 'worker', count: 95, evidence: { sourceId } });
  await sleep(80);
  await q("[...document.querySelectorAll('#feed button')].find(b=>b.textContent==='查看原文').click()");
  await sleep(80);
  assert.equal(await q("$('modal').hidden"), false);
  assert.match(await q("document.querySelector('#modal pre').textContent"), /FIRST <img/);
  assert.equal(await q("document.querySelectorAll('#modal img').length"), 0, 'untrusted source never executes HTML');
  await q("[...document.querySelectorAll('#modal button')].find(b=>b.textContent==='加载更多').click()"); await sleep(60);
  assert.match(await q("document.querySelector('#modal pre').textContent"), /LAST中文🙂/);
  assert.deepEqual(readCalls, [[RID, sourceId, 0], [RID, sourceId, 20000]]);
  await click('#modal-ok'); await close();
});

scenario('unmeasured native usage is displayed as unmeasured in the delivery report', async () => {
  const reportData = { status: 'error', outcome: 'native startup failed', verdict: { code: 'not_done', title: '未完成' }, rounds: 0,
    usage: { measured: { lead: false, worker: false }, tokens: { lead: null, worker: null }, cost: { lead: null, worker: null } },
    changes: { files: [], added: 0, deleted: 0 }, verify: {}, boundary: { checks: {}, blocked: [], violations: [] }, open: [] };
  await open({ getReport: () => ({ ok: true, value: { json: reportData } }) }); emit('onEvent', started());
  emit('onEvent', { type: 'delivery_report', report: reportData });
  await sleep(60);
  const report = await q("$('report').textContent");
  assert.match(report, /用量 未计量/); assert.match(report, /成本未计量/);
  assert.doesNotMatch(report, /用量 0 token|成本 \$0/);
  await close();
});

scenario('R1-AT43: top, history, notification and report agree, including unknown done without proof', async () => {
  const cases = [
    ['done', 'verified', '完成（已核验）', '✅ 任务完成'],
    ['unverified', 'not_done', '完成但未核验', '⚠ 完成但未能核验'],
    ['quota', 'not_done', '额度用完，已停止', '⚠ 额度用完了'],
    ['stopped', 'not_done', '已停止', '⏹ 已停止'],
    ['error', 'not_done', '出错', '❌ 运行出错'],
    ['done', null, '完成但未核验', '⚠ 完成但未能核验'],
    ['done', 'not_done', '未完成', '未完成'],
  ];
  const { notificationFor } = require('../../src/notify');
  for (const [status, code, label, title] of cases) {
    const report = { status, outcome: 'recorded facts', verdict: code ? { code, title: 'detail' } : null, rounds: 1, usage: { tokens: { lead: null, worker: null } }, changes: { files: [], added: 0, deleted: 0 }, verify: {}, boundary: { checks: {}, blocked: [], violations: [] }, open: [] };
    await open({ listThreads: () => ({ items: [thread(RID, 'one run', A, [RID], { status, verdict: code })], more: false }), getReport: () => ({ ok: true, value: { json: report } }) });
    emit('onEvent', started()); emit('onEvent', { type: 'delivery_report', report });
    const finish = ended({ status, outcome: 'recorded facts', verdict: report.verdict }); emit('onEvent', finish); await sleep(90);
    assert.equal(await q("$('status').textContent"), label);
    assert.equal(await q("document.querySelector('#report .verdict-conclusion').textContent"), label);
    assert.ok((await q("document.querySelector('.history-item').title")).includes('\n' + label));
    assert.equal(notificationFor({ ev: finish }).title, title);
    if (code !== 'verified') assert.notEqual(await q("$('status').className"), 'pill done');
    await close();
  }
});

scenario('R1-AT29: the external-change dialog requires an explicit keep or stop for the exact run and snapshot', async () => {
  const decisions = [];
  await open({ resolveWorkspaceChange: (...args) => { decisions.push(args); return true; } }); emit('onEvent', started());
  emit('onEvent', { type: 'workspace_change', run_id: RID, change_id: 'change-1', paths: ['human.txt'], message: 'paused' }); await sleep(60);
  assert.equal(await q("$('modal').hidden"), false); assert.match(await q("$('modal-body').textContent"), /不算 Worker 产物/);
  assert.deepEqual(decisions, [], 'App never auto-accepts a workspace change');
  await pointerClick('#modal-ok'); await sleep(60); assert.deepEqual(decisions[0], [RID, 'change-1', 'keep']);
  emit('onEvent', { type: 'workspace_change', run_id: RID, change_id: 'change-2', paths: ['new.txt'] }); await sleep(60);
  await pointerClick('#modal-cancel'); await sleep(60); assert.deepEqual(decisions[1], [RID, 'change-2', 'stop']);
  await close();
});

scenario('R1-AT23: failed persistence remains visible and report facts export is an explicit popup action', async () => {
  const exports = [], report = { status: 'storage_error', degraded: true, persistence: { saved: false }, verdict: { code: 'not_done', title: '未保存' }, rounds: 0, usage: {}, changes: { files: [], added: 0, deleted: 0 }, verify: {}, boundary: { checks: {}, blocked: [], violations: [] }, open: [], observationReport: { statement: '<img src=x onerror=alert(1)>', records: [] } };
  await open({ getReport: () => ({ ok: true, value: { json: report } }), exportReportFacts: id => { exports.push(id); return { ok: true, value: 'fixture/reports.json' }; } });
  emit('onEvent', started()); emit('onEvent', { type: 'delivery_report', report }); await sleep(70);
  assert.match(await q("$('report').textContent"), /未完整保存/); assert.equal(await q("document.querySelectorAll('#report img').length"), 0);
  assert.equal(await q("$('more-menu').hidden"), true); assert.deepEqual(exports, []);
  await pointerClick('#btn-more'); await pointerClick('#report-export-facts'); await sleep(60);
  assert.deepEqual(exports, [RID]); await close();
});

scenario('R1-takeover: popup actions show ownership, survive reload and return the exact request for reconciliation', async () => {
  const control = { role: 'worker', requestId: 'manual-1', state: 'active' };
  await open({
    info: () => ({ running: true, runId: RID, terminals: { lead: { state: 'idle' }, worker: { state: 'idle' } },
      run: { runId: RID, threadId: RID, workspace: A, goal: 'input ownership', stage: 'worker', round: 1, maxRounds: 4, manualControl: control, settings: settingsOf(A) } }),
    loadHistory: () => [started()],
    manualControl: (...args) => { if (args[2] === 'release') setTimeout(() => emit('onEvent', { type: 'manual_control', ...control, state: 'released' }), 10); return { ok: true, value: true }; },
  });
  assert.equal(await q("$('manual-banner').hidden"), false); assert.equal(await q("$('status').textContent"), '用户接管');
  assert.match(await q("$('manual-banner').textContent"), /自动发送已暂停/);
  assert.equal(await q("$('more-menu').hidden"), true); assert.deepEqual(called('manualControl'), []);
  await pointerClick('#btn-more'); assert.equal(await q("$('manual-worker').disabled"), true);
  await pointerClick('#manual-resume'); await sleep(60);
  assert.deepEqual(called('manualControl').map(c => c.args), [[RID, 'worker', 'release', 'manual-1']]);
  assert.equal(await q("$('manual-banner').hidden"), true); assert.equal(await q("$('status').textContent"), '运行中');
  await pointerClick('#btn-more'); await pointerClick('#manual-lead'); await sleep(50);
  assert.deepEqual(called('manualControl').at(-1).args, [RID, 'lead', 'take', '']);
  await close();
});

scenario('a run that ended while the window was minimized is caught up when the window is seen again', async () => {
  let live = true;
  const finished = ended({ status: 'done', outcome: 'done (evidence gate passed, verify passed)', rounds: 3 });
  await open({
    info: () => (live
      ? { running: true, runId: RID, session: 's1', owner: 'w1.s1', window: 'w1', terminals: { lead: { state: 'busy' }, worker: { state: 'busy' } },
        run: { runId: RID, threadId: RID, workspace: A, goal: 'minimized', stage: 'lead', round: 2, maxRounds: 20, settings: settingsOf(A) } }
      : { running: false, lastRunId: RID, currentThread: RID, session: 's1', owner: 'w1.s1', window: 'w1', terminals: { lead: { state: 'idle' }, worker: { state: 'idle' } } }),
    loadHistory: () => (live ? [started()] : [started(), finished]),
  });
  assert.equal(await q("$('status').textContent"), '运行中');
  live = false;                                            // the run ends; its events never reach the page
  emit('onSessionShow', { sid: 's1', restored: true }); await sleep(300);
  assert.equal(await q("$('btn-stop').disabled"), true, 'the page no longer offers to stop a run that is over');
  assert.notEqual(await q("$('status').textContent"), '运行中');
  assert.doesNotMatch(await q('document.title'), /运行中/);
  assert.ok(await q("[...document.querySelectorAll('.banner')].some((b) => /轮/.test(b.textContent))"), 'the ending from the run log is shown');
  await close();
});

scenario('restoring the window during a run redraws the terminals without reloading the run log', async () => {
  await open({
    info: () => ({ running: true, runId: RID, session: 's1', owner: 'w1.s1', window: 'w1', terminals: { lead: { state: 'busy' }, worker: { state: 'idle' } },
      run: { runId: RID, threadId: RID, workspace: A, goal: 'restore', stage: 'worker', round: 1, maxRounds: 5, settings: settingsOf(A) } }),
    loadHistory: () => [started()],
    termSnapshot: (role) => (role === 'worker' ? 'worker output while minimized' : ''),
  });
  emit('onEvent', { v: 1, type: 'executor_started', round: 1 }); await sleep(60);    // live events keep arriving
  const histories = called('loadHistory').length, snapshots = called('termSnapshot').length;
  emit('onSessionShow', { sid: 's1', restored: true }); await sleep(300);
  assert.equal(called('loadHistory').length, histories, 'the page followed the run all along: its log is not replayed again');
  assert.ok(called('termSnapshot').length > snapshots, 'the terminals are redrawn from the app');
  assert.match(await js("window.__termText ? window.__termText('worker') : document.getElementById('term-worker').textContent"), /worker output while minimized/);
  assert.equal(await q("$('status').textContent"), '运行中');
  await close();
});

scenario('R1-input-origin: real xterm distinguishes a device reply from physical cursor/function keys', async () => {
  await open({ info: () => ({ running: true, runId: RID, terminals: { lead: { state: 'idle' }, worker: { state: 'idle' } },
    run: { runId: RID, threadId: RID, workspace: A, goal: 'input origin', stage: 'lead', round: 1, maxRounds: 4, settings: settingsOf(A) } }), loadHistory: () => [started()] });
  emit('onTermData', { role: 'lead', data: '\x1b[6n' }); await sleep(150);
  assert.ok(called('termInput').some(c => /\x1b\[\d+;\d+R/.test(c.args[1]) && c.args[2] === 'terminal'), 'xterm device replies are tagged as terminal protocol');
  await js("document.querySelector('#term-lead .xterm-helper-textarea').focus()");
  win.webContents.sendInputEvent({ type: 'keyDown', keyCode: 'Right' }); win.webContents.sendInputEvent({ type: 'keyUp', keyCode: 'Right' }); await sleep(70);
  assert.ok(called('termInput').some(c => c.args[1] === '\x1b[C' && c.args[2] === 'person'), 'the Right key is always person input');
  win.webContents.sendInputEvent({ type: 'keyDown', keyCode: 'F3', modifiers: ['shift'] }); win.webContents.sendInputEvent({ type: 'keyUp', keyCode: 'F3', modifiers: ['shift'] }); await sleep(70);
  assert.ok(called('termInput').some(c => c.args[1] === '\x1b[1;2R' && c.args[2] === 'person'), 'Shift+F3 is person input even though its bytes resemble a cursor report');
  await close();
});

scenario('R1-AT54: live unknown usage is not zero, while a native measured zero is displayed as zero', async () => {
  await open(); emit('onEvent', started());
  emit('onEvent', { type: 'usage_live', run_tokens: null, run_cost: null, costs: { lead: null, worker: null }, details: { lead: null, worker: null } }); await sleep(60);
  assert.equal(await q("$('stat-tokens').textContent"), '未计量'); assert.equal(await q("$('stat-cost').textContent"), '未计量'); assert.equal(await q("$('cost-worker').textContent"), '未计量');
  assert.doesNotMatch(await q("$('stat-cost-wrap').title"), /累计 \$0/);
  emit('onEvent', { type: 'usage_live', run_tokens: 0, run_cost: 0, costs: { lead: 0, worker: 0 }, usage_measured: { lead: true, worker: true } }); await sleep(60);
  assert.equal(await q("$('stat-tokens').textContent"), '0'); assert.equal(await q("$('stat-cost').textContent"), '$0');
  emit('onEvent', { ...started(), prior_cost: { lead: null, worker: 0 }, prior_usage: { missing: 1 } });
  emit('onEvent', { type: 'usage_live', run_tokens: 0, run_cost: 0, costs: { lead: 0, worker: 0 } }); await sleep(60);
  assert.equal(await q("$('stat-cost').textContent"), '未计量', 'an unmeasured earlier request cannot become a free request');
  await close();
});

require('./worker-tabs.cjs')({ scenario, open, close, emit, started, js, q, click, pointerClick, shot, sleep, called });
require('./worker-control.cjs')({
  scenario, open, close, emit, q, js, pointerClick, called, shot, sleep, RID, A, settingsOf,
});
require('./strategy-selection.cjs')({
  scenario, open, close, emit, started, js, q, pointerClick, shot, sleep, called, getWindow: () => win, RID,
});
require('./round-controls.cjs')({
  scenario, open, close, emit, started, js, q, click, pointerClick, called, shot, sleep, RID, A, settingsOf, getWindow: () => win,
});
require('./orchestration-pause.cjs')({
  scenario, open, close, emit, js, q, pointerClick, called, shot, sleep, RID, A, settingsOf, getWindow: () => win,
});
require('./delivery-states.cjs')({
  scenario, open, close, emit, started, js, q, pointerClick, called, shot, sleep, RID, A, settingsOf, getWindow: () => win,
});
require('./delivery-evidence.cjs')({
  scenario, open, close, emit, started, q, pointerClick, click, called, shot, sleep, RID,
});
require('./observations.cjs')({
  scenario, open, close, q, pointerClick, click, set, called, shot, sleep, RID, getWindow: () => win,
});
require('./self-development.cjs')({ scenario, open, close, q, pointerClick, click, set, called, shot, sleep });
require('./r1-states.cjs')({ scenario, open, close, emit, started, ended, roles, settingsOf, RID, A, js, q, set, click, pointerClick, shot, sleep, called, getWindow: () => win });

async function main() {
  const only = process.env.ORCH_UI_ONLY || '';
  const selected = scenarios.filter((s) => !only || s.name.includes(only));
  if (!selected.length) throw new Error('No UI scenarios matched ORCH_UI_ONLY');
  let failed = 0;
  for (const s of selected) {
    const t0 = Date.now();
    currentScenario = s.name;
    try { await s.fn(); console.log(`✔ ${s.name} (${Date.now() - t0}ms)`); } catch (e) {
      failed++;
      console.log(`✖ ${s.name}\n  ${String(e && e.stack || e).split('\n').slice(0, 6).join('\n  ')}`);
      await close();
    }
  }
  // A script error on the page fails the run even when every scenario's own assertions passed.
  for (const e of pageErrors) console.log(`✖ page script error in [${e.scenario}]: ${e.text}`);
  if (pageErrors.length) failed += pageErrors.length;
  console.log(`ℹ ui scenarios ${selected.length} of ${scenarios.length}, failed ${failed}`);
  app.exit(failed ? 1 : 0);
}
app.whenReady().then(main).catch((e) => { console.error(e.stack); app.exit(1); });
