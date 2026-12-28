(() => {
  'use strict';
  // Durable queue and traceable lesson drawers retain the existing bridge calls.
  window.createWorkDrawers = ({ $, el, ask, toast, readForm, showError, refusal, readableError }) => {
  const JOB_LABEL = { queued: '已排队，尚未派发', dispatching: '派发中', running: '运行中', paused: '已暂停', waiting_quota: '等待额度处理', waiting_auth: '等待重新认证', reconciling: '待核对（不会自动重派）', succeeded: '已完成', failed: '失败', cancelled: '已取消' };
  async function refreshJobs() {
    const r = await window.orch.jobsList();
    if (!r || !r.ok) { $('job-queue').hidden = false; $('job-queue-list').replaceChildren(el('div', '', (r && r.error) || '读取队列失败')); return; }
    $('job-queue').hidden = r.value.length === 0;
    const list = $('job-queue-list'); list.replaceChildren();
    for (const job of r.value) {
      const row = el('div', 'job-row'); row.setAttribute('role', 'listitem');
      const main = el('div', 'job-row-main', `${JOB_LABEL[job.status] || job.status} · ${job.config.goal.slice(0, 90)}${job.sessionKind === 'job-queue' ? ' · 队列专用会话（与手动会话分开）' : ''}${job.runId ? ` · Run ${job.runId}` : ''}${job.waitReason ? ` · ${job.waitReason}` : ''}${job.result ? ` · ${job.result.outcome}` : ''}`);
      const actions = el('div', 'job-row-actions');
      const action = (label, fn) => { const b = el('button', 'ghost small', label); b.type = 'button'; b.addEventListener('click', async () => { try { const x = await fn(); if (!x || !x.ok) toast(`队列操作失败：${(x && x.error) || '未知错误'}`, 'bad'); await refreshJobs(); } catch (e) { toast(`队列操作失败：${e.message || e}`, 'bad'); } }); actions.append(b); };
      if (job.sessionKind === 'job-queue' && job.sessionOwner) action('查看队列会话', () => window.orch.focusWindow(job.sessionOwner));
      if (job.status === 'queued') action('暂停', () => window.orch.jobPause(job.jobId));
      if (['queued', 'dispatching', 'running', 'paused', 'waiting_quota', 'waiting_auth', 'reconciling'].includes(job.status)) action('取消', () => window.orch.jobCancel(job.jobId));
      if (job.runId) action('查看 Run 报告', () => window.orch.openReport(job.runId, 'file'));
      if (job.status === 'reconciling') action('核对原 Run', () => window.orch.jobReconcile(job.jobId));
      if (['paused', 'waiting_quota', 'waiting_auth'].includes(job.status)) action('重新排队', () => window.orch.jobRetry(job.jobId));
      if (['succeeded', 'failed', 'cancelled'].includes(job.status)) action('移除', () => window.orch.jobDismiss(job.jobId));
      row.append(main, actions); list.append(row);
    }
    if (!r.value.length) list.append(el('div', '', '队列为空'));
  }
  let queueRequest = null, queueRequestContent = '';
  async function enqueueCurrent() {
    $('form-error').hidden = true;
    const c = readForm();
    if (!c.workspace) return showError('请先选择工作目录');
    if (!c.goal.trim()) return showError('先写下想做什么，再加入队列');
    const content = JSON.stringify(c);
    if (!queueRequest || queueRequestContent !== content) { queueRequest = (crypto.randomUUID ? crypto.randomUUID() : `q-${Date.now()}-${Math.random().toString(36).slice(2)}`); queueRequestContent = content; }
    try {
      const r = await window.orch.jobEnqueue(c, queueRequest);
      if (!r || !r.ok) return refusal(r || { error: '未知错误' });
      queueRequest = null; queueRequestContent = '';
      // the text is in the queue now: the box is cleared (unless it was edited meanwhile), as after sending
      const box = $('f-goal');
      if (box.value.trim() === c.goal.trim()) { box.value = ''; box.dispatchEvent(new Event('input', { bubbles: true })); }
      $('job-queue').hidden = false;
      await refreshJobs();
      toast('任务意图已持久保存并排入队列；列表显示当前派发状态。');
    } catch (e) { showError(`加入队列失败：${e.message || e}`); }
  }

  const readStatus = (v) => (v.truncated ? `当前为节选（${v.nextOffset ?? v.offset + v.text.length}/${v.totalChars} 字符）。可分段继续读取。` : `已显示全部 ${v.totalChars} 字符。`);

  async function loadLessons() {
    const host = $('lessons-list'); host.replaceChildren(el('span', 'hint', '读取中…'));
    let r;
    try { r = await window.orch.lessonsList($('f-workspace').value.trim()); } catch (e) { r = { ok: false, error: e.message }; }
    if (!r || !r.ok) { host.replaceChildren(el('div', 'empty', `经验读取失败：${(r && r.error) || '未知错误'}`)); return; }
    renderLessons(r.value || []);
  }

  function renderLessons(items) {
    const host = $('lessons-list');
    if (!items.length) { host.replaceChildren(el('div', 'empty', '这个项目还没有可追溯经验记录。运行中的失败检查可形成候选；通过验证后需由你启用。')); return; }
    const status = { candidate: '候选', validated: '已验证，未启用', active: '已启用', revoked: '已撤回' };
    host.replaceChildren(...items.map((item) => {
      const card = el('div', 'lesson-card');
      card.append(el('strong', '', `${status[item.status] || item.status} · ${item.check.name}`), el('div', '', item.claim));
      if (item.validationReason) card.append(el('div', 'hint', item.validationReason));
      if (item.compatible === false) card.append(el('div', 'hint', item.invalidReason || '经验记录版本不兼容，当前不会注入上下文。'));
      const actions = el('div', 'actions');
      const button = (label, fn, kind = 'ghost small') => { const b = el('button', kind, label); b.type = 'button'; b.addEventListener('click', fn); actions.append(b); };
      button('查看失败来源', () => openLessonSource(item.id, 'source'));
      if (item.validation) button('查看验证运行', () => openLessonSource(item.id, 'validation'));
      if (item.status === 'candidate' && item.compatible !== false) button('关联验证运行', () => validateLesson(item), 'primary small');
      if ((item.status === 'validated' || item.status === 'revoked') && item.compatible !== false) button('启用', () => updateLesson(item.id, 'lessonActivate'), 'primary small');
      if (item.status === 'active' || item.status === 'validated') button('撤回', () => updateLesson(item.id, 'lessonRevoke'));
      card.append(actions); return card;
    }));
  }

  async function openLessonSource(id, which) {
    try {
      let r = await window.orch.lessonReadSource(id, which, 0);
      if (!r || !r.ok) { toast(`来源读取失败：${(r && r.error) || '未知错误'}`); return; }
      const value = r.value, pre = el('pre', 'mono', value.text); pre.style.maxHeight = '55vh'; pre.style.overflow = 'auto'; pre.style.whiteSpace = 'pre-wrap';
      const box = el('div'); box.append(pre);
      const status = el('div', 'hint', readStatus(value));
      box.append(status);
      const more = el('button', 'ghost small', '读取下一段'); more.type = 'button'; more.hidden = !value.truncated;
      more.addEventListener('click', async () => {
        more.disabled = true;
        try {
          r = await window.orch.lessonReadSource(id, which, value.nextOffset);
          if (!r || !r.ok) throw new Error((r && r.error) || '来源读取失败');
          pre.textContent += r.value.text;
          value.offset = r.value.offset; value.text += r.value.text; value.totalChars = r.value.totalChars; value.nextOffset = r.value.nextOffset; value.truncated = r.value.truncated;
          status.textContent = readStatus(value);
          more.hidden = !value.truncated;
        } catch (e) { toast(`来源读取失败：${e.message || e}`); }
        finally { more.disabled = false; }
      });
      box.append(more);
      await ask({ title: `运行 ${value.runId} · 事件 ${value.eventSeq}`, body: '以下为可分页读取的只读来源节选；不会执行或通过 shell 打开。', extra: box, ok: '关闭', cancel: '返回' });
    } catch (e) { toast(`来源读取失败：${e.message || e}`); }
  }

  async function validateLesson(item) {
    let r;
    try { r = await window.orch.lessonValidationRuns(item.id); } catch (e) { toast(`读取验证运行失败：${e.message || e}`); return; }
    if (!r || !r.ok) { toast(`读取验证运行失败：${(r && r.error) || '未知错误'}`); return; }
    if (!r.value.length) { toast('没有找到同项目、同名检查通过且交付干净的运行'); return; }
    const select = document.createElement('select');
    for (const run of r.value) { const option = el('option', '', `${run.runId} · ${run.goal || run.commit}`); option.value = run.runId; select.append(option); }
    if (!await ask({ title: '关联验证运行', body: '应用将重新读取所选运行的事件日志和 report.json。只有干净 accepted 交付中的同名检查通过才会验证这条有限观察。', extra: select, ok: '核验', cancel: '取消' })) return;
    try {
      const done = await window.orch.lessonValidate(item.id, select.value);
      if (!done || !done.ok) toast(`验证失败：${readableError(done && done.error, '证据不完整')}`);
    } catch (e) { toast(`验证失败：${readableError(e)}`); }
    await loadLessons();
  }

  async function updateLesson(id, operation) {
    try {
      const r = await window.orch[operation](id);
      if (!r || !r.ok) toast(`操作失败：${(r && r.error) || '未知错误'}`);
    } catch (e) { toast(`操作失败：${e.message || e}`); }
    await loadLessons();
  }

    return { refreshJobs, enqueueCurrent, loadLessons };
  };
})();
