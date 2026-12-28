'use strict';
// AT53: real Electron layout + keyboard checks, controlled public-event fixtures. Native execution is verified separately.
const fs = require('node:fs'), path = require('node:path'), crypto = require('node:crypto'), assert = require('node:assert/strict');
module.exports = h => {
  const { scenario, open, close, emit, started, ended, roles, settingsOf, RID, A, js, q, click, pointerClick, shot, sleep, getWindow } = h;
  const goal = '核对中文路径与研究结果：保留原有修改，输出可复算的数据';
  const longFile = '研究结果/中文目录/一份需要在窄窗口与放大布局下仍能完整查看的实验结果与核验说明-2026-10-22.json';
  const states = ['01-idle', '02-starting', '03-worker-running', '04-lead-verifying', '05-native-approval', '06-person-takeover', '07-worker-failed', '08-startup-failed', '09-quota-ended', '10-cancel-report', '11-success-report', '12-history-recovery', '13-app-observation', '14-narrow-window'];
  for (const [index, name] of states.entries()) scenario('R1-screen-' + name, async () => {
    const display = { width: index === 13 ? 1366 : 1920, height: index === 13 ? 768 : 1080, zoom: [1, 1.25, 1.5][index % 3], theme: index % 2 ? 'dark' : 'light' };
    const status = name.includes('quota') ? 'quota' : name.includes('cancel') ? 'stopped' : name.includes('failed') ? 'error' : 'done';
    const report = { status, outcome: status === 'quota' ? '额度不足；部分文件已保存，未经 Lead 最终审核。' : name.includes('startup') ? '启动前失败，任务未派发；请检查 CLI 登录和权限。' : '已保存实际文件和核验事实。',
      degraded: status !== 'done', verdict: { code: status === 'done' ? 'verified' : 'not_done', title: status === 'done' ? '交付核验通过' : '未经 Lead 最终审核' }, rounds: 1,
      usage: { tokens: { lead: null, worker: null }, cost: { lead: null, worker: null } }, changes: { files: [{ path: longFile, added: 2, deleted: 0 }], added: 2, deleted: 0 },
      verify: { configured: true, command: 'node verify-result.js', runs: [] }, boundary: { checks: {}, blocked: [], violations: [] }, open: status === 'done' ? [] : ['请处理原因后明确选择是否继续'],
      checklist: [{ item: '研究数据实际存在且字段经过读取', met: status === 'done', evidence: 'ev-artifact-1；可回溯来源 SHA-256' }],
      observationReport: { statement: '只读观察，来自已有运行事实；不增加模型调用。', records: [{ observation: '原生审批期间自动输入暂停，等待人的明确回答。', attribution: { hypothesis: 'unknown', confidence: 'unknown' } }] } };
    if (index === 7) Object.assign(report, { rounds: 0, changes: { files: [], added: 0, deleted: 0 }, checklist: [], verify: { configured: false, command: null, runs: [] } });
    const handlers = { getReport: () => ({ ok: true, value: { json: report } }) };
    if (index >= 2 && index <= 6) {
      handlers.info = () => ({ running: true, runId: RID, terminals: { lead: { state: 'idle' }, worker: { state: 'idle' } },
        run: { runId: RID, threadId: RID, workspace: A, goal, stage: index === 3 ? 'lead' : 'worker', round: 1, maxRounds: 4, startedAt: Date.now() - 10000, settings: { ...settingsOf(A), maxRounds: 4 } } });
      handlers.loadHistory = () => [started(RID, goal)];
    }
    if (index === 1) handlers.info = () => ({ launching: true, running: false, terminals: { lead: { state: 'starting' }, worker: { state: 'starting' } } });
    if (index === 11) {
      handlers.interruptedRuns = () => [{ id: RID, goal, workspace: A, round: 2, maxRounds: 4, phase: 'worker', resumable: true, roles }];
      handlers.resumeCheck = () => ({ ok: true, value: { ok: true } });
      handlers.loadHistory = () => [started(RID, goal), { type: 'executor_started', round: 1, title: '中断前的实验', task: longFile }];
    }
    await open(handlers, display);
    if (![0, 1, 7, 11, 13].includes(index)) {
      if (index < 2 || index > 6) {
        emit('onEvent', { ...started(RID, goal), limits: { max_rounds: 4 } });
      }
      emit('onEvent', { type: 'round_started', round: 1, max_rounds: 4 });
      for (const role of ['lead', 'worker']) {
        emit('onTermState', { role, state: 'idle' });
        emit('onTermData', { role, data: `${role === 'lead' ? 'Lead：核对任务与原始证据' : 'Worker W1：在本会话执行'}\r\n${longFile}\r\n` });
      }
    }
    if (index === 2 || index === 6) {
      emit('onEvent', { type: 'executor_started', round: 1, title: '验证有界研究结果', task: '保留现有文件，写出实验产物并报告原始数值。' });
      emit('onTermState', { role: 'worker', state: 'busy', activity: { phase: 'tool' } });
      if (index === 6) { emit('onEvent', { type: 'executor_finished', round: 1, ok: false, seconds: 1, report: '实际命令退出 1，现有结果保留。', problems: ['命令退出 1；现有结果已保留，等待 Lead 评估。'] }); emit('onTermState', { role: 'worker', state: 'idle' }); }
    }
    if (index === 3) {
      emit('onEvent', { type: 'executor_started', round: 1, title: '产物已写出，等待审核', task: longFile });
      emit('onEvent', { type: 'executor_finished', round: 1, ok: true, seconds: 1, report: '产物已写出，字段与哈希已由 App 收集。' });
      emit('onEvent', { type: 'verify_result', round: 1, phase: 'after_executor', ok: true, status: 'pass', output: 'App 检查通过，等待 Lead 实际读取和审查。' });
      emit('onEvent', { type: 'leader_started', round: 2 }); emit('onTermState', { role: 'lead', state: 'busy' });
      emit('onTermData', { role: 'lead', data: '\r\n正在读取实际产物，核对 App 检查结果与需求……\r\n' });
    }
    if (index === 4) emit('onTermState', { role: 'worker', state: 'busy', attention: true, dialog: { kind: 'permission', question: '执行这条命令？', options: [{ n: 1, label: 'Yes' }, { n: 2, label: 'No' }] } });
    if (index === 5) emit('onEvent', { type: 'manual_control', role: 'worker', requestId: 'screen-manual', state: 'active', owner: 'person' });
    if (index === 7) emit('onEvent', { type: 'run_preflight_failed', run_id: RID, goal, workspace: A, message: report.outcome, noTaskSubmitted: true });
    if ([7, 8, 9, 10, 12].includes(index)) {
      emit('onEvent', { type: 'delivery_report', report }); emit('onEvent', ended({ status, outcome: report.outcome, verdict: report.verdict, rounds: report.rounds }));
      emit('onRunExit', {}); await sleep(140);
      if (index === 12) { await click('#report .report-observations summary'); await js("document.querySelector('#report .report-observations').scrollIntoView({block:'center'})"); }
    }
    if (index === 13) {
      await h.set('f-workspace', 'C:\\中文项目\\研究资料');
      await shot('r1-' + name + '-before-menu');
      await pointerClick('#btn-more'); await pointerClick('#btn-more');
    }
    await sleep(180);
    const win = getWindow();
    assert.equal(win.webContents.getZoomFactor(), display.zoom);
    assert.deepEqual(win.getContentSize(), [display.width, display.height], 'actual content dimensions must equal the claimed resolution');
    win.webContents.sendInputEvent({ type: 'keyDown', keyCode: 'Tab' }); win.webContents.sendInputEvent({ type: 'keyUp', keyCode: 'Tab' }); await sleep(60);
    const layout = await js(`(() => {
      const visible = selector => { const e = document.querySelector(selector), b = e?.getBoundingClientRect(); if (!b || b.width <= 0 || b.height <= 0) return false;
        const x = b.left + b.width/2, y = b.top + b.height/2, top = document.elementFromPoint(x,y); return x >= 0 && y >= 0 && x < innerWidth && y < innerHeight && (e === top || e.contains(top)); };
      const focus = document.activeElement; return { width: innerWidth, height: innerHeight, zoom: devicePixelRatio, horizontalOverflow: document.documentElement.scrollWidth > innerWidth,
        menuClickable: visible('#btn-more'), composerClickable: visible('#btn-start'), keyboardFocus: focus?.tagName !== 'BODY' && focus?.getBoundingClientRect().width > 0,
        status: document.getElementById('status').textContent, theme: matchMedia('(prefers-color-scheme: dark)').matches ? 'dark' : 'light' };
    })()`);
    console.log('R1_LAYOUT', JSON.stringify({ name, display, layout }));
    await shot('r1-' + name);
    assert.equal(layout.horizontalOverflow, false, 'page overflow'); assert.equal(layout.menuClickable, true, 'menu hit target'); assert.equal(layout.composerClickable, true, 'composer hit target'); assert.equal(layout.keyboardFocus, true, 'visible keyboard focus'); assert.equal(layout.theme, display.theme);
    if (index === 1) assert.match(layout.status, /启动/);
    if (index === 5) assert.equal(layout.status, '用户接管');
    if (index === 11) assert.equal(await q("$('resume-bar').hidden"), false);
    if (index === 12) assert.equal(await q("document.querySelector('#report .report-observations').open"), true);
    if (process.env.ORCH_UI_SHOTS) {
      const file = path.join(process.env.ORCH_UI_SHOTS, 'r1-' + name + '.png'), bytes = fs.readFileSync(file);
      fs.appendFileSync(path.join(process.env.ORCH_UI_SHOTS, 'r1-states.jsonl'), JSON.stringify({ name, display, layout, evidenceType: 'real Electron controlled-event layout and keyboard interaction; native CLI acceptance is separate', image: path.basename(file), sha256: crypto.createHash('sha256').update(bytes).digest('hex') }) + '\n');
    }
    await close();
  });
};
