(() => {
  'use strict';
  // The form's saved values, and drafts: what you were writing stays with its conversation.
  // Split from app.js: what it shares with the rest of the page is on O (window.OrchApp), see docs/ENGINEERING.md.
  const O = window.OrchApp || (window.OrchApp = {});
  const { $, el } = window.OrchDom;
  const { ask, askPipeLimit, toast, readableError } = window.OrchDialogs;
  const { ROLES, ENGINE_LABEL } = window.OrchWording;
  Object.assign(O, { readForm, showError, saveDraft, loadDraft, moveDraft, saveForm, restoreForm, autoGrow, openTerminals, setReply, start });
  let DRAFT, SIDE_COMMAND;

  // ---- form --------------------------------------------------------------------------------------
  function readForm() {
    for (const r of ROLES) O.readRole(r);
    return {
      ...O.terminalsConfig(), ...O.teamConfig(), goal: O.goalBox.value, verify: $('f-verify').value.trim(), verifyChecks: O.verifyEditor.read(), verifyTimeoutSec: Number($('f-verify-timeout').value), hideVerify: $('f-hide').checked,
      maxRounds: Number($('f-rounds').value), maxTokensK: Number($('f-max-tokens').value), maxStagnation: Number($('f-max-stagnation').value), leadTimeoutSec: Number($('f-lead-timeout').value), workerTimeoutSec: Number($('f-worker-timeout').value),
      confirm: $('f-confirm').checked, autonomy: $('f-autonomy').checked, autoChecks: $('f-auto-checks').checked, mode: O.mode, scope: O.currentScope(),
      ...($('f-strategy').checked ? { strategyEnabled: true } : {}),
    };
  }

  // owner: another window that has what was refused (a conversation, a run in this folder): offer to switch to it
  function showError(msg, { owner = null } = {}) {
    const e = $('form-error');
    e.replaceChildren(msg);
    if (owner) {
      const b = el('button', 'ghost small', '切换过去');
      b.type = 'button';
      b.addEventListener('click', () => window.orch.focusWindow(owner));
      e.append(b);
    }
    e.hidden = false;
  }
  function saveDraft(key = O.draftKey()) {
    try { const v = O.goalBox.value; if (v.trim()) localStorage.setItem(key, v); else localStorage.removeItem(key); } catch { /* optional */ }
  }
  function loadDraft() {
    let v = '';
    try { v = localStorage.getItem(O.draftKey()) || ''; } catch { /* optional */ }
    O.goalBox.value = v;
    autoGrow();
  }
  function dropDraft(key) { try { localStorage.removeItem(key); } catch { /* optional */ } }
  // the first request of a new conversation names it: what is in the box now belongs to that conversation
  function moveDraft(threadId) {
    const from = O.draftKey();
    const to = O.draftKey(threadId);
    if (from === to) return;
    dropDraft(from);
    if (O.goalBox.value.trim()) saveDraft(to);
  }

  function saveForm() {
    try {
      localStorage.setItem('orch.v2', JSON.stringify({
        strategyEnabled: $('f-strategy').checked,
        workspace: $('f-workspace').value, verify: $('f-verify').value, verifyChecks: O.verifyEditor.read(), verifyTimeout: $('f-verify-timeout').value, hide: $('f-hide').checked, rounds: $('f-rounds').value,
        leadTimeout: $('f-lead-timeout').value, workerTimeout: $('f-worker-timeout').value, confirm: $('f-confirm').checked, autonomy: $('f-autonomy').checked, autoChecks: $('f-auto-checks').checked, maxTokens: $('f-max-tokens').value, maxStagnation: $('f-max-stagnation').value, mode: O.mode, modePicked: O.modePicked, scope: O.scopeState, roles: O.cfg, multiWorkerEnabled: $('f-multi-worker').checked, maxWorkers: O.maxWorkers(),
      }));
    } catch { /* optional */ }
  }

  function restoreForm() {
    let s;
    try { s = JSON.parse(localStorage.getItem('orch.v2') || 'null'); } catch { s = null; }
    if (!s) { O.setMode(O.NEW_MODE); return; }
    $('f-workspace').value = s.workspace || '';
    $('f-verify').value = s.verify || '';
    O.verifyEditor.set(s.verifyChecks || []);
    $('f-verify-timeout').value = s.verifyTimeout || 300;
    $('f-hide').checked = Boolean(s.hide);
    if (s.rounds) $('f-rounds').value = s.rounds;
    if (s.leadTimeout) $('f-lead-timeout').value = s.leadTimeout;
    if (s.workerTimeout) $('f-worker-timeout').value = s.workerTimeout;
    $('f-confirm').checked = Boolean(s.confirm);
    $('f-multi-worker').checked = s.multiWorkerEnabled === true;
    if (s.maxWorkers) $('f-max-workers').value = s.maxWorkers;
    $('f-strategy').checked = s.strategyEnabled === true;
    $('f-autonomy').checked = s.autonomy !== false;
    $('f-auto-checks').checked = s.autoChecks !== false;
    if (s.maxTokens !== undefined) $('f-max-tokens').value = s.maxTokens;
    if (s.maxStagnation !== undefined) $('f-max-stagnation').value = s.maxStagnation;
    O.modePicked = s.modePicked === true;
    if (O.modePicked) O.setMode(s.mode, { apply: false }); else O.setMode(O.NEW_MODE);
    if (s.scope && typeof s.scope.ws === 'string' && Array.isArray(s.scope.folders)) O.scopeState = { ws: s.scope.ws, folders: s.scope.folders.filter((f) => typeof f === 'string') };
    if (s.roles) for (const r of ROLES) if (s.roles[r] && ENGINE_LABEL[s.roles[r].engine]) Object.assign(O.cfg[r], s.roles[r]);
  }

  function autoGrow() {
    O.goalBox.style.height = 'auto';
    O.goalBox.style.height = Math.min(O.goalBox.scrollHeight + 2, 160) + 'px';
  }

  async function openTerminals() {
    $('form-error').hidden = true;
    const c = readForm();
    if (!c.workspace) return showError('请先选择工作目录');
    saveForm();
    const r = await window.orch.startTerminals({ ...O.terminalsConfig(), ...O.teamConfig() });
    if (!r.ok) return showError(r.error);
    O.appliedSig = JSON.stringify(O.terminalsConfig());
    O.refreshTerminalButtons();
  }

  // While a run is going, the box sends a note to its lead instead of a new request.
  async function sendNote() {
    const text = O.goalBox.value.trim();
    if (!text) return;
    $('form-error').hidden = true;
    const r = await window.orch.sendNote(text);
    if (!r || !r.ok) { showError('留言没有送出：' + ((r && r.error) || '未知错误')); return; }
    if (O.goalBox.value.trim() === text) { O.goalBox.value = ''; autoGrow(); saveDraft(); }
    toast(r.value && r.value.consult ? '已交给领导：执行者继续工作，领导马上会看' : '已记下：领导下一次收到消息时会先看到你的话');
  }
  function setReply(question) {
    O.replyTo = question ? { question: String(question) } : null;
    renderReplyChip();
    if (O.replyTo) O.goalBox.focus();
  }
  function renderReplyChip() {
    $('reply-chip').hidden = !O.replyTo;
    if (O.replyTo) $('reply-chip-text').replaceChildren('回复领导的问题：', el('b', '', O.replyTo.question.slice(0, 200)));
    if (!O.running) O.renderThreadChip();
  }
  async function askSide(question) {
    if (!question.trim()) { showError('在 /btw 后面写下想顺便问领导的问题，例如：/btw 现在卡在哪一步？'); return; }
    $('form-error').hidden = true;
    O.goalBox.value = ''; autoGrow(); saveDraft();
    const box = $('side-answers');
    const body = el('div', 'side-card-body wait', '领导正在回答…（在它对话的一个临时副本里回答：不会打断运行，也不会写进对话）');
    const foot = el('div', 'side-card-foot', '');
    const close = el('button', 'ghost small', '×');
    close.type = 'button'; close.title = '关闭这条回答'; close.setAttribute('aria-label', '关闭这条回答');
    const card = el('div', 'side-card', '', el('div', 'side-card-head', '', el('span', 'q', '顺便问领导：', el('b', '', question.trim())), close), body, foot);
    close.addEventListener('click', () => { card.remove(); box.hidden = !box.children.length; });
    box.append(card); box.hidden = false;
    card.scrollIntoView({ block: 'nearest' });
    let r;
    try { r = await window.orch.askSide(question); } catch (e) { r = { ok: false, error: e.message }; }
    if (!card.isConnected) return;
    if (!r || !r.ok) {
      body.className = 'side-card-body bad'; body.textContent = '没有答上：' + ((r && r.error) || '未知错误');
      // the question comes back to the box (unless something new was typed there meanwhile), to send again once the Lead is open
      if (!O.goalBox.value.trim()) { O.goalBox.value = '/btw ' + question.trim(); autoGrow(); saveDraft(); }
      return;
    }
    const v = r.value || {};
    body.className = 'side-card-body';
    body.textContent = v.answer || '（领导没有给出文字回答）';
    foot.textContent = [v.engine === 'codex' ? 'Codex' : v.engine === 'claude' ? 'Claude Code' : v.engine === 'agy' ? 'Antigravity CLI' : '', typeof v.seconds === 'number' ? `${Math.round(v.seconds)} 秒` : '',
      typeof v.cost === 'number' ? `约 ${O.fmtUsdFine(v.cost)}（API 价格折算，不计入运行成本）` : '成本未计量', '没有写进对话'].filter(Boolean).join(' · ');
  }

  async function start() {
    const side = SIDE_COMMAND.exec(O.goalBox.value.trim());
    if (side) return askSide(side[1]);
    if (O.running && O.pendingQuestion) {
      const text = O.goalBox.value.trim();
      if (!text) return;
      $('form-error').hidden = true;
      if (await O.sendAnswer(text) && O.goalBox.value.trim() === text) { O.goalBox.value = ''; autoGrow(); saveDraft(); }
      return;
    }
    if (O.running) return sendNote();
    $('form-error').hidden = true;
    const c = readForm();
    if (!c.workspace) return showError('请先选择工作目录');
    if (!c.goal.trim()) return showError('先写下想做什么，再发送');
    if (O.terminalsOpen() && JSON.stringify(O.terminalsConfig()) !== O.appliedSig &&
        !(await ask({ title: '重启两个终端？', body: '角色设置已更改，需要重启两个终端才能生效（终端里已有的对话上下文会丢失）。', ok: '重启并发送' }))) return;
    saveForm();
    // a message sent while a conversation is open joins it, as long as it is still the same workspace
    if (O.currentThread && !O.samePath(O.currentThread.workspace, c.workspace)) {
      O.currentThread = null;
      O.renderThreadChip();
      toast('工作目录换了，这条作为新的对话发送');
    }
    if (O.currentThread) c.threadId = O.currentThread.id;
    // an answer to the lead's question carries the question with it (his terminal may be a new one that does not remember it)
    const answering = O.replyTo && O.currentThread ? O.replyTo : null;
    if (answering) c.goal = `${c.goal.trim()}\n\n（这是对你上一次提出的问题的回复。你的问题是：${answering.question}）`;
    const sent = O.goalBox.value;                    // the box stays editable while the run starts: only THIS text is cleared after
    const sentKey = O.draftKey();
    O.setRunning(true);
    O.setStatus('启动中…', 'running');
    let r = await window.orch.startRun(c);
    // the worker's sandbox cannot start programs with pipes (measured before the run): say why and let the person decide
    if (!r.ok && r.code === 'env_pipes') {
      O.setRunning(false);
      O.setStatus('空闲', 'idle');
      const choice = await askPipeLimit(r.error);
      if (!choice) return;
      if (choice === 'elevated') {
        O.setStatus('正在启用 Codex 提升沙箱（如果弹出管理员授权，请同意）…', 'running');
        const e = await window.orch.enableElevatedSandbox(c.workspace);
        if (!e.ok) { O.setStatus('空闲', 'idle'); O.refusal(e); return; }
        toast('Codex 提升沙箱已启用，执行者的 node / git / 测试命令可以正常运行');
      } else if (choice === 'claude') {
        $('worker-engine').value = 'claude';
        $('worker-engine').dispatchEvent(new Event('change'));
        Object.assign(c, O.terminalsConfig());
        saveForm();
        toast('执行者已换成 Claude Code');
      } else c.allowPipeLimit = true;
      O.setRunning(true);
      O.setStatus('启动中…', 'running');
      r = await window.orch.startRun(c);
    }
    if (!r.ok) {
      O.setRunning(false);
      if (/启动已取消/.test(r.error)) { O.setStatus('已停止', 'warn'); toast('已取消启动，任务没有开始'); return; }
      O.setStatus('空闲', 'idle'); O.refusal(r); return;
    }
    O.appliedSig = JSON.stringify(O.terminalsConfig());
    dropDraft(sentKey);
    if (answering && O.replyTo === answering) setReply(null);
    if (O.goalBox.value === sent) { O.goalBox.value = ''; autoGrow(); dropDraft(O.draftKey()); } else saveDraft();
  }
  // What this part did at load, in the same place in the page's start-up: app.js calls it there.
  O.initDrafts = () => {
  O.refusal = (r, prefix = '') => showError(prefix + r.error, { owner: r.code === 'elsewhere' ? r.owner : null });

  // ---- drafts: what you were writing stays with its conversation ---------------------------------
  // Saved as you type (per conversation; a new conversation per window), brought back when you open that conversation again.
  DRAFT = 'orch.draft.';
  O.draftKey = (threadId) => DRAFT + (threadId || (O.currentThread ? O.currentThread.id : `new-${O.draftOwner || O.windowId}`));
  O.draftTimer = null;

  // The lead ended a run "blocked" with a question: the next message answers it (in the same conversation).
  O.replyTo = null;

  // "/btw <question>" (or "/side"): asked on the side to the Lead's own conversation, as in Claude Code and Codex. It works during a
  // run and does not touch it: a throwaway read-only fork of the Lead answers, and the answer is shown here only.
  SIDE_COMMAND = /^\/(?:btw|side)(?=\s|$)\s*([\s\S]*)$/i;

  ({ refreshJobs: O.refreshJobs, enqueueCurrent: O.enqueueCurrent, loadLessons: O.loadLessons } = window.createWorkDrawers({ $, el, ask, toast, readForm, showError, refusal: O.refusal, readableError }));
  };
})();
