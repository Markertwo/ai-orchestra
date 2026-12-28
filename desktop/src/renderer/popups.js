(() => {
  'use strict';
  // The small pop-ups: each role's pickers, the more menu, and the input's pop-ups (mode, folder list, @ files).
  // Split from app.js: what it shares with the rest of the page is on O (window.OrchApp), see docs/ENGINEERING.md.
  const O = window.OrchApp || (window.OrchApp = {});
  const { $, el } = window.OrchDom;
  const { trapTab, toast } = window.OrchDialogs;
  const { ROLES } = window.OrchWording;
  const { MODES, normalizeMode } = window.OrchModes;
  Object.assign(O, { closePop, togglePop, setMode, currentScope, renderScope, renderWorkspaceChip, mentionKey });
  let scopeAt, baseName, mention;
  function closePop() {
    if (!O.openPop) return;
    const [btn, box] = O.openPop;
    O.openPop = null;
    box.hidden = true;
    btn.setAttribute('aria-expanded', 'false');
  }
  function togglePop(btn, box) {
    const same = O.openPop && O.openPop[1] === box;
    closePop();
    if (same) return;
    box.hidden = false;
    btn.setAttribute('aria-expanded', 'true');
    O.openPop = [btn, box];
  }

  // ---- the input's pop-ups: the mode, the folder list, "@" files ---------------------------------------------------------
  // The mode (shared/modes.js): a choice per request, shown as a chip in the input box. Picking one fills the round and
  // no-progress fields of the settings with its preset (still editable there); the rules themselves are applied by the app.
  function renderMode() {
    const m = MODES[O.mode];
    $('f-mode').textContent = `${m.label} ▾`;
    $('f-mode').className = `mode-chip ${O.mode}`;
    $('f-mode').title = `自动化程度：${m.title}。${m.summary}`;
    for (const b of $('mode-list').children) b.setAttribute('aria-checked', String(b.dataset.mode === O.mode));
  }
  function setMode(m, { apply = true } = {}) {
    O.mode = normalizeMode(m);
    if (apply) { $('f-rounds').value = MODES[O.mode].preset.maxRounds; $('f-max-stagnation').value = MODES[O.mode].preset.maxStagnation; }
    renderMode();
  }
  function wsKey(p) { return String(p || '').trim().replace(/[\\/]+$/, '').toLowerCase(); }
  function currentScope() { return wsKey(O.scopeState.ws) && wsKey(O.scopeState.ws) === wsKey($('f-workspace').value) ? O.scopeState.folders : []; }
  function renderScope() {
    const s = currentScope();
    $('f-scope').textContent = s.length ? `只改：${s.slice(0, 2).join('、')}${s.length > 2 ? ` 等 ${s.length} 个` : ''} ▾` : '可改：全部 ▾';
    $('f-scope').classList.toggle('on', s.length > 0);
    $('f-scope').title = s.length ? `这次只允许改动：${s.map((d) => d + '/').join('、')}（读取不受限；范围外的改动会被撤回）` : '可以改动的文件夹：整个工作目录。点这里只允许改其中几个文件夹';
  }
  async function setScope(folders) {
    // during a run the change goes to that run at once (the Lead is told); otherwise it is used by the next send
    if (O.running) {
      const r = await window.orch.changeScope(folders);
      if (r && r.ok === false) { toast(r.error || '没能修改可改范围', 'bad'); return; }
      if (r?.value?.changed) toast(folders.length ? `本次运行从现在起只允许改：${folders.map((d) => d + '/').join('、')}，已告诉领导` : '本次运行从现在起可以改整个工作目录，已告诉领导');
    }
    O.scopeState = { ws: $('f-workspace').value.trim(), folders };
    O.saveForm(); O.renderLaunchInfo(); fillScopePop();
  }
  async function fillScopePop() {
    const ws = $('f-workspace').value.trim();
    const s = currentScope();
    $('scope-here').textContent = ws ? [baseName(ws), ...(scopeAt ? scopeAt.split('/') : [])].join(' / ') : '还没有选工作目录';
    $('scope-up').hidden = !scopeAt;
    $('scope-sum').textContent = s.length ? `已选：${s.map((d) => d + '/').join('、')}` : '现在：整个工作目录都可以改';
    $('scope-all').disabled = !s.length;
    const box = $('scope-list');
    if (!ws) { box.replaceChildren(); return; }
    let dirs = [];
    try { dirs = await window.orch.workspaceEntries(ws, scopeAt ? scopeAt + '/' : '', true); } catch { /* shown as none */ }
    if ($('f-workspace').value.trim() !== ws) return;
    box.replaceChildren(...(dirs.length ? dirs.slice(0, 60).map((d) => {
      const covered = s.find((x) => d.path.startsWith(x + '/'));
      const chosen = s.includes(d.path);
      const tick = el('button', 'scope-tick', chosen || covered ? '☑' : '☐');
      tick.type = 'button';
      tick.setAttribute('role', 'checkbox');
      tick.setAttribute('aria-checked', String(Boolean(chosen || covered)));
      tick.disabled = Boolean(covered);
      tick.title = covered ? `已包含在 ${covered}/ 里` : chosen ? `不再允许改 ${d.path}/` : `允许改 ${d.path}/ 和它里面的一切`;
      tick.setAttribute('aria-label', tick.title);
      tick.addEventListener('click', () => setScope(chosen ? s.filter((x) => x !== d.path) : [...s.filter((x) => !x.startsWith(d.path + '/')), d.path]));
      const open = folderItem('📁', `${d.path.split('/').pop()} ›`, '', () => { scopeAt = d.path; fillScopePop(); });
      open.title = `打开 ${d.path}/，选它里面的文件夹`;
      return el('div', 'scope-row', '', tick, open);
    }) : [el('div', 'pop-empty', scopeAt ? '这里没有子文件夹' : '这个工作目录里没有文件夹')]));
  }
  function renderWorkspaceChip() {
    const ws = $('f-workspace').value.trim();
    $('ws-chip-name').textContent = ws ? baseName(ws) : '选择文件夹';
    $('f-browse').title = ws ? `工作目录：${ws}` : '选择工作目录';
    $('f-browse').classList.toggle('empty', !ws);
  }
  function folderItem(icon, name, where, onPick) {
    const b = el('button', 'pop-item', '', el('span', 'ic', icon), el('span', 'nm', name), where ? el('span', 'pth', '', el('bdi', '', where)) : null);
    b.type = 'button';
    b.title = where || name;
    b.addEventListener('click', onPick);
    return b;
  }
  async function useWorkspace(p) {
    // the conversation on screen belongs to its own folder: another folder starts a new one (what was typed stays in the box)
    const leaving = O.currentThread && !O.running && !O.samePath(O.currentThread.workspace, p);
    $('f-workspace').value = p;
    O.saveForm(); O.markDirty(); O.renderLaunchInfo(); O.updateTitle(); O.scheduleWorkspaceStatus();
    closePop();
    if (leaving) {
      const text = O.goalBox.value;
      await O.startFresh();
      if (text && !O.goalBox.value.trim()) { O.goalBox.value = text; O.autoGrow(); }
      toast('换了工作目录：下一条会作为新的对话发送');
    }
    O.goalBox.focus();
  }
  function fillWorkspacePop() {
    const ws = $('f-workspace').value.trim();
    const seen = new Set();
    const recent = [];
    for (const w of [ws, ...O.threads.map((t) => String(t.workspace || ''))]) {
      if (w && !seen.has(w.toLowerCase())) { seen.add(w.toLowerCase()); recent.push(w); }
      if (recent.length >= 8) break;
    }
    $('ws-pop-recent').replaceChildren(...(recent.length ? [el('div', 'pop-head', '最近用过'), ...recent.map((w) => {
      const b = folderItem(w === ws ? '✓' : '📁', baseName(w), w, () => useWorkspace(w));
      b.setAttribute('role', 'menuitemradio');
      b.setAttribute('aria-checked', String(w === ws));
      return b;
    })] : [el('div', 'pop-empty', '还没有用过的文件夹')]));
  }
  function mentionAtCaret() {
    const pos = O.goalBox.selectionStart;
    if (pos !== O.goalBox.selectionEnd) return null;
    const m = /(^|[\s(（,，:：])@([^\s@]*)$/.exec(O.goalBox.value.slice(0, pos));
    return m ? { start: pos - m[2].length - 1, query: m[2] } : null;
  }
  function closeMention() {
    mention.open = false;
    mention.seq++;
    $('mention-pop').hidden = true;
    O.goalBox.removeAttribute('aria-activedescendant');
  }
  function drawMention() {
    const box = $('mention-pop');
    box.replaceChildren(...(mention.items.length ? mention.items.map((it, i) => {
      const slash = it.path.lastIndexOf('/');
      const b = folderItem(it.dir ? '📁' : '📄', it.path.slice(slash + 1) + (it.dir ? '/' : ''), slash > 0 ? it.path.slice(0, slash) : '', () => pickMention(i));
      b.id = `mention-${i}`;
      b.setAttribute('role', 'option');
      b.setAttribute('aria-selected', String(i === mention.sel));
      b.addEventListener('mousedown', (e) => e.preventDefault());          // keep the caret in the input
      return b;
    }) : [el('div', 'pop-empty', '工作目录里没有匹配的文件')]));
    if (mention.items.length) { O.goalBox.setAttribute('aria-activedescendant', `mention-${mention.sel}`); $(`mention-${mention.sel}`).scrollIntoView({ block: 'nearest' }); }
  }
  async function updateMention() {
    const at = mentionAtCaret();
    const ws = $('f-workspace').value.trim();
    if (!at || !ws) { if (mention.open) closeMention(); return; }
    const seq = ++mention.seq;
    let items = [];
    try { items = await window.orch.workspaceEntries(ws, at.query, false); } catch { /* shown as none */ }
    if (seq !== mention.seq) return;
    Object.assign(mention, { open: true, items: items.slice(0, 30), sel: 0, start: at.start });
    $('mention-pop').hidden = false;
    drawMention();
  }
  function pickMention(i) {
    const it = mention.items[i];
    if (!it) return;
    const end = O.goalBox.selectionStart;
    const text = `@${it.path}${it.dir ? '/' : ' '}`;
    O.goalBox.value = O.goalBox.value.slice(0, mention.start) + text + O.goalBox.value.slice(end);
    const caret = mention.start + text.length;
    O.goalBox.setSelectionRange(caret, caret);
    O.autoGrow();
    O.saveDraft();
    if (it.dir) updateMention(); else closeMention();
  }
  // the keys the list takes while it is open (called first by the input's own keydown handler)
  function mentionKey(e) {
    if (!mention.open || e.isComposing || e.keyCode === 229) return false;
    const n = mention.items.length;
    if (e.key === 'ArrowDown' || e.key === 'ArrowUp') { if (n) { mention.sel = (mention.sel + (e.key === 'ArrowDown' ? 1 : n - 1)) % n; drawMention(); } }
    else if ((e.key === 'Enter' || e.key === 'Tab') && !e.shiftKey && n) pickMention(mention.sel);
    else if (e.key === 'Escape') closeMention();
    else return false;
    e.preventDefault();
    e.stopPropagation();
    return true;
  }
  // What this part did at load, in the same place in the page's start-up: app.js calls it there.
  O.initPopups = () => {

  // ---- small pop-ups: each role's pickers (under the model name in its terminal's header) and the "more" menu ------------
  // One is open at a time; a click elsewhere or Esc closes it. (The input's own pop-ups follow below.)
  O.openPop = null;                              // [button, box]
  for (const role of ROLES) $(`pick-${role}`).addEventListener('click', (e) => { e.stopPropagation(); togglePop($(`pick-${role}`), $(`pop-${role}`)); });
  $('btn-more').addEventListener('click', (e) => { e.stopPropagation(); togglePop($('btn-more'), $('more-menu')); });
  $('report-export-facts').addEventListener('click', async () => {
    closePop();
    const id = O.viewRunId || O.state.runId;
    if (!id) return toast('当前没有可导出的运行报告');
    const r = await window.orch.exportReportFacts(id);
    if (!r.ok) toast(r.error || '报告导出失败');
    else if (r.value) toast('双报告与公开事实已导出');
  });
  for (const role of ROLES) $('manual-' + role).addEventListener('click', async () => {
    closePop();
    const selected = role === 'worker' ? O.workerTabs?.selectedRole || role : role;
    const r = await window.orch.manualControl(O.liveRunId || O.state.runId, selected, 'take', '');
    if (!r?.ok) toast(r?.error || '接管失败', 'bad');
    else if (r.value) O.showManualControl(r.value);
  });
  $('manual-resume').addEventListener('click', async () => {
    closePop(); if (!O.manualControl) return;
    const r = await window.orch.manualControl(O.liveRunId || O.state.runId, O.manualControl.role, 'release', O.manualControl.requestId);
    if (!r?.ok) toast(r?.error || '核对未完成', 'bad');
  });
  $('stat-cost-wrap').addEventListener('click', (e) => { e.stopPropagation(); togglePop($('stat-cost-wrap'), $('cost-pop')); if (!$('cost-pop').hidden) O.renderCostSplit(); });
  for (const [id, scope] of [['cost-scope-thread', 'thread'], ['cost-scope-run', 'run']]) $(id).addEventListener('click', () => { O.costScope = scope; O.renderCostSplit(); });
  for (const id of ['btn-terminals', 'btn-close-terminals', 'btn-swap', 'btn-clear']) $(id).addEventListener('click', closePop);
  document.addEventListener('pointerdown', (e) => { if (O.openPop && !O.openPop[1].contains(e.target) && !O.openPop[0].contains(e.target)) closePop(); });
  document.addEventListener('keydown', (e) => { if (e.key === 'Escape' && O.openPop) { const [btn] = O.openPop; closePop(); btn.focus(); } });
  $('sheet-close').addEventListener('click', () => O.toggleSheet(null, false));
  $('sheet').addEventListener('pointerdown', (e) => { if (e.target === $('sheet')) O.toggleSheet(null, false); });
  $('sheet').addEventListener('keydown', (e) => { trapTab(e, document.querySelector('#sheet .sheet-box:not([hidden])') || $('sheet')); if (e.key === 'Escape') { e.stopPropagation(); O.toggleSheet(null, false); } });
  for (const [key, m] of Object.entries(MODES)) {
    const b = el('button', 'mode-item', '', el('b', '', m.title), el('span', 'pre', `最多 ${m.preset.maxRounds} 轮${Number.isFinite(m.questions) ? ` · 最多问你 ${m.questions} 次` : ''}`), el('span', 'sum', m.summary));
    b.type = 'button';
    b.dataset.mode = key;
    b.setAttribute('role', 'menuitemradio');
    b.addEventListener('click', () => { setMode(key); O.modePicked = true; O.saveForm(); O.renderLaunchInfo(); closePop(); O.goalBox.focus(); });
    $('mode-list').append(b);
  }
  renderMode();
  $('f-mode').addEventListener('click', (e) => {
    e.stopPropagation();
    // it opens above its chip (kept inside the input box)
    const box = $('mode-pop');
    box.style.left = `${Math.max(8, Math.min($('f-mode').offsetLeft - 8, box.parentElement.clientWidth - Math.min(440, box.parentElement.clientWidth - 16) - 8))}px`;
    togglePop($('f-mode'), box);
  });

  // The folders the agents may change for this request (scope.js in the app), chosen in the workspace's own folders: a tick
  // allows a folder (and all inside it), its name opens it to choose deeper. The choice belongs to its workspace: another
  // workspace has no scope until one is chosen there.
  scopeAt = '';                    // the folder of the workspace the list shows ('' = its top)
  $('f-scope').addEventListener('click', (e) => {
    e.stopPropagation();
    const box = $('scope-pop');
    box.style.left = `${Math.max(8, Math.min($('f-scope').offsetLeft - 8, box.parentElement.clientWidth - Math.min(440, box.parentElement.clientWidth - 16) - 8))}px`;
    togglePop($('f-scope'), box);
    if (!box.hidden) { scopeAt = ''; fillScopePop(); }
  });
  $('scope-up').addEventListener('click', () => { scopeAt = scopeAt.includes('/') ? scopeAt.slice(0, scopeAt.lastIndexOf('/')) : ''; fillScopePop(); });
  $('scope-all').addEventListener('click', () => setScope([]));

  // The folder chip, as in Claude Code: the folders of earlier conversations (the current one ticked), or another one through the
  // system dialog. Paths are never typed: the app spells them as the filesystem does (a lower-cased path broke cwd/TEMP checks).
  baseName = (p) => p.replace(/[\\/]+$/, '').split(/[\\/]/).pop() || p;
  $('f-browse').addEventListener('click', (e) => { e.stopPropagation(); togglePop($('f-browse'), $('ws-pop')); if (!$('ws-pop').hidden) fillWorkspacePop(); });
  $('ws-pop-browse').addEventListener('click', async () => { closePop(); const p = await window.orch.pickFolder(); if (p) useWorkspace(p); });

  // "@" in the input names a file or folder of the workspace, like Claude Code's @ mentions: the list opens at once on a bare
  // "@", narrows as you type, and a folder you pick opens to show what is inside it. ↑↓ choose, Enter / Tab insert, Esc closes.
  mention = { open: false, items: [], sel: 0, start: -1, seq: 0 };
  O.goalBox.addEventListener('input', updateMention);
  O.goalBox.addEventListener('click', updateMention);
  O.goalBox.addEventListener('blur', () => setTimeout(() => { if (document.activeElement !== O.goalBox) closeMention(); }, 150));
  };
})();
