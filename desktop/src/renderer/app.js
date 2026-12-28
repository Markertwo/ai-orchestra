(() => {
  'use strict';
  // The page is split over several files; what they share lives on this one object (see split-off files at the end of index.html).
  const O = window.OrchApp || (window.OrchApp = {});
  Object.assign(O, { clearSideAnswers, renderProgress, resetState, setCost, setPrior, setSaveWarn, setStatus, showCost, showManualControl, toggleSheet, updateTitle }); // functions of this file the split-off files call (through O)
  // Everything the agents write is untrusted text: it is only ever set via textContent (or drawn by the terminal widget).
  const { $, el } = window.OrchDom;
  const { ask, askPipeLimit, trapTab, toast, readableError } = window.OrchDialogs;
  const { conclusionOf, explain } = window.OrchConclusion;
  const { ROLES, ROLE_LABEL, roleName, ENGINE_LABEL, RESULT, PILL_TONE, BANNER_TONE, DECISION, VERIFY, PHASE, LEVEL, NOTICE, NOTICE_DETAIL, VERDICT_CLASS, fmtTokens, fmtUsd, outcomeText, secondsText } = window.OrchWording;
  // Later names are passed as calls, so this can sit above their definitions.
  const __runEnvCheckSource = window.createSettingsData({
    fmtUsd: (n) => fmtUsd(n), ago: (ms) => O.ago(ms), readForm: () => O.readForm(), refreshJobs: () => O.refreshJobs() });
  O.runEnvCheck = __runEnvCheckSource.runEnvCheck;
  const dismissEnv = __runEnvCheckSource.dismissEnv;
  const loadCosts = __runEnvCheckSource.loadCosts;
  const setCostView = __runEnvCheckSource.setCostView;
  const loadLaneData = __runEnvCheckSource.loadLaneData;
  const cleanLaneData = __runEnvCheckSource.cleanLaneData;
  O.loadCapabilities = __runEnvCheckSource.loadCapabilities;
  const loadCapabilityResult = __runEnvCheckSource.loadCapabilityResult;
  const runCapabilityAnalysis = __runEnvCheckSource.runCapabilityAnalysis;
  const runFreshCapabilityAnalysis = __runEnvCheckSource.runFreshCapabilityAnalysis;

  O.verifyEditor = window.createVerificationEditor($('verify-suite-editor'), () => { O.saveForm(); O.renderLaunchInfo(); });
  const diagnosticsPanel = window.createDiagnosticsPanel($('diagnostics-panel'), window.orch);
  const __selfDevPanelSource = window.createDevelopmentPanels({ root: $('observations'), api: window.orch, ask, toast, close: O.closePop,
    readConfig: O.readForm, beforeStart: O.saveDraft, current: () => O.openSeq,
    observationCurrent: () => ({ view: O.openSeq, draft: O.draftKey(), text: $('f-goal').value }) });
  O.selfDevPanel = __selfDevPanelSource.selfDevPanel;
  O.observationsPanel = __selfDevPanelSource.observationsPanel;
  O.strategyPanel = window.createStrategyPanel(window.orch);
  const manualPanel = window.createManualPanel(setStatus);
  O.workerControlPanel = window.createWorkerControlPanel({ api: window.orch, ask, toast, close: O.closePop,
    selected: () => O.workerTabs?.controlFor(), current: () => ({ running: O.running, runId: O.liveRunId || O.state.runId, view: O.openSeq }) });
  O.sourceReader = window.createSourceReader({
    api: window.orch, current: () => ({ runId: O.viewRunId, revision: O.openSeq }), ask, toast,
  });
  O.roundPanel = window.createRoundPanel({
    api: window.orch, current: () => ({ running: O.running, runId: O.liveRunId || O.state.runId }), ask, toast,
  });
  O.pausePanel = window.createPausePanel({
    api: window.orch, current: () => ({ running: O.running, runId: O.liveRunId || O.state.runId }), close: O.closePop, status: setStatus, toast,
  });
  O.EFFORTS = { claude: ['low', 'medium', 'high', 'xhigh', 'max'], codex: ['low', 'medium', 'high', 'xhigh', 'max'], agy: ['low', 'medium', 'high', 'xhigh', 'max'] };
  O.ENGINE_SHORT = { claude: 'Claude', codex: 'Codex', agy: 'Antigravity' };
  // agy model ids carry their effort tier (gemini-3.8-flash-high): such a model offers no separate effort
  O.AGY_TIERED = /-(?:low|medium|high|xhigh|max)$/;
  O.TERM_STATE = { closed: '未启动', starting: '启动中…', ready: '就绪', busy: '工作中…', idle: '空闲', exited: '已退出' };
  const { createProgress, reduceProgress, remaining, formatRemaining } = window.OrchProgress;
  O.progress = createProgress();
  let planSig = '';
  let taskPlanSig = '';
  O.reqs = { items: [], revision: 0, results: {} };          // the run's requirement ledger as shown in the plan panel (see renderReqs)

  function drawSteps(id, steps) {
    $(id).replaceChildren(...steps.map((s, i) => {
      const row = el('li', 'work-step ' + s.status, '', el('span', 'step-mark', s.status === 'completed' ? '✓' : s.status === 'in_progress' ? '●' : String(i + 1)), el('span', 'step-text', s.step));
      row.setAttribute('aria-label', `${s.step}：${{ pending: '待开始', in_progress: '进行中', completed: '已完成' }[s.status]}`);
      if (s.status !== 'completed' && s.estimated_minutes) row.append(el('span', 'step-est', '约 ' + formatRemaining(s.estimated_minutes * 60)));
      return row;
    }));
  }
  function renderProgress() {
    const p = O.progress;
    const wait = p.status === 'running' && Object.keys(p.waits).length > 0;
    const stage = { lead: '领导正在规划 / 审查', worker: '执行者正在工作', verify: '正在验收', confirm: '等待你的回答' };
    $('progress-stage').textContent = wait ? '等待你处理 · 计时已暂停' : p.status === 'running' ? (stage[p.stage] || '正在准备终端') : p.conclusion ? p.conclusion.label : (p.status === 'idle' ? '等待任务' : '运行已结束');
    $('progress-stage').className = 'work-state' + (wait ? ' waiting' : p.status !== 'running' ? ' ended' : '');
    const eta = remaining(p);
    $('progress-eta').textContent = eta.text;
    $('progress-eta-note').textContent = p.status !== 'running'
      ? (p.status === 'idle' ? '开始任务后，领导会给出计划和工时估计。' : '这是本次请求的最后进度。')
      : eta.paused ? '等待你的时间不计入预计工时；处理后继续更新。'
        : p.estimateSeconds === null ? '等待领导估计剩余工时；步骤完成后会更新。'
          : '按领导估计的剩余工时倒计时，随计划更新；实际用时可能变化。';
    const done = p.plan.filter((s) => s.status === 'completed').length;
    $('progress-count').textContent = p.plan.length ? `${done} / ${p.plan.length} 已完成` : '尚未制定';
    $('progress-bar').value = p.plan.length ? Math.round(done * 100 / p.plan.length) : 0;
    $('progress-bar').setAttribute('aria-valuetext', $('progress-count').textContent);
    $('progress-plan-empty').hidden = p.plan.length > 0;
    $('progress-plan-empty').textContent = p.status === 'idle' ? '发送目标后，计划会出现在这里。' : p.status === 'running' ? '尚未收到整体计划，领导更新后会自动显示。' : '本次运行没有提供整体计划。';
    const sig = JSON.stringify(p.plan);
    if (sig !== planSig) { planSig = sig; drawSteps('progress-plan', p.plan); }
    $('progress-task-wrap').hidden = !p.task && !p.taskPlan.length;
    $('progress-task').textContent = p.task;
    const taskSig = JSON.stringify(p.taskPlan);
    if (taskSig !== taskPlanSig) { taskPlanSig = taskSig; drawSteps('progress-task-plan', p.taskPlan); }
    $('progress-activity').textContent = p.activity ? `${ROLE_LABEL[p.activity.role] || '应用'}：${p.activity.text}` : '还没有活动';
    const seconds = p.activity ? Math.max(0, Math.floor((Date.now() - p.activity.at) / 1000)) : 0;
    $('progress-age').textContent = p.activity ? seconds < 60 ? '刚刚' : `${Math.floor(seconds / 60)}m 前` : '';
  }



  // how much the team does on its own, chosen in the input box (see the input's pop-ups below)
  const { MODES, normalizeMode } = window.OrchModes;
  // A new conversation starts in fast mode (the Lead joins only when the App's checks or the change need it). Only a mode the
  // person picked from the chip is remembered; a form saved before (always "standard" then) starts in fast mode too.
  // Runs without a mode (resumed old runs, the queue) keep the protocol's own default (shared/modes.js).
  O.NEW_MODE = 'fast';
  O.mode = O.NEW_MODE;
  O.modePicked = false;
  O.scopeState = { ws: '', folders: [] };   // the folders the agents may change, for the workspace `ws` (see renderScope)

  O.FORM_FIELDS = ['f-workspace', 'f-browse', 'f-mode', 'f-scope', 'f-verify', 'f-verify-timeout', 'f-hide', 'f-rounds', 'f-lead-timeout', 'f-worker-timeout', 'f-confirm', 'f-multi-worker', 'f-max-workers', 'f-autonomy', 'f-auto-checks', 'f-max-tokens', 'f-max-stagnation',
    'btn-clear', 'btn-swap', 'btn-terminals', 'btn-close-terminals',
    ...ROLES.flatMap((r) => [`${r}-engine`, `${r}-model`, `${r}-model-custom`, `${r}-effort`, `${r}-speed`]), 'worker-network', 'worker-permission'];
  O.FORM_FIELDS.push('f-strategy');

  O.feed = $('feed');
  O.goalBox = $('f-goal');
  O.IDLE_PLACEHOLDER = '描述你想做成什么…（Enter 发送，Shift+Enter 换行，@ 引用文件，/btw 顺便问领导一句）';
  // the /btw answers belong to the conversation on screen: another one starts without them
  function clearSideAnswers() { const box = $('side-answers'); box.replaceChildren(); box.hidden = true; }
  O.RUNNING_PLACEHOLDER = '运行中：在这里写给领导的话会马上交给领导，执行者工作时也一样（Enter 发送）。只想顺便问一句、不影响运行：/btw 问题';
  O.state = undefined;
  O.running = false;
  O.clock = null;
  O.runStart = 0;
  O.blocked = 0;
  O.termState = { lead: { state: 'closed' }, worker: { state: 'closed' } };
  O.appliedSig = '';

  // details / priorUsage: the same costs split into billed parts per role (see renderCostSplit); null until the app sends them
  O.manualControl = null;
  let inputNoticeAt = 0;
  function resetState() { O.state = { cards: {}, maxTokens: 0, cost: null, costs: { lead: null, worker: null }, prior: { lead: 0, worker: 0 }, unpriced: false, details: null, priorUsage: null }; }
  resetState();
  // A conversation can hold many requests (runs). The log shows them one after another; the report, diff and verify panels show ONE
  // of them: `viewRunId` (the newest unless you pick another in the drawer). What each run's panels need is kept per run.
  O.viewRunId = null;
  O.threadRuns = [];                          // [{ id, goal }] of the conversation in the log, oldest first
  O.perRun = {};                              // run id -> { lastDiff, verify: { head, out, run, file, fail } }
  O.runData = (id) => (O.perRun[id] = O.perRun[id] || {});
  O.windowId = 'w1';                          // this window, as the app knows it
  O.draftOwner = '';                          // the conversation slot on screen ("w1.s2"), for the draft of a new conversation
  // A window holds several conversations at once; the app tags what it sends with the one it belongs to, and the page shows one of
  // them (`currentSid`). Anything tagged with another one (sent just before a switch) is dropped.
  O.currentSid = null;
  O.mine = (p) => !p || !p.sid || !O.currentSid || p.sid === O.currentSid;

  function setStatus(text, kind) { const s = $('status'); s.textContent = text; s.className = 'pill ' + kind; }

  // The run's progress cannot be written to its state file: it goes on, but could not be continued after a crash. Said until it heals.
  function setSaveWarn(msg) {
    const b = $('save-warn');
    b.hidden = !msg;
    b.title = msg ? `运行进度写不进 state.json（${msg}）。运行还在继续，但如果 app 现在关闭或崩溃，这次运行可能无法从中断处继续。` : '';
  }

  // The window's title names its project, so several windows can be told apart in the taskbar.
  function updateTitle() {
    const ws = (O.currentThread && O.currentThread.workspace) || $('f-workspace').value.trim();
    const name = ws ? ws.replace(/[\\/]+$/, '').split(/[\\/]/).pop() : '';
    const waiting = ROLES.some((r) => O.termState[r] && O.termState[r].attention);
    document.title = `${waiting ? '⏸ ' : ''}AI Orchestra${name ? ' — ' + name : ''}${O.running ? ' · 运行中' : ''}`;
  }

  // What the conversation has cost at API prices (monitoring only): its earlier requests plus the run going on, so the figure keeps
  // adding up (an answer to the lead or a follow-up never starts it again at $0). The total in the top bar, each role's part at the
  // top right of its terminal; the tooltips also give this run's share. A '+' says some of it ran on a model without a known price.
  function showCost() {
    const prior = O.state.prior || { lead: 0, worker: 0 };
    const priorUnknown = prior.lead === null || prior.worker === null, priorAll = prior.lead + prior.worker;
    $('stat-cost').textContent = O.state.cost == null || priorUnknown ? '未计量' : fmtUsd(O.state.cost + priorAll) + (O.state.unpriced ? '+' : '');
    $('stat-cost-wrap').title = (O.state.cost == null ? '本次成本未计量' : priorUnknown ? `之前的请求包含未计量成本；本次 ${fmtUsd(O.state.cost)}` : `这个对话累计 ${fmtUsd(O.state.cost + priorAll)}` + (priorAll > 0 ? `（之前的请求 ${fmtUsd(priorAll)}，这一次 ${fmtUsd(O.state.cost)}）` : '')) +
      '。两个角色的 token 按 API 公开价格折算，实时累加，只做监测；用订阅时并不按这个扣费';
    for (const role of ROLES) {
      const b = $(`cost-${role}`);
      const ts = O.termState[role] || {};
      const unpriced = Boolean(ts.usage && ts.usage.unpriced);
      const run = O.state.costs && O.state.costs[role];
      b.textContent = run == null || prior[role] === null ? '未计量' : fmtUsd(run + (prior[role] || 0)) + (unpriced ? '+' : '');
      b.classList.toggle('unknown', unpriced);
      const opened = ts.usage && ts.usage.measured !== false && typeof ts.usage.cost === 'number' ? `；这个终端打开以来共 ${fmtUsd(ts.usage.cost)}` : '';
      b.title = `${ROLE_LABEL[role] || role}在这个对话里累计的成本${prior[role] ? `（这一次 ${fmtUsd(run)}）` : ''}${opened}。按 API 公开价格折算，实时更新，只做监测${unpriced ? '；它用的模型不在价目表里，这部分没有算进去' : ''}`;
    }
    if (!$('cost-pop').hidden) O.renderCostSplit();
  }
  // `usage`: the earlier requests' split (prior_usage); left as it was when not given
  function setPrior(p, usage) {
    O.state.prior = Object.fromEntries(ROLES.map(role => [role, p?.[role] === null ? null : Number(p?.[role]) || 0]));
    if (usage !== undefined) O.state.priorUsage = usage || null;
    showCost();
  }
  function setCost(total, costs, unpriced, details) {
    if (typeof total === 'number' || total === null) O.state.cost = total;
    if (costs && typeof costs === 'object') O.state.costs = { lead: typeof costs.lead === 'number' ? costs.lead : null, worker: typeof costs.worker === 'number' ? costs.worker : null };
    if (unpriced) O.state.unpriced = true;
    if (details && typeof details === 'object') O.state.details = details;
    showCost();
  }

  O.initCostSplit();                       // cost-split.js

  // ---- terminals ---------------------------------------------------------------------------------
  function sendTerminalInput(role, data, origin = 'person') {
    Promise.resolve(window.orch.termInput(role, data, origin)).then(r => {
      if ((r === false || r?.value === false || r?.ok === false) && Date.now() - inputNoticeAt > 2000) {
        inputNoticeAt = Date.now(); toast('这次输入未发送；请先处理审批，或等待接管就绪后重新输入。');
      }
    }).catch(e => toast(readableError(e), 'bad'));
  }

  function showManualControl(control) {
    O.manualControl = manualPanel.show(control, O.running);
  }

  O.terminalController = window.createTerminalController({ termState: O.termState, sendTerminalInput });
  const __termsSource = O.terminalController;
  O.terms = __termsSource.terms;
  const redrawing = __termsSource.redrawing;
  const personKey = __termsSource.personKey;
  const markPersonKey = __termsSource.markPersonKey;
  O.redraw = __termsSource.redraw;
  O.terminalViews = __termsSource.terminalViews;
  O.makeTerm = __termsSource.makeTerm;
  O.fitAll = __termsSource.fitAll;
  const termText = __termsSource.termText;
  O.workerTabs = undefined;
  window.__termInfo = role => window.terminalViewInfo(O.terms[role]);
  window.__termText = termText;            // read-only view of what a terminal shows (used by the smoke test)

  O.initRolePickers();                       // role-pickers.js

  O.initRunState();                       // run-state.js

  // ---- settings sheet ----------------------------------------------------------------------------
  const SHEETS = { settings: ['btn-settings', 'sheet-settings'] };
  O.openSheet = null;
  let sheetBack = null;                          // where the focus goes back to when the sheet closes
  function toggleSheet(name, force) {
    const next = force === false ? null : (O.openSheet === name ? null : name);
    const was = O.openSheet;
    O.openSheet = next;
    $('sheet').hidden = !next;
    for (const [key, [btn, body]] of Object.entries(SHEETS)) {
      $(btn).setAttribute('aria-expanded', String(key === next));
      $(body).hidden = key !== next;
    }
    if (next === 'settings' && !was) { loadCosts(); O.loadLessons(); O.loadCapabilities(); loadLaneData(); diagnosticsPanel.load(); }
    if (next && !was) {
      sheetBack = document.activeElement;
      setTimeout(() => { const f = $(SHEETS[next][1]).querySelector('input, select, button:not(#sheet-close)'); if (f) f.focus(); }, 0);
    } else if (!next && was) {
      const back = sheetBack;
      sheetBack = null;
      if (back && back.focus && document.contains(back)) back.focus(); else O.goalBox.focus();
    }
    O.fitAll();
  }

  O.initThreadList();                       // thread-list.js

  // ---- wiring ------------------------------------------------------------------------------------
  for (const r of ROLES) O.wireRole(r);
  $('f-strategy').addEventListener('change', () => { O.saveForm(); O.markDirty(); O.renderLaunchInfo(); });
  $('worker-network').addEventListener('change', () => { O.readRole('worker'); O.boundaryLine('worker'); O.saveForm(); O.markDirty(); });
  $('worker-permission').addEventListener('change', () => { O.readRole('worker'); O.boundaryLine('worker'); O.saveForm(); O.markDirty(); });
  for (const id of ['f-workspace', 'f-verify', 'f-verify-timeout', 'f-hide', 'f-rounds', 'f-lead-timeout', 'f-worker-timeout', 'f-confirm', 'f-multi-worker', 'f-max-workers', 'f-autonomy', 'f-auto-checks', 'f-max-tokens', 'f-max-stagnation']) $(id).addEventListener('change', () => { O.saveForm(); O.markDirty(); O.renderLaunchInfo(); });
  $('f-max-workers').addEventListener('change', () => { $('f-max-workers').value = O.maxWorkers(); });   // the box shows the limit the App will use
  $('f-workspace').addEventListener('input', () => { O.renderLaunchInfo(); updateTitle(); O.scheduleWorkspaceStatus(); });
  $('f-workspace').addEventListener('change', O.scheduleWorkspaceStatus);
  for (const id of ['f-verify', 'f-max-tokens', 'f-rounds']) $(id).addEventListener('input', O.renderLaunchInfo);
  $('launch-info').addEventListener('click', () => toggleSheet('settings'));
  $('launch-info').addEventListener('keydown', (e) => { if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); toggleSheet('settings'); } });
  window.addEventListener('focus', O.scheduleWorkspaceStatus);        // files may have changed while you were in another program

  $('diff-files').addEventListener('change', () => O.jumpToFile($('diff-files').value));
  $('diff-search').addEventListener('input', () => O.searchDiff(0));
  $('diff-search').addEventListener('keydown', (e) => { if (e.key === 'Enter') { e.preventDefault(); O.searchDiff(e.shiftKey ? -1 : 1); } });
  $('diff-export').addEventListener('click', async () => {
    const id = O.shownRun();
    if (!id) return;
    const r = await window.orch.exportDiff(id);
    if (!r.ok) toast('没有导出：' + r.error, 'bad');
    else if (r.value) toast('已导出：' + r.value);
  });
  $('diff-reveal').addEventListener('click', async () => {
    const id = O.shownRun();
    const file = $('diff-files').value;
    if (!id || !file) return;
    const r = await window.orch.revealFile(id, file);
    if (!r.ok) toast('打不开：' + r.error, 'bad');
  });
  $('run-select').addEventListener('change', () => O.setViewRun($('run-select').value, { scroll: true }));
  $('h-window').addEventListener('click', () => window.orch.newWindow());
  $('btn-quit-app').addEventListener('click', async () => {
    if (await ask({ title: '退出并停止任务？', body: 'AI Orchestra 将停止所有任务，等待终端进程退出并释放资源后关闭。', ok: '退出并停止任务', danger: true })) await window.orch.quit();
  });

  $('diff-last').addEventListener('click', () => O.setDiffScope('last'));
  $('diff-all').addEventListener('click', () => O.setDiffScope('all'));
  $('btn-start').addEventListener('click', O.start);
  $('btn-queue').addEventListener('click', O.enqueueCurrent);
  $('job-queue-refresh').addEventListener('click', O.refreshJobs);
  O.refreshJobs().catch((e) => toast(`读取队列失败：${e.message || e}`, 'bad'));
  O.goalBox.addEventListener('input', () => { O.autoGrow(); clearTimeout(O.draftTimer); O.draftTimer = setTimeout(() => O.saveDraft(), 400); });
  window.addEventListener('beforeunload', () => O.saveDraft());
  O.goalBox.addEventListener('keydown', (e) => {
    // Enter sends; Shift+Enter is a newline. Never send while an IME (Chinese input) is composing.
    if (O.mentionKey(e)) return;
    if (e.key === 'Enter' && !e.shiftKey && !e.isComposing && e.keyCode !== 229) { e.preventDefault(); O.start(); }
  });
  document.addEventListener('keydown', (e) => { if (e.key === 'Escape' && document.activeElement === document.body) { toggleSheet(null, false); } });
  $('btn-settings').addEventListener('click', () => toggleSheet('settings'));
  $('btn-history').addEventListener('click', () => { const open = $('history').hidden; O.setSidebar(open); O.layout.sidebar = open; O.saveLayout(); });
  $('btn-clear').addEventListener('click', () => { if (!O.running) { O.clearLog(); setStatus('空闲', 'idle'); } });
  $('btn-swap').addEventListener('click', async () => {
    if (O.terminalsOpen() && !(await ask({ title: '互换角色？', body: '互换后需要重启两个终端才能生效。现在互换设置吗？', ok: '互换' }))) return;
    O.swapRoles();
  });
  $('btn-terminals').addEventListener('click', async () => {
    if (O.terminalsOpen() && !(await ask({ title: '重启两个终端？', body: '重启会关闭两个终端并重新打开，终端里已有的对话上下文会丢失。', ok: '重启' }))) return;
    if (O.terminalsOpen()) await window.orch.closeTerminals();
    await O.openTerminals();
  });
  $('btn-close-terminals').addEventListener('click', async () => { await window.orch.closeTerminals(); O.appliedSig = ''; O.refreshTerminalButtons(); });
  for (const [name, [tab]] of Object.entries(O.PANELS)) $(tab).addEventListener('click', () => O.showPanel(O.openPanel === name ? null : name));
  $('btn-stop').addEventListener('click', async () => {
    $('btn-stop').disabled = true;
    setStatus('正在停止…', 'warn');
    await window.orch.stop();
  });
  $('btn-kill').addEventListener('click', async () => {
    if (await ask({ title: '强制终止？', body: '立即终止所有进程：两个终端都会被关闭，当前这一步的进度会丢失（已提交的轮次不受影响）。', ok: '强制终止', danger: true })) await window.orch.kill();
  });
  // An answer that reaches no waiting run (it ended, or was answered in a reload) says so instead of pretending.
  $('btn-approve').addEventListener('click', async () => { O.hideApproval(); setStatus('运行中', 'running'); if (!(await window.orch.respond(true))) toast('这个任务已经不在等待确认了'); });
  $('btn-reject').addEventListener('click', async () => { O.hideApproval(); if (!(await window.orch.respond(false))) toast('这个任务已经不在等待确认了'); });
  // not approved, with your reasons: the lead gets them and decides again (the worker does nothing this round)
  $('btn-feedback').addEventListener('click', () => {
    $('approval-feedback-wrap').hidden = false;
    $('btn-feedback').hidden = true;
    $('btn-feedback-send').hidden = false;
    $('approval-feedback').focus();
  });
  async function sendFeedback() {
    const text = $('approval-feedback').value.trim();
    if (!text) { $('approval-feedback').focus(); return; }
    O.hideApproval();
    setStatus('运行中', 'running');
    if (!(await window.orch.respond(false, text))) toast('这个任务已经不在等待确认了');
  }
  $('btn-feedback-send').addEventListener('click', sendFeedback);
  $('approval-feedback').addEventListener('keydown', (e) => { if (e.key === 'Enter' && e.ctrlKey) { e.preventDefault(); sendFeedback(); } });
  $('reply-chip-cancel').addEventListener('click', () => O.setReply(null));
  // the lead's question: let him decide by his own recommendation, or end the run instead of answering
  $('btn-q-decide').addEventListener('click', () => O.sendAnswer('你来决定：按你自己推荐的方案做。以后遇到这类可以自己判断的事，也直接决定，不用问我。'));
  $('btn-q-stop').addEventListener('click', async () => {
    if (!(await ask({ title: '结束这次运行？', body: '不回答领导的问题，直接结束运行。已经提交的改动会保留，之后可以在这个对话里接着发送。', ok: '结束运行', danger: true }))) return;
    O.hideQuestion();
    $('btn-stop').disabled = true;
    setStatus('正在停止…', 'warn');
    await window.orch.stop();
  });
  $('cost-refresh').addEventListener('click', loadCosts);
  $('lanes-clean').addEventListener('click', cleanLaneData);
  $('lessons-refresh').addEventListener('click', O.loadLessons);
  $('capability-analyse').addEventListener('click', runCapabilityAnalysis);
  $('capability-reanalyse').addEventListener('click', runFreshCapabilityAnalysis);
  $('capability-run').addEventListener('change', loadCapabilityResult);
  $('capability-auto').addEventListener('click', async () => {
    const currentlyEnabled = $('capability-auto').textContent === '暂停分析能力';
    const r = await window.orch.capabilitySetAuto(!currentlyEnabled);
    if (!r || !r.ok) toast(`能力设置失败：${(r && r.error) || '未知错误'}`, 'bad');
    await O.loadCapabilities();
  });
  $('cost-by-folder').addEventListener('click', () => setCostView('folder'));
  $('cost-by-thread').addEventListener('click', () => setCostView('thread'));
  $('h-new').addEventListener('click', O.newCollab);
  $('thread-chip-new').addEventListener('click', async () => { if (O.running) return; await O.startFresh(); toast('下一条会作为新的对话发送（终端也是新的）'); });
  let searchTimer = null;
  $('h-search').addEventListener('input', () => {
    clearTimeout(searchTimer);
    searchTimer = setTimeout(() => { O.threadQuery = $('h-search').value.trim(); O.threadLimit = O.PAGE; O.refreshHistory(); }, 200);
  });
  $('resume-go').addEventListener('click', () => { if (O.interrupted) O.resumeRun(O.interrupted.id); });
  $('resume-view').addEventListener('click', async () => { if (O.interrupted && !O.running && await O.replayRun(O.interrupted.id)) { O.showPanel('log'); setStatus('已中断的记录', 'warn'); } });
  $('resume-drop').addEventListener('click', () => { if (O.interrupted) O.discardRun(O.interrupted.id); });
  $('env-recheck').addEventListener('click', O.runEnvCheck);
  $('env-details').addEventListener('click', () => { toggleSheet('settings'); $('env-list').scrollIntoView({ block: 'nearest' }); });
  $('env-dismiss').addEventListener('click', dismissEnv);
  $('verify-open').addEventListener('click', () => { const b = $('verify-open'); if (b.dataset.run && b.dataset.file) O.openRunFile(b.dataset.run, b.dataset.file); });

  O.initPopups();                       // popups.js

  O.initLayout();                       // layout.js

})();
