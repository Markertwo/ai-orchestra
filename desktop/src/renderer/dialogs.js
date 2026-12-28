(() => {
  'use strict';
  const { $, el } = window.OrchDom;
  // ---- dialogs and toasts (instead of the browser's confirm(): styled, and never blocking the event loop) ----------------
  let modalDone = null;
  function ask({ title, body, ok = '确定', cancel = '取消', danger = false, extra = null }) {
    if (modalDone) modalDone(false);
    $('modal-title').textContent = title;
    $('modal-body').replaceChildren(el('div', '', body || ''), ...(extra ? [extra] : []));
    const okBtn = $('modal-ok');
    okBtn.textContent = ok;
    okBtn.className = danger ? 'danger solid' : 'primary';
    $('modal-cancel').textContent = cancel;
    $('modal').hidden = false;
    const back = document.activeElement;
    setTimeout(() => (danger ? $('modal-cancel') : okBtn).focus(), 0);
    return new Promise((resolve) => {
      modalDone = (answer) => {
        modalDone = null;
        $('modal').hidden = true;
        if (back && back.focus) back.focus();
        resolve(answer);
      };
    });
  }
  // The worker's sandbox cannot start programs with pipes: 'elevated' | 'claude' | 'anyway' | false (not now).
  async function askPipeLimit(body) {
    const choices = el('div', 'modal-choices');
    for (const [answer, label] of [['claude', '换成 Claude Code 执行者'], ['anyway', '仍然启动']]) {
      const b = el('button', 'ghost', label);
      b.type = 'button';
      b.addEventListener('click', () => modalDone && modalDone(answer));
      choices.append(b);
    }
    const answer = await ask({ title: '执行者的环境会让部分命令失败', body, ok: '启用提升沙箱（推荐）', cancel: '先不启动', extra: choices });
    return answer === true ? 'elevated' : answer;
  }
  $('modal-ok').addEventListener('click', () => modalDone && modalDone(true));
  $('modal-cancel').addEventListener('click', () => modalDone && modalDone(false));
  $('modal').addEventListener('click', (e) => { if (e.target === $('modal') && modalDone) modalDone(false); });
  // Tab and Shift+Tab cycle inside an open dialog instead of wandering to the page behind it.
  function trapTab(e, box) {
    if (e.key !== 'Tab') return;
    const f = [...box.querySelectorAll('button, [href], input, select, textarea, [tabindex]:not([tabindex="-1"])')].filter((n) => !n.disabled && n.offsetParent !== null);
    if (!f.length) return;
    const first = f[0], last = f[f.length - 1];
    if (!box.contains(document.activeElement)) { e.preventDefault(); first.focus(); }
    else if (e.shiftKey && document.activeElement === first) { e.preventDefault(); last.focus(); }
    else if (!e.shiftKey && document.activeElement === last) { e.preventDefault(); first.focus(); }
  }
  $('modal').addEventListener('keydown', (e) => {
    trapTab(e, document.querySelector('#modal .modal-box'));
    if (e.key === 'Escape') { e.stopPropagation(); if (modalDone) modalDone(false); }
    else if (e.key === 'Enter' && e.target.tagName !== 'BUTTON' && e.target.tagName !== 'TEXTAREA') { e.preventDefault(); if (modalDone) modalDone(true); }
  });

  function toast(text, kind = '') {
    const t = el('div', 'toast ' + kind, text);
    $('toasts').append(t);
    setTimeout(() => t.remove(), kind === 'bad' ? 7000 : 4000);
  }

  // Electron wraps rejected ipcRenderer.invoke calls in a transport message. Keep the backend's
  // actionable detail while hiding that implementation prefix from the person.
  function readableError(value, fallback = '未知错误') {
    const raw = typeof value === 'string' ? value : (value && value.message) || String(value || '');
    const message = raw.replace(/^Error invoking remote method ['"][^'"]+['"]:\s*/, '').replace(/^Error:\s*/, '').trim();
    return message || fallback;
  }

  window.OrchDialogs = { ask, askPipeLimit, trapTab, toast, readableError };
})();
