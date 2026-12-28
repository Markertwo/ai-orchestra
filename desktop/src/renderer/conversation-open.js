(() => {
  'use strict';
  // Opening a conversation (the real terminals come back), what a send would do, and an interrupted run.
  // Split from app.js: what it shares with the rest of the page is on O (window.OrchApp), see docs/ENGINEERING.md.
  const O = window.OrchApp || (window.OrchApp = {});
  const { $, el } = window.OrchDom;
  const { ask, toast } = window.OrchDialogs;
  const { ROLES, ROLE_LABEL, ENGINE_LABEL, fmtTokens } = window.OrchWording;
  const { MODES } = window.OrchModes;
  Object.assign(O, { openThread, startFresh, newCollab, setSidebar, scheduleWorkspaceStatus, renderLaunchInfo, refreshInterrupted, resumeRun, discardRun });
  let wsStatus, wsStatusFor, wsSeq, wsTimer, interruptedList;
  async function openThread(threadId) {
    const t = O.threads.find((x) => x.id === threadId);
    if (!t) return;
    // one of this window's other conversations: show it (it keeps going, nothing is reopened)
    if (t.session && (t.openIn === 'background' || t.runningIn === 'background')) { await O.switchSession(t.session); return; }
    if (O.running && (t.openIn === 'here' || t.runningIn === 'here')) return;          // already on screen
    // a conversation that another window has open (or runs) lives there: go to it instead of opening its agents twice
    if (t.owner && (t.openIn === 'elsewhere' || t.runningIn === 'elsewhere')) {
      if (await window.orch.focusWindow(t.owner)) return;
    }
    // the run on screen goes on in the background; the conversation opens next to it
    if (O.running) await O.newSessionView();
    const seq = ++O.openSeq;
    const isCurrent = () => seq === O.openSeq && !O.running;
    $('form-error').hidden = true;
    O.workerTabs?.reset();
    O.clearSideAnswers();
    const settings = await O.fetchThreadSettings(t.latestRunId);
    if (!isCurrent()) return;
    O.applySettings(settings);
    O.saveDraft();
    O.currentThread = { id: t.id, workspace: t.workspace, title: t.title, runIds: t.runIds };
    O.loadDraft();
    O.renderThreadChip();
    O.renderHistory();
    if (O.openPanel === 'observations') O.showPanel('report');           // that tab is about every run, not the one being opened
    // what the app measured in it (log, report), in the drawer; the terminals above are the conversation itself
    try { await O.replayThread(t, isCurrent); } catch (e) { toast('这条记录的日志没能完整显示：' + e.message, 'bad'); }
    if (!isCurrent()) return;
    if (!settings) {
      toast('这个对话是旧版本留下的，没有保存当时的设置，打不开它原来的终端；请确认工作目录和角色后接着发送', 'bad');
      O.goalBox.focus();
      return;
    }
    O.setStatus('正在打开对话…', 'running');
    const r = await window.orch.startTerminals({ ...O.terminalsConfig(), ...O.teamConfig(), threadId: t.id });
    if (seq !== O.openSeq) return;                 // a later click took over (its own start waits for this one, then replaces it)
    O.setStatus('空闲', 'idle');
    if (!r.ok) { O.refusal(r, '没能打开这个对话的终端：'); return; }
    O.appliedSig = JSON.stringify(O.terminalsConfig());
    O.refreshTerminalButtons();
    const got = (r.value && r.value.resumed) || {};
    const lost = ROLES.filter((role) => !got[role]).map((role) => (role === 'lead' ? '领导' : '执行者'));
    if (!lost.length) toast('已接上这个对话：两个终端里是它们各自原来的对话');
    else toast(`${lost.join('和')}原来的会话找不到了（可能已被清理），那边开了新会话${got.lead ? '' : '；发送时会把此前做过的事告诉领导'}`, 'bad');
    O.goalBox.focus();
  }

  // A conversation that does not carry on from an earlier one starts with terminals that remember nothing.
  async function startFresh() {
    O.strategyPanel.clear();
    O.workerTabs?.reset();
    O.clearSideAnswers();
    O.openSeq++;                                   // a conversation still being opened is not carried on
    O.saveDraft();
    O.setReply(null);
    O.currentThread = null;
    O.loadDraft();
    if (O.terminalsOpen()) { await window.orch.closeTerminals(); O.appliedSig = ''; }
    O.renderThreadChip();
    O.renderHistory();
    O.refreshTerminalButtons();
  }

  async function newCollab() {
    // a run on screen is never stopped for this: it goes on in the background and the new conversation starts next to it
    if (O.running) { await O.newSessionView(); toast('新对话已开始。正在运行的那个在后台继续，左侧列表里点它就能回去'); return; }
    O.clearLog();
    O.viewingId = null;
    await startFresh();
    O.setStatus('空闲', 'idle');
    O.goalBox.focus();
  }

  function setSidebar(open) {
    $('history').hidden = !open;
    $('btn-history').setAttribute('aria-expanded', String(open));
    O.fitAll();
  }
  function scheduleWorkspaceStatus() { clearTimeout(wsTimer); wsTimer = setTimeout(refreshWorkspaceStatus, 250); }
  async function refreshWorkspaceStatus() {
    const ws = $('f-workspace').value.trim();
    const seq = ++wsSeq;
    let st = null;
    if (ws && window.orch.workspaceStatus) { try { st = await window.orch.workspaceStatus(ws); } catch { st = null; } }
    if (seq !== wsSeq) return;
    // the app answers with the folder as the filesystem spells it: a remembered "c:\users\..." becomes "C:\Users\..."
    if (st && st.exists && st.workspace && st.workspace !== ws && st.workspace.toLowerCase() === ws.toLowerCase()) {
      $('f-workspace').value = st.workspace;
      O.saveForm();
    }
    wsStatus = st;
    wsStatusFor = $('f-workspace').value.trim();
    renderLaunchInfo();
    O.updateTitle();
  }

  function renderLaunchInfo() {
    O.renderScope();                     // the chips follow the workspace even while a run goes on
    O.renderWorkspaceChip();
    const box = $('launch-info');
    if (O.running) { box.hidden = true; return; }
    const items = [];
    const it = (text, cls = '', title = '') => { const n = el('span', 'li' + (cls ? ' ' + cls : ''), text); if (title) n.title = title; items.push(n); };
    const ws = $('f-workspace').value.trim();
    if (!ws) it('📁 还没有选工作目录', 'warn');
    else {
      const st = wsStatusFor === ws ? wsStatus : null;
      const name = ws.replace(/[\\/]+$/, '').split(/[\\/]/).pop() || ws;
      if (st && !st.exists) it(`📁 ${name}：文件夹不存在`, 'bad', st.error || ws);
      else {
        it(`📁 ${name}`, '', ws);
        if (st && st.runningElsewhere) it('另一个对话正在这个文件夹里运行（左侧标着“运行中”）：等它结束，或换一个文件夹', 'bad');
        if (st && !st.repo) it('普通文件夹：使用文件快照', 'info',
          'App 保存原有基线和文件历史；撤销前会核对当前内容与原有改动。');
        else if (st && st.dirty > 0) it(`${st.dirty} 个未提交改动：会先单独提交为检查点`, 'warn', '运行开始前，app 把这些改动单独提交成一个检查点，本次运行的改动不会和它们混在一起；撤销本次运行也会回到这个检查点');
        else if (st && st.dirty === 0) it('工作区干净', 'ok');
        else if (st && st.error) it('读不到 git 状态', 'warn', st.error);
      }
    }
    const verify = $('f-verify').value.trim();
    const checkCount = O.verifyEditor.read().length + (verify ? 1 : 0);
    if (checkCount > 1 || (!verify && checkCount)) it(`验收：${checkCount} 项全部通过${$('f-hide').checked ? '（命令已隐藏）' : ''}`);
    else if (!verify) {
      const st = wsStatusFor === ws ? wsStatus : null;
      const found = (st && st.checks) || [];
      if (found.length && $('f-auto-checks').checked) it(`验收：领导从项目自带的 ${found.length} 项检查里挑`, '', `${found.map((c) => c.command).join('\n')}\n领导按目标挑选，挑中的由 app 每轮自己运行（领导不能自己写命令）。想固定用哪一项，点右边的按钮`);
      else it('验收：未设置，只由领导审查', 'warn', '没有验收命令时，结果不会被自动检验，交付报告会写明“未经自动验收”');
      // the project's own test commands, one click away: then the app runs them after every task, not the worker inside its turn
      for (const c of found.slice(0, 3)) {
        const b = el('button', 'li suggest', `用「${c.name}」验收`);
        b.type = 'button';
        b.title = `${c.command}\n来自 ${c.why}。设为验收命令后，app 每一轮之后自己运行它；可在设置里修改`;
        b.addEventListener('click', (e) => { e.stopPropagation(); $('f-verify').value = c.command; O.saveForm(); renderLaunchInfo(); toast(`已设为验收命令：${c.command}`); });
        b.addEventListener('keydown', (e) => e.stopPropagation());
        items.push(b);
      }
    }
    else it($('f-hide').checked ? '验收：已设置（对智能体隐藏）' : `验收：${verify}`, '', verify);
    const k = Number($('f-max-tokens').value) || 0;
    it(k > 0 ? `预算 ${fmtTokens(k * 1000)} token` : '预算：不限 token', '', k > 0 ? '到 80% 提醒，到 100% 当场停止' : '在设置里可以给 token 设上限');
    // Fast mode needs a check (fast-mode.js); without one the run silently took the full Lead path. Measured 2026-11-06: all four
    // "fast" runs of the person's own week had no check and paid the full Opus-Lead cost ($0.56-$0.74 each for one-line goals).
    const autoFound = !verify && $('f-auto-checks').checked && ((wsStatusFor === ws && wsStatus && wsStatus.checks) || []).length > 0;
    if (O.mode === 'fast' && !checkCount && !autoFound) it('快速模式用不上：没有验收命令', 'warn', '快速模式要靠 App 跑验收来代替领导复核。现在没有任何验收命令，这次会改走完整流程（领导规划和复核），花费和标准模式相当。设一个验收命令，才会真正走快速模式。');
    else if (O.mode !== 'standard') it(`${MODES[O.mode].label}模式`, O.mode === 'explore' ? 'ok' : '', MODES[O.mode].summary);
    // cost brief §5.1: a short, clear goal with something to check it by is what fast mode is for
    const checkable = Boolean(verify) || $('f-auto-checks').checked;
    if (O.mode === 'standard' && checkable && O.goalBox.value.trim() && O.goalBox.value.trim().length <= 300) it('可以用快速模式', '', '目标简短明确、有验收测试：快速模式让执行者直接做，App 验收通过就完成，省掉大部分领导开销（实测和单独用 CLI 花费相当）');
    // cost brief §5.3, measured 2026-10-29 on five tasks: a Sonnet Lead met every requirement as an Opus Lead did, for 27% less in all
    if (O.mode !== 'fast' && O.cfg.lead.engine === 'claude' && /opus/i.test(O.cfg.lead.model || '')) it('领导用 Sonnet 通常就够', '', '领导的花费主要在规划和复核；实测 5 个任务，Sonnet 领导和 Opus 领导结果相同，整次运行花费低约 27%。需要深度判断的任务可以继续用 Opus。');
    const scope = O.currentScope();
    if (scope.length) it(`只改：${scope.map((d) => d + '/').join('、')}`, '', '这次只允许改动这些文件夹（读取不受限）；范围外的改动 app 会撤回并告诉领导');
    it(`最多 ${Number($('f-rounds').value) || 5} 轮`);
    if ($('f-confirm').checked) it('派活前问你');
    if (!$('f-autonomy').checked) it('领导有问题就问你', '', '设置里“领导自己拿主意”已关闭：领导的每个问题都会直接到你这里');
    box.replaceChildren(...items);
    box.hidden = false;
  }
  async function refreshInterrupted() {
    let list = [];
    try { list = (await window.orch.interruptedRuns()) || []; } catch { /* none */ }
    interruptedList = list;
    O.interrupted = list[0] || null;
    const bar = $('resume-bar');
    if (!O.interrupted || O.running) { bar.hidden = true; O.refreshHistory(); return; }
    const r = O.interrupted;
    const where = r.phase === 'worker' ? '执行者在干活时' : r.phase === 'preflight' || !r.round ? '启动时' : '领导在决定下一步时';
    const at = r.round ? `第 ${r.round}/${r.maxRounds || '?'} 轮，` : '';
    const more = list.length > 1 ? `；另外还有 ${list.length - 1} 次` : '';
    if (r.hold) {
      const h = r.hold;
      const why = `${ROLE_LABEL[h.role] || h.role}（${ENGINE_LABEL[h.engine] || h.engine || '?'}）的账户${h.kind === 'account' ? '登录失效' : '额度用完'}`;
      const reset = h.resetsAt ? (Date.parse(h.resetsAt) > Date.now() ? `，额度约 ${new Date(h.resetsAt).toLocaleString()} 恢复` : '，额度应已恢复') : '';
      $('resume-text').replaceChildren('有一次运行已暂停：', el('b', '', r.goal || '（无目标）'), `（${at}${why}${reset}${more}）`);
    } else $('resume-text').replaceChildren('有一次运行被中断了：', el('b', '', r.goal || '（无目标）'), `（${at}${where}中断${more}）`);
    $('resume-go').disabled = !r.resumable;
    bar.hidden = false;
    if (r.resumable) {
      const check = await window.orch.resumeCheck(r.id);
      const reason = !check.ok ? check.error : !check.value.ok ? check.value.reason : '';
      if (O.interrupted !== r) return;
      if (reason) { $('resume-text').append(el('span', 'reason', '现在不能继续：' + reason)); $('resume-go').disabled = true; }
    } else $('resume-text').append(el('span', 'reason', '它在开始阶段就中断了，没有可以继续的进度'));
    O.refreshHistory();
  }

  async function resumeRun(id) {
    const extra = el('div', 'resume-extra', '');
    const roundsLabel = el('label', 'check', '');
    const rounds = el('input');
    rounds.type = 'number'; rounds.min = '0'; rounds.max = '30'; rounds.value = '0'; rounds.style.width = '6em';
    roundsLabel.append('额外再给它几轮：', rounds);
    extra.append(roundsLabel);
    // a run held because a role's account stopped (run-hold.js): that role may continue on another engine or model
    const held = (interruptedList.find((x) => x.id === id) || O.interrupted || {}).hold || null;
    let pick = null;
    if (held) {
      const prev = ((interruptedList.find((x) => x.id === id) || {}).roles || {})[held.role] || { engine: held.engine, model: held.model };
      const engineSel = el('select'), modelSel = el('select');
      for (const [k, label] of Object.entries(ENGINE_LABEL)) engineSel.append(new Option(label, k));
      engineSel.value = prev.engine || held.engine || 'claude';
      const fill = () => {
        const models = O.catalog[engineSel.value] || [];
        modelSel.replaceChildren(new Option('默认模型', ''), ...models.map((m) => new Option(m.name + (m.main ? '' : '（较早）'), m.slug)));
        if (engineSel.value === prev.engine && prev.model && ![...modelSel.options].some((o) => o.value === prev.model)) modelSel.append(new Option(prev.model, prev.model));
        modelSel.value = engineSel.value === prev.engine ? (prev.model || '') : '';
      };
      engineSel.addEventListener('change', fill);
      fill();
      const box = el('div', 'resume-role', '');
      const row = el('div', 'resume-role-pick', '');
      row.append(engineSel, modelSel);
      box.append(el('div', '', `${ROLE_LABEL[held.role] || held.role}用哪个引擎和模型继续（默认沿用原来的；额度还没恢复时可以换一个）：`), row);
      extra.append(box);
      pick = { role: held.role, prev, engineSel, modelSel };
    }
    const why = held ? `这次运行因为${ROLE_LABEL[held.role] || held.role}的账户${held.kind === 'account' ? '登录失效' : '额度用完'}暂停了，暂停前做到一半的改动已经单独提交。` : '中断时做到一半的改动会单独提交。';
    const yes = await ask({
      title: '继续这次运行？', ok: '继续运行', extra,
      body: `会按它当时的角色设置重新打开两个终端。新的领导会拿到之前发生的一切（由 app 测得的提交、验收结果）。${why}`,
    });
    if (!yes) return;
    const roles = pick && (pick.engineSel.value !== pick.prev.engine || (pick.modelSel.value || '') !== (pick.prev.model || ''))
      ? { [pick.role]: { engine: pick.engineSel.value, model: pick.modelSel.value || '' } } : null;
    if (O.running) await O.newSessionView();         // the run on screen goes on in the background
    $('form-error').hidden = true;
    O.openSeq++;                                   // a conversation still being opened is not carried on
    // The run continues in ITS folder with ITS team, whatever this window showed before: the form and the conversation follow it,
    // so the next message after it is sent with the same settings and joins the same conversation.
    const rec = interruptedList.find((x) => x.id === id) || (O.interrupted && O.interrupted.id === id ? O.interrupted : null);
    const settings = await O.fetchThreadSettings(id);
    if (O.running) return;
    if (!O.applySettings(settings) && rec) {
      if (rec.workspace) $('f-workspace').value = rec.workspace;
      for (const role of ROLES) if (rec.roles && rec.roles[role] && ENGINE_LABEL[rec.roles[role].engine]) { Object.assign(O.cfg[role], rec.roles[role]); O.customMode[role] = false; O.renderRole(role); }
      O.saveForm(); O.markDirty();
    }
    const threadId = (settings && settings.threadId) || id;
    const known = O.threads.find((t) => t.id === threadId);
    O.saveDraft();
    O.currentThread = { id: threadId, workspace: (settings && settings.workspace) || (rec && rec.workspace) || '', title: (known && known.title) || (rec && rec.goal) || '' };
    O.loadDraft();
    O.renderThreadChip();
    await O.replayRun(id);                       // what happened before the interruption; live events continue below it
    O.showPanel('log');
    O.setRunning(true);
    O.setStatus('启动中…', 'running');
    $('resume-bar').hidden = true;
    // the form shows the role the run continues with, so the next message after it is sent with the same team
    if (roles) for (const [role, cfg] of Object.entries(roles)) { Object.assign(O.cfg[role], { engine: cfg.engine, model: cfg.model, effort: '', speed: '' }); O.customMode[role] = false; O.renderRole(role); O.saveForm(); O.markDirty(); }
    const r = await window.orch.resumeRun(id, { extraRounds: Number(rounds.value) || 0, ...(roles ? { roles } : {}) });
    if (!r.ok) {
      O.setRunning(false);
      O.setStatus('没有继续', 'bad');
      O.refusal(r, '没有继续：');
      refreshInterrupted();
      return;
    }
    O.appliedSig = JSON.stringify(O.terminalsConfig());
  }

  async function discardRun(id) {
    const yes = await ask({ title: '放弃这次运行？', ok: '放弃', danger: true, body: '它会被标记为“已停止”，不能再继续。它已经提交的改动留在工作目录里（可以在历史里查看，也可以撤销）。' });
    if (!yes) return;
    const r = await window.orch.discardRun(id);
    if (!r.ok) return O.refusal(r);
    toast('已放弃这次中断的运行');
    refreshInterrupted();
  }
  // What this part did at load, in the same place in the page's start-up: app.js calls it there.
  O.initConversationOpen = () => {

  // ---- opening a conversation: the real terminals come back ------------------------------------------------------------
  // Click on a conversation. Its two terminals open again, each with the agent's OWN earlier conversation in it (Claude Code
  // `--resume`, Codex `resume`): what is on screen is the real program with its real history, nothing is replayed. The workspace and
  // the team are put back, and the next message carries on there. While a run is going the terminals belong to it.
  // Clicking quickly through the list: only the LAST click is carried out to the end. Every step that waits checks that it is still
  // the latest one, so a slow answer for an earlier click can never put that conversation's folder or team back on screen.
  O.openSeq = 0;

  // ---- what a send would do: folder, checkpoint, verify command, budget ----------------------------------
  // Everything that decides how a run starts is otherwise spread over the settings and the log; it is listed above the input.
  wsStatus = null;
  wsStatusFor = '';
  wsSeq = 0;
  wsTimer = null;

  // ---- an interrupted run: continue it, or let it go -------------------------------------------------
  O.interrupted = null;
  interruptedList = [];
  };
})();
