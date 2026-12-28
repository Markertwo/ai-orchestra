(() => {
  'use strict';
  // The collaboration log: one card per event of the conversation's runs, and what each event changes on the page.
  // Split from app.js: what it shares with the rest of the page is on O (window.OrchApp), see docs/ENGINEERING.md.
  const O = window.OrchApp || (window.OrchApp = {});
  const { $, el } = window.OrchDom;
  const { ask, toast } = window.OrchDialogs;
  const { createProgress } = window.OrchProgress;
  Object.assign(O, { clearLog, add, hideApproval, showApproval, showWorkspaceChange, showQuestion, hideQuestion, sendAnswer, showEvidenceSource, details, chip, setDiffScope, loadRunDiff, renderDiff, drawDiff, jumpToFile, searchDiff, refreshDiffButtons, showPanel, markFresh, card, workerSeatLabel, boundsRow });
  let workspaceDialogId, diffSeq, MAX_DIFF_LINES, diffMatches, diffAt;

  // ---- log ---------------------------------------------------------------------------------------
  function clearLog() {
    O.progress = createProgress();
    O.renderProgress();
    O.reqs = { items: [], revision: 0, results: {} };
    O.renderReqs();
    O.feed.replaceChildren();
    $('bounds').replaceChildren();
    $('diff').replaceChildren();
    $('diff-note').textContent = '';
    $('stat-tokens').textContent = '0';
    $('stat-tokens').classList.remove('near');
    $('stat-cost').textContent = '$0';
    $('verify-out').textContent = '';
    $('verify-head').textContent = '还没有验收结果';
    $('verify-open').hidden = true;
    O.resetReport();
    O.setPhase(null);
    for (const t of Object.keys(O.PANELS)) $(O.PANELS[t][0]).classList.remove('fresh', 'alert');
    $('stat-round').textContent = '–';
    $('stat-blocked').textContent = '0';
    O.blocked = 0;
    hideApproval();
    O.resetState();
    O.showCost();
    O.viewRunId = null;
    O.threadRuns = [];
    O.perRun = {};
    O.renderRunPicker();
    fillDiffFiles([]);
  }

  function add(node) {
    const stick = O.feed.scrollTop + O.feed.clientHeight >= O.feed.scrollHeight - 80;
    O.feed.append(node);
    if (stick) O.feed.scrollTop = O.feed.scrollHeight;
    markFresh('log');
  }

  // (also the lead's question: both are "the run waits for you" boxes, and whatever ends one ends the other)
  function hideApproval() {
    hideQuestion();
    $('approval').hidden = true;
    $('approval-task').textContent = '';
    $('approval-feedback').value = '';
    $('approval-feedback-wrap').hidden = true;
    $('btn-feedback').hidden = false;
    $('btn-feedback-send').hidden = true;
  }
  function showApproval(task) {
    $('approval-task').textContent = task || '';
    $('approval').hidden = false;
    $('phase-confirm').textContent = '等你确认';
    O.setStatus('等待你确认', 'warn');
    O.setPhase('confirm');
  }
  async function showWorkspaceChange(q) {
    if (workspaceDialogId === q.changeId) return;
    workspaceDialogId = q.changeId;
    O.setStatus('工作区变化，等待你处理', 'warn');
    const keep = await ask({ title: '检测到外来工作区变化', body: '编排已暂停，原文件已保留。保留并继续会将这些变化单独记为基线，不算 Worker 产物。\n' + (q.paths || []).join('\n'), ok: '保留并继续', cancel: '停止运行', danger: true });
    workspaceDialogId = null;
    if (!(await window.orch.resolveWorkspaceChange(q.runId, q.changeId, keep ? 'keep' : 'stop'))) toast('这份现场已经变化，请核对当前运行');
  }
  function showQuestion(q) {
    O.pendingQuestion = { question: String(q.question || ''), options: Array.isArray(q.options) ? q.options.map(String) : [] };
    $('question-text').textContent = O.pendingQuestion.question;
    const opts = O.pendingQuestion.options.map((o, i) => {
      const b = el('button', i === 0 ? 'primary' : 'ghost', '', el('span', 'qn', `${i + 1}.`), el('span', '', o), i === 0 ? el('span', 'rec', '领导推荐') : null);
      b.type = 'button';
      b.addEventListener('click', () => sendAnswer(o));
      return b;
    });
    $('question-options').replaceChildren(...opts);
    $('question-options').hidden = !opts.length;
    $('question').hidden = false;
    $('phase-confirm').textContent = '等你回答';
    O.setStatus('等你回答', 'warn');
    O.setPhase('confirm');
    O.goalBox.placeholder = '写下你的回答…（Enter 发给领导，运行会接着进行）';
    $('btn-start').textContent = '回答';
    $('btn-start').title = '把输入框里的话作为回答发给领导，运行接着进行（Enter）';
    O.goalBox.focus();
  }
  function hideQuestion() {
    const was = O.pendingQuestion;
    O.pendingQuestion = null;
    $('question').hidden = true;
    $('question-text').textContent = '';
    $('question-options').replaceChildren();
    if (was && O.running) {
      O.goalBox.placeholder = O.RUNNING_PLACEHOLDER;
      $('btn-start').textContent = '插话';
      $('btn-start').title = '把这段话交给领导：他下一次收到消息时会先看到它（Enter）';
    }
  }
  async function sendAnswer(text) {
    const t = String(text || '').trim();
    if (!t) return false;
    hideQuestion();
    O.setStatus('运行中', 'running');
    O.setPhase('lead');
    if (!(await window.orch.answer(t))) { toast('这个问题已经不在等待回答了'); return false; }
    return true;
  }

  function showEvidenceSource(runId, sourceId) {
    const box = el('div'), pre = el('pre', 'source-body', '正在读取…'), more = el('button', 'ghost small', '加载更多');
    pre.style.maxHeight = '50vh'; pre.style.overflow = 'auto'; pre.style.whiteSpace = 'pre-wrap'; pre.style.overflowWrap = 'anywhere';
    box.append(pre, more);
    let offset = 0, busy = false, first = true;
    const load = async () => {
      if (busy) return; busy = true; more.disabled = true;
      try {
        const r = await window.orch.readEvidenceSource(runId, sourceId, offset);
        if (!r.ok) throw new Error(r.error || '无法读取原文');
        const page = r.value;
        if (page.status !== 'ok') { pre.textContent = page.status === 'incomplete' ? '记录尚未完整归档，保留为待核对。' : '原始记录缺失或校验未通过。'; more.hidden = true; return; }
        pre.textContent = (first ? '' : pre.textContent) + page.text; first = false;
        offset = page.nextOffset; more.hidden = offset === null;
      } catch (err) { pre.textContent = err.message; more.hidden = true; }
      finally { busy = false; more.disabled = false; }
    };
    more.addEventListener('click', load);
    ask({ title: '公开记录原文', body: '按已保存的原始记录读取。', extra: box, ok: '关闭', cancel: '返回' });
    load();
  }

  function details(summary, body) {
    const d = el('details');
    d.append(el('summary', '', summary), el('pre', '', body));
    return d;
  }
  function chip(text, kind, title) { const c = el('span', 'chip ' + kind, text); if (title) c.title = title; return c; }
  function setDiffScope(scope) {
    O.diffScope = scope;
    $('diff-last').setAttribute('aria-pressed', String(scope === 'last'));
    $('diff-all').setAttribute('aria-pressed', String(scope === 'all'));
    refreshDiffButtons();
    if (scope === 'last') { $('diff-note').textContent = ''; drawDiff(O.runData(O.shownRun()).lastDiff || ''); return; }
    loadRunDiff();
  }
  async function loadRunDiff() {
    const note = $('diff-note');
    const id = O.shownRun();
    const seq = ++diffSeq;
    if (!id) { note.textContent = '还没有运行'; drawDiff(''); return; }
    note.textContent = '读取中…';
    const r = await window.orch.runDiff(id);
    if (O.diffScope !== 'all' || seq !== diffSeq) return;          // another run or the other scope was picked meanwhile
    if (!r.ok) { note.textContent = r.error; drawDiff(''); return; }
    const v = r.value;
    note.textContent = v.files.length ? `整次运行共改了 ${v.files.length} 个文件${v.truncated ? '（太长，只显示开头；“导出完整 diff”得到全部）' : ''}` : '这次运行没有改动任何文件';
    drawDiff((v.files.length ? v.files.map((f) => '# ' + f.replace('\t', '  ')).join('\n') + '\n\n' : '') + v.diff);
  }

  function renderDiff(text) {
    O.runData(O.state.runId).lastDiff = text;
    if (O.diffScope === 'last' && (!O.viewRunId || O.viewRunId === O.state.runId)) drawDiff(text);
    markFresh('diff');
  }
  function drawDiff(text) {
    const box = $('diff');
    box.replaceChildren();
    const lines = String(text || '').split('\n');
    const files = [];
    for (const line of lines.slice(0, MAX_DIFF_LINES)) {
      let cls = '';
      if (line.startsWith('diff --git')) cls = 'meta-line file-head';
      else if (line.startsWith('+++') || line.startsWith('---')) cls = 'meta-line';
      else if (line.startsWith('@@')) cls = 'hunk';
      else if (line.startsWith('+')) cls = 'add';
      else if (line.startsWith('-')) cls = 'del';
      const row = el('div', cls, line || ' ');
      if (cls.includes('file-head')) {
        const m = /^diff --git a\/(.+?) b\/(.+)$/.exec(line);
        row.dataset.file = m ? m[2] : line.slice(11);
        files.push(row.dataset.file);
      }
      box.append(row);
    }
    if (lines.length > MAX_DIFF_LINES) box.append(el('div', 'meta-line', `… 还有 ${lines.length - MAX_DIFF_LINES} 行未显示（“导出完整 diff”可以保存全部）`));
    fillDiffFiles(files);
    searchDiff(0);
  }

  // jump to a file of the diff on screen
  function fillDiffFiles(files) {
    const sel = $('diff-files');
    sel.replaceChildren(new Option(files.length ? `跳到文件…（${files.length}）` : '跳到文件…', ''));
    for (const f of files) sel.append(new Option(f, f));
    sel.disabled = !files.length;
    refreshDiffButtons();
  }
  function jumpToFile(name) {
    const row = [...$('diff').children].find((n) => n.dataset.file === name);
    if (row) row.scrollIntoView({ block: 'start' });
    refreshDiffButtons();
  }
  function searchDiff(step) {
    const q = $('diff-search').value.trim().toLowerCase();
    for (const n of diffMatches) n.classList.remove('match', 'current');
    if (step === 0) {
      diffMatches = q ? [...$('diff').children].filter((n) => n.textContent.toLowerCase().includes(q)).slice(0, 5000) : [];
      diffAt = 0;
    } else if (diffMatches.length) diffAt = (diffAt + step + diffMatches.length) % diffMatches.length;
    for (const n of diffMatches) n.classList.add('match');
    const cur = diffMatches[diffAt];
    if (cur) { cur.classList.add('current'); cur.scrollIntoView({ block: 'center' }); }
    $('diff-count').textContent = !q ? '' : diffMatches.length ? `${diffAt + 1} / ${diffMatches.length}` : '没有匹配';
  }

  // export the whole run's patch (uncut) and show a changed file in the file manager: for the run the drawer shows, once it ended
  function refreshDiffButtons() {
    const id = O.shownRun();
    const ended = Boolean(id) && !(O.running && id === O.liveRunId);
    $('diff-export').disabled = !ended;
    $('diff-reveal').disabled = !ended || !$('diff-files').value;
  }
  function showPanel(name) {
    O.openPanel = name;
    $('drawer-body').hidden = !name;
    $('drawer-grip').hidden = !name;
    for (const [key, [tab, body]] of Object.entries(O.PANELS)) {
      $(tab).setAttribute('aria-expanded', String(key === name));
      $(body).hidden = key !== name;
    }
    if (name) $(O.PANELS[name][0]).classList.remove('fresh', 'alert');
    if (name === 'observations') O.observationsPanel.load();
    O.fitAll();
  }
  function markFresh(name, alert = false) {
    if (O.openPanel === name) return;
    $(O.PANELS[name][0]).classList.add(alert ? 'alert' : 'fresh');
  }

  function card(kind, roleText, round) {
    const badge = el('span', 'badge', '');
    const meta = el('span', 'meta', '');
    const body = el('div', 'card-body', '');
    const c = el('div', 'card ' + kind, '', el('div', 'card-head', '', el('span', 'role', `${roleText} · 第 ${round} 轮`), badge, meta), body);
    return { node: c, badge, meta, body };
  }

  // A Worker's seat as its tab shows it (W1, W2…). Executor events name it only in a multi-Worker batch (the assignment runner's
  // events carry the assignment's workspace); a single-Worker run's cards stay "执行者".
  function workerSeatLabel(ev, always = false) {
    const m = /^worker-(\d+)$/.exec(ev.worker_id || ev.workerId || '');
    return m && (always || ev.workspace) ? 'W' + m[1] : '';
  }

  function boundsRow(level, who, text, extra) {
    const row = el('div', 'check-row', '', el('span', 'lvl ' + level, level === 'ok' ? '✓' : level === 'warn' ? '⚠' : '✗'), el('span', 'who', who), el('span', '', text));
    if (extra) row.append(extra);
    const box = $('bounds');
    box.append(row);
    box.scrollTop = box.scrollHeight;
    markFresh('bounds', level === 'bad');
  }
  // What this part did at load, in the same place in the page's start-up: app.js calls it there.
  O.initLogView = () => {

  workspaceDialogId = null;

  // The lead asked you something and the run waits: its answers as buttons (its recommendation first), or write your own in the input.
  O.pendingQuestion = null;

  // The diff panel shows either the latest round's commit or everything the run changed.
  O.diffScope = 'last';
  O.shownRun = () => O.viewRunId || O.state.runId || null;

  diffSeq = 0;

  MAX_DIFF_LINES = 3000;

  // find text in the diff on screen: Enter for the next match, Shift+Enter for the one before
  diffMatches = [];
  diffAt = 0;

  O.PANELS = {
    log: ['tab-log', 'feed'], report: ['tab-report', 'report'], bounds: ['tab-bounds', 'bounds'],
    diff: ['tab-diff', 'diff-wrap'], verify: ['tab-verify', 'verify-wrap'], observations: ['tab-observations', 'observations'],
  };
  O.openPanel = null;
  // Executor cards of one round: one per assignment (several Workers can run in the same round of a batch)
  O.executorKey = (ev) => 'E' + ev.round + (ev.assignment_id ? ':' + ev.assignment_id : '');

  O.initDeliveryReport();                       // delivery-report.js
  };
})();
