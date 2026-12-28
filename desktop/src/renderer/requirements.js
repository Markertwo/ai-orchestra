(() => {
  'use strict';
  // The requirement ledger in the plan panel.
  // Split from app.js: what it shares with the rest of the page is on O (window.OrchApp), see docs/ENGINEERING.md.
  const O = window.OrchApp || (window.OrchApp = {});
  const { $, el } = window.OrchDom;
  const { ask, toast, readableError } = window.OrchDialogs;
  const { ROLES, ENGINE_LABEL, RESULT } = window.OrchWording;
  Object.assign(O, { setReqs, renderReqs, openThreadMenu, refreshHistory, renderThreadChip, fetchThreadSettings, applySettings, replayRuns, replayThread });
  let menuReq, menuThread, historySeq, TIMELINE;

  // ---- the requirement ledger in the plan panel ----------------------------------------------------------------------------
  // The lead lists the goal's requirements in its first decision, the app numbers them (R-001…) and shows them here with the lead's
  // latest judgement. While a run goes on the person can add one, reword it, make it optional or withdraw it (⋯ menu): a trusted
  // UI operation the lead is told about; a withdrawn requirement no longer has to be shown for "done".
  function setReqs(ledger, results) {
    if (ledger) O.reqs = { ...O.reqs, items: ledger.items || [], revision: ledger.revision || 0 };
    if (results) O.reqs.results = { ...O.reqs.results, ...results };
    renderReqs();
  }
  function renderReqs() {
    $('req-wrap').hidden = !O.reqs.items.length;
    $('req-rev').textContent = O.reqs.items.length ? `第 ${O.reqs.revision} 版` : '';
    $('req-add').hidden = !O.running;
    $('req-list').replaceChildren(...O.reqs.items.map((r) => {
      const x = O.reqs.results[r.requirementId];
      const li = el('li', 'req-item' + (r.status === 'withdrawn' ? ' withdrawn' : ''), '',
        el('span', 'req-id', r.requirementId),
        el('span', 'req-text', '', document.createTextNode(r.text), el('span', 'req-kind', r.kind === 'optional' ? '可选' : '')),
        r.status === 'withdrawn' ? el('span', 'req-mark', '已撤回') : x ? el('span', 'req-mark ' + x.status, RESULT[x.status] || x.status) : null);
      li.title = `${r.requirementId}${r.kind === 'optional' ? '（可选）' : '（必需）'}${x && x.basis ? `\n领导：${x.basis}` : ''}${x && x.evidenceRefs && x.evidenceRefs.length ? `\n证据：${x.evidenceRefs.join(', ')}` : ''}`;
      if (O.running) {
        const more = el('button', 'item-more', '⋯');
        more.type = 'button';
        more.setAttribute('aria-label', `${r.requirementId} 的操作`);
        more.setAttribute('aria-haspopup', 'menu');
        more.setAttribute('aria-expanded', 'false');
        more.addEventListener('click', (e) => { e.stopPropagation(); openReqMenu(r, more); });
        li.append(more);
      }
      return li;
    }));
  }
  function openReqMenu(r, btn) {
    const box = $('req-menu');
    if (O.openPop && O.openPop[1] === box && menuReq && menuReq.requirementId === r.requirementId) { O.closePop(); return; }
    menuReq = r;
    $('req-kind').querySelector('.nm').textContent = r.kind === 'optional' ? '改为必需' : '改为可选';
    $('req-withdraw').querySelector('.nm').textContent = r.status === 'withdrawn' ? '恢复' : '撤回（不再要求）';
    $('req-edit').hidden = r.status === 'withdrawn';
    O.togglePop(btn, box);
    const b = btn.getBoundingClientRect();
    box.style.left = `${Math.max(8, Math.min(b.right - box.offsetWidth, window.innerWidth - box.offsetWidth - 8))}px`;
    box.style.top = `${Math.min(b.bottom + 4, window.innerHeight - box.offsetHeight - 8)}px`;
  }
  async function editReq(op) {
    const r = await window.orch.editRequirement(op);
    if (!r || !r.ok) { toast('需求没能修改：' + readableError(r && r.error), 'bad'); return false; }
    setReqs(r.value.ledger);
    toast(`已修改需求（${r.value.uiOpId}），领导下一次收到消息时会看到`);
    return true;
  }
  // text and kind in the app's own dialog (never the browser's prompt())
  async function reqDialog(title, r = null) {
    const text = el('textarea');
    text.value = r ? r.text : '';
    text.maxLength = 500;
    const kind = el('select');
    for (const [v, label] of [['required', '必需'], ['optional', '可选']]) { const o = el('option', '', label); o.value = v; kind.append(o); }
    kind.value = r ? r.kind : 'required';
    const box = el('div', 'req-edit-box', '', text, kind);
    setTimeout(() => text.focus(), 0);
    if (!(await ask({ title, body: '领导下一次收到消息时会看到这个改动。', ok: '保存', extra: box }))) return null;
    return { text: text.value.trim(), kind: kind.value };
  }
  function openThreadMenu(t, btn) {
    const box = $('thread-menu');
    if (O.openPop && O.openPop[1] === box && menuThread && menuThread.id === t.id) { O.closePop(); return; }
    menuThread = t;
    O.togglePop(btn, box);
    const r = btn.getBoundingClientRect();
    box.style.left = `${Math.min(r.left, window.innerWidth - box.offsetWidth - 8)}px`;
    box.style.top = `${Math.min(r.bottom + 4, window.innerHeight - box.offsetHeight - 8)}px`;
    $('thread-delete').focus();
  }
  // Delete = move its runs to runs\.trash\ (the app refuses while it runs or another window holds it). The one on screen is let go
  // first, as "新对话" would.
  async function deleteThread(t) {
    if (t.runningIn) { toast('这个对话正在运行：先停止它，再删除', 'bad'); return; }
    if (t.openIn === 'elsewhere') { toast('这个对话在另一个窗口里打开着：先在那里关掉它，再删除', 'bad'); return; }
    const ok = await ask({
      title: '删除这个对话？', ok: '删除', danger: true,
      body: `“${t.title || '（没有目标）'}”${t.runCount > 1 ? `及它的 ${t.runCount} 条请求` : ''}会从列表中删除。运行记录移到 runs\\.trash\\，需要时可以从那里手动找回。`,
    });
    if (!ok) return;
    if (O.currentThread && O.currentThread.id === t.id) {
      if (O.running) { toast('这个对话正在运行：先停止它，再删除', 'bad'); return; }
      await O.newCollab();
    }
    const r = await window.orch.deleteThread(t.id);
    if (!r || !r.ok) toast('没能删除：' + readableError(r && r.error), 'bad');
    else toast('已删除，运行记录在 runs\\.trash\\');
    refreshHistory();
  }
  async function refreshHistory() {
    const seq = ++historySeq;
    let r = null;
    try { r = await window.orch.listThreads({ limit: O.threadLimit, query: O.threadQuery }); } catch { /* keep the list empty */ }
    if (seq !== historySeq) return;                             // a newer search or refresh is on its way
    O.threads = Array.isArray(r) ? r : (r && Array.isArray(r.items) ? r.items : []);
    O.threadsMore = Boolean(r && r.more);
    // a conversation taken over before the list was there (a reload) gets its name now
    const known = O.currentThread && !O.currentThread.title && O.threads.find((t) => t.id === O.currentThread.id);
    if (known) { O.currentThread.title = known.title; renderThreadChip(); }
    O.renderHistory();
  }

  // The chip above the input: which conversation the next message belongs to.
  function renderThreadChip() {
    const chip = $('thread-chip');
    chip.hidden = !O.currentThread;
    O.updateTitle();
    if (!O.currentThread) { if (!O.running) O.goalBox.placeholder = O.IDLE_PLACEHOLDER; return; }
    $('thread-chip-text').replaceChildren('接着这个对话：', el('b', '', O.currentThread.title || '（没有目标）'), O.currentThread.workspace ? `  ·  ${O.currentThread.workspace}` : '');
    if (!O.running) O.goalBox.placeholder = O.replyTo ? '写下你对领导问题的回答…（Enter 发送，会接着这个对话）' : '接着说你想做什么…（Enter 发送，Shift+Enter 换行，@ 引用文件，/btw 顺便问领导一句）';
  }

  // The settings a run had (workspace, team, limits), or null for a run from before they were saved.
  async function fetchThreadSettings(runId) {
    let r;
    try { r = await window.orch.threadSettings(runId); } catch { return null; }
    return r && r.ok && r.value ? r.value : null;
  }

  // Put the pickers and fields back to how a run had them.
  function applySettings(s) {
    if (!s) return false;
    $('f-workspace').value = s.workspace || $('f-workspace').value;
    $('f-verify').value = s.verify || '';
    O.verifyEditor.set(s.verifyChecks || []);
    $('f-verify-timeout').value = (s.verifyTimeoutMs || 300000) / 1000;
    $('f-hide').checked = Boolean(s.hideVerify);
    if (s.maxRounds) $('f-rounds').value = s.maxRounds;
    if (s.maxTokens !== undefined) $('f-max-tokens').value = Math.round((s.maxTokens || 0) / 1000);
    if (s.maxStagnation !== undefined) $('f-max-stagnation').value = s.maxStagnation;
    if (s.leadTimeoutMs) $('f-lead-timeout').value = Math.round(s.leadTimeoutMs / 1000);
    if (s.workerTimeoutMs) $('f-worker-timeout').value = Math.round(s.workerTimeoutMs / 1000);
    $('f-confirm').checked = Boolean(s.confirm);
    $('f-strategy').checked = s.strategyEnabled === true;
    if (s.multiWorkerEnabled !== undefined) $('f-multi-worker').checked = s.multiWorkerEnabled === true;
    if (s.maxWorkers > 1) $('f-max-workers').value = s.maxWorkers;
    if (s.autonomy !== undefined) $('f-autonomy').checked = s.autonomy !== false;
    if (s.autoChecks !== undefined) $('f-auto-checks').checked = s.autoChecks !== false;
    if (s.mode) O.setMode(s.mode, { apply: false });
    O.scopeState = { ws: $('f-workspace').value, folders: Array.isArray(s.scope) ? s.scope : [] };
    for (const role of ROLES) {
      const saved = s.roles && s.roles[role];
      if (!saved || !ENGINE_LABEL[saved.engine]) continue;
      Object.assign(O.cfg[role], { engine: saved.engine, model: saved.model || '', effort: saved.effort || '', speed: saved.speed || 'standard' });
      if (role === 'worker') Object.assign(O.cfg.worker, { network: Boolean(saved.network), permission: saved.permission || 'auto' });
      O.customMode[role] = false;
      O.renderRole(role);
    }
    O.saveForm(); O.markDirty();
    O.renderLaunchInfo();
    O.scheduleWorkspaceStatus();
    return true;
  }

  // Show the requests `ids` (oldest first) one after another in the log, the newest in the drawer's panels.
  // `isCurrent` says whether this replay is still wanted (a later click on another conversation makes it stop).
  async function replayRuns(ids, { isCurrent = () => true, before = null } = {}) {
    const loaded = [];
    for (const id of ids) {
      let events = [];
      try { events = await window.orch.loadHistory(id); } catch (e) { if (ids.length === 1) { O.showError('无法打开这条记录：' + e.message); return null; } }
      if (!isCurrent()) return null;
      loaded.push([id, events || []]);
    }
    $('form-error').hidden = true;
    O.clearLog();
    if (before) O.add(before);
    for (const [, events] of loaded) for (const ev of events) O.onEvent(ev, true);
    const last = ids[ids.length - 1] || null;
    O.viewingId = last;
    O.renderHistory();
    O.renderRunPicker();
    O.setViewRun(last);
    return loaded;
  }
  async function replayThread(t, isCurrent, { all = false } = {}) {
    const ids = t.runIds && t.runIds.length ? t.runIds : [t.latestRunId];
    const shown = all ? ids : ids.slice(-TIMELINE);
    let before = null;
    if (shown.length < ids.length) {
      before = el('button', 'ghost small', `显示这个对话更早的 ${ids.length - shown.length} 条请求`);
      before.type = 'button';
      const seq = O.openSeq;
      before.addEventListener('click', () => replayThread(t, () => seq === O.openSeq, { all: true }));
    }
    return replayRuns(shown, { isCurrent, before });
  }
  // What this part did at load, in the same place in the page's start-up: app.js calls it there.
  O.initRequirements = () => {
  menuReq = null;
  $('req-edit').addEventListener('click', async () => { const r = menuReq; O.closePop(); if (!r) return; const v = await reqDialog(`修改 ${r.requirementId}`, r); if (v && v.text) editReq({ action: 'edit', id: r.requirementId, text: v.text, kind: v.kind }); });
  $('req-kind').addEventListener('click', () => { const r = menuReq; O.closePop(); if (r) editReq({ action: 'edit', id: r.requirementId, kind: r.kind === 'optional' ? 'required' : 'optional' }); });
  $('req-withdraw').addEventListener('click', async () => {
    const r = menuReq; O.closePop();
    if (!r) return;
    if (r.status === 'withdrawn') { editReq({ action: 'restore', id: r.requirementId }); return; }
    if (await ask({ title: `撤回 ${r.requirementId}？`, body: `“${r.text}”不再要求完成；完成时也不用再为它出示证据。可以随时恢复。`, ok: '撤回', danger: true })) editReq({ action: 'withdraw', id: r.requirementId });
  });
  $('req-add').addEventListener('click', async () => { const v = await reqDialog('添加一条需求'); if (v && v.text) editReq({ action: 'add', text: v.text, kind: v.kind }); });

  menuThread = null;
  $('thread-delete').addEventListener('click', () => { const t = menuThread; O.closePop(); if (t) deleteThread(t); });

  O.PAGE = 60;
  O.threadQuery = '';
  O.threadLimit = O.PAGE;
  O.threadsMore = false;
  historySeq = 0;
  O.replayRun = (id) => replayRuns([id]);

  // A conversation's timeline: its latest requests, with a way to see the earlier ones too.
  TIMELINE = 8;
  };
})();
