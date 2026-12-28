(() => {
  'use strict';
  // Run state (running, clock, status), and a terminal's waiting question shown as buttons.
  // Split from app.js: what it shares with the rest of the page is on O (window.OrchApp), see docs/ENGINEERING.md.
  const O = window.OrchApp || (window.OrchApp = {});
  const { $, el } = window.OrchDom;
  const { toast } = window.OrchDialogs;
  const { ROLES, ROLE_LABEL, secondsText } = window.OrchWording;
  const { reduceProgress } = window.OrchProgress;
  Object.assign(O, { startClock, stopClock, setRunning, refreshTerminalButtons, onTermState });
  let startingTimers, terminalAnswerDrafts;

  // ---- run state ---------------------------------------------------------------------------------
  function startClock(from) {
    O.runStart = Number(from) || Date.now();
    clearInterval(O.clock);
    $('stat-time').textContent = secondsText(Math.max(0, (Date.now() - O.runStart) / 1000));
    O.clock = setInterval(() => { $('stat-time').textContent = secondsText((Date.now() - O.runStart) / 1000); O.renderProgress(); }, 1000);
  }
  function stopClock() { clearInterval(O.clock); O.clock = null; }
  function setRunning(on) {
    O.running = on;
    O.workerControlPanel.refresh();
    O.showManualControl(on ? O.manualControl : null);
    if (!on) O.liveRunId = null;
    O.renderReqs();                                // the ledger can be changed only while the run goes on
    for (const id of O.FORM_FIELDS) $(id).disabled = on;
    $('f-scope').disabled = false;               // the folders the Worker may change can be changed while the run goes on (setScope)
    O.verifyEditor.setDisabled(on);
    // while a run goes on, what you send is a note for the lead ("插话"), handed over with his next message
    $('btn-start').textContent = on ? '插话' : '发送';
    $('btn-start').title = on ? '把这段话交给领导：他下一次收到消息时会先看到它（Enter）' : '发送（Enter）';
    $('btn-stop').disabled = !on;
    $('btn-kill').disabled = !on;
    if (on) O.goalBox.placeholder = O.RUNNING_PLACEHOLDER;
    else O.renderThreadChip();
    $('resume-go').disabled = !(O.interrupted && O.interrupted.resumable);
    if (on) $('resume-bar').hidden = true;
    O.renderHistory();
    O.renderLaunchInfo();
    O.updateTitle();
    O.refreshDiffButtons();
    if (!on) { refreshTerminalButtons(); O.scheduleWorkspaceStatus(); }
  }

  function refreshTerminalButtons() {
    $('btn-close-terminals').disabled = O.running || !ROLES.some((r) => O.termState[r].state !== 'closed');
    $('btn-terminals').disabled = O.running;
    O.markDirty();
    for (const b of document.querySelectorAll('.restart-terminal')) b.disabled = O.running;
  }
  function showNotReadyHint(role) {
    if (O.termState[role].state !== 'starting') return;
    const hint = $(`hint-${role}`);
    hint.replaceChildren('这个终端还没有就绪。如果它其实已经显示出输入框，点右边的按钮让 app 开始使用它（屏幕上有对话框时，app 依然不会往里输入）。');
    const b = el('button', 'ghost', '它已经就绪，继续');
    b.type = 'button';
    b.addEventListener('click', () => window.orch.forceReady(role));
    hint.append(b);
    hint.hidden = false;
  }

  function onTermState(s) {
    const role = s.role;
    if (!ROLES.includes(role) && !O.workerTabs?.ensure(role)) return;
    const prev = O.termState[role] || {};
    O.termState[role] = { ...prev, ...s };
    if (['exited', 'closed'].includes(s.state)) {
      O.termState[role].attention = false;
      O.termState[role].dialog = null;
    }
    s = O.termState[role];
    if (role !== 'lead') O.workerTabs?.update(role, s);
    // an extra Worker (W2…) has no state pill of its own (its tab shows the state), but its own placeholder and hint
    const seat = ROLES.includes(role);
    const st = s.state;
    if (seat) {
      const pill = $(`st-${role}`);
      pill.textContent = s.attention ? '需要你确认' : st === 'busy' && s.activity?.phase === 'compacting' ? '压缩上下文中…' : (O.TERM_STATE[st] || st);
      pill.title = s.transport === 'app-server' ? '通过 Codex 官方协议确认任务状态' : '通过终端与生命周期事件确认任务状态';
      pill.className = 'pane-state ' + (s.attention ? 'warn' : st === 'busy' ? 'busy' : st === 'ready' || st === 'idle' ? 'ready' : st === 'exited' ? 'warn' : 'idle');
    }
    if (!$(`hint-${role}`)) { renderAttn(); return; }
    $(`empty-${role}`).hidden = st !== 'closed';
    if (st === 'closed') O.terms[role]?.term.reset();
    const hint = $(`hint-${role}`);
    hint.replaceChildren();
    clearTimeout(startingTimers[role]);
    hint.hidden = true;
    if (s.attention) {
      hint.append(s.dialog?.kind === 'input' ? '这个终端提出了一个问题。请在下方选择或填写回答，回答后任务会继续。' : '这个终端在等你回答（信任此文件夹 / 权限确认等）。在下方黄色框里点一个选项，或直接在终端里按键。');
      hint.hidden = false;
    } else if (st === 'exited' && s.retired) {
      hint.append('这个 Worker 的结果已收齐，app 已按计划关闭它的终端；它的输出和候选结果都保留着。');
      hint.hidden = false;
    } else if (st === 'exited') {
      hint.append(s.stoppedFor === 'model_process' ? '终端被 app 停下：它的进程树里出现了另一个模型进程（详见“边界核验”）。' : '终端已退出。若刚才是信任提示，请重开后点击“信任此文件夹并继续”。');
      const restart = el('button', 'ghost small', '重新打开终端');
      restart.classList.add('restart-terminal');
      restart.type = 'button';
      restart.disabled = O.running;
      restart.addEventListener('click', () => $('btn-terminals').click());
      hint.append(restart);
      hint.hidden = false;
    } else if (st === 'starting') {
      // a terminal that never reports "ready" (a screen nobody looked at, a prompt whose wording changed in a new version)
      startingTimers[role] = setTimeout(() => showNotReadyHint(role), 25000);
    }
    if (seat) O.boundaryLine(role);
    refreshTerminalButtons();
    O.progress = reduceProgress(O.progress, { type: 'terminal_attention', role, on: Boolean(s.attention) });
    O.renderProgress();
    renderAttn();
    O.showCost();
    O.fitAll();
  }
  function renderAttn() {
    const box = $('attn');
    box.replaceChildren();
    for (const role of Object.keys(O.termState)) {
      const t = O.termState[role];
      if (!t || !t.attention || ['closed', 'exited'].includes(t.state)) continue;
      const d = t.dialog;
      const item = el('div', 'attn-item', '', el('div', 'attn-title', `⏸ ${ROLE_LABEL[role] || (O.workerSeatLabel({ workerId: role }, true) || role) + ' '}终端在等你回答`));
      if (d && d.question) item.append(el('pre', 'attn-q', d.question));
      const opts = el('div', 'attn-opts');
      if (d && d.options.length) for (const o of d.options) {
        const trust = d.kind === 'trust' && /^Yes,?\s+I trust this folder\.?$/i.test(o.label);
        const exit = d.kind === 'trust' && /^No,?\s+exit$/i.test(o.label);
        const b = answerButton(role, o.n, `${o.n}. ${trust ? '信任此文件夹并继续' : exit ? '退出终端' : o.label}`, o.n === d.selected);
        b.title = o.label;
        if (trust) b.classList.add('primary');
        if (exit) b.classList.add('danger');
        opts.append(b);
      }
      else if (d && d.canEnter) opts.append(answerButton(role, 'enter', '继续（Enter）'));
      if (d?.kind === 'input') {
        const input = el('input');
        const key = `${role}:${d.id || d.question}`;
        input.type = 'text'; input.placeholder = '填写自己的回答…'; input.value = terminalAnswerDrafts[key] || '';
        input.setAttribute('aria-label', '回答终端的问题');
        input.addEventListener('input', () => { terminalAnswerDrafts[key] = input.value; });
        const send = answerButton(role, () => { delete terminalAnswerDrafts[key]; return { text: input.value }; }, '回答');
        input.addEventListener('keydown', e => { if (e.key === 'Enter' && !e.isComposing && input.value.trim()) { e.preventDefault(); send.click(); } });
        opts.append(input, send);
      }
      if (d && d.canEsc) opts.append(answerButton(role, 'esc', 'Esc'));
      const go = el('button', 'ghost small', '到终端里自己处理');
      go.type = 'button';
      go.addEventListener('click', () => { if (role !== 'lead') O.workerTabs?.choose(role); O.terms[role]?.term.focus(); });
      if (d?.kind !== 'input') opts.append(go);
      item.append(opts, el('div', 'attn-note', d
        ? (d.kind === 'input' ? '选择或填写回答后继续；等待回答期间不计执行超时。' : d.options.length ? d.kind === 'trust' ? '选择“信任此文件夹并继续”才能启动；光标停在“退出终端”时直接按 Enter 会退出。' : '点一个选项，app 会在终端里选择它并确认（只在你点击时）。' : d.canEnter ? d.hint : '没有识别出可安全点击的选项，请到终端里用方向键选择。')
        : '它说在等你（例如一个权限确认），但屏幕上没有认出选项，请到终端里看一下。'));
      box.append(item);
    }
    box.hidden = !box.childElementCount;
    if (O.running) {
      if (!box.hidden && $('status').textContent !== '等你处理') O.setStatus('等你处理', 'warn');
      else if (box.hidden && $('status').textContent === '等你处理') O.setStatus('运行中', 'running');
    }
    O.updateTitle();
  }
  function answerButton(role, choice, text, current = false) {
    const b = el('button', current ? 'cur' : '', text);
    b.type = 'button';
    b.addEventListener('click', async () => {
      const all = [...$('attn').querySelectorAll('button')];
      for (const x of all) x.disabled = true;
      let r;
      try { r = await window.orch.answerDialog(role, typeof choice === 'function' ? choice() : choice); } catch (e) { r = { ok: false, error: e.message }; }
      if (!r || !r.ok) { toast('没有替你回答：' + ((r && r.error) || '未知错误'), 'bad'); for (const x of all) if (x.isConnected) x.disabled = false; }
    });
    return b;
  }
  // What this part did at load, in the same place in the page's start-up: app.js calls it there.
  O.initRunState = () => {

  O.liveRunId = null;                         // the run going in this window (null when none)

  startingTimers = {};

  // ---- something waits for you in a terminal: its question and its choices, as buttons ----------
  // Clicking a choice presses the same keys a person would (arrows to it, Enter); the app never answers on its own.
  terminalAnswerDrafts = {};

  O.initDrafts();                       // drafts.js
  };
})();
