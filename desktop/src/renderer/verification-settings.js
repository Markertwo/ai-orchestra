(() => {
  'use strict';
  // A small UI component; the main process remains the authority for validation and execution.
  window.createVerificationEditor = (root, onChange) => {
    const rows = root.querySelector('[data-checks]');
    const add = root.querySelector('[data-add-check]');
    let disabled = false;
    const lock = () => { for (const n of rows.querySelectorAll('input, button')) n.disabled = disabled; add.disabled = disabled || rows.children.length >= 12; };
    const changed = () => { lock(); onChange(); };
    const input = (label, type, value, placeholder) => {
      const n = document.createElement('input');
      n.type = type; n.value = value; n.placeholder = placeholder; n.setAttribute('aria-label', label); n.spellcheck = false;
      n.addEventListener('input', changed);
      return n;
    };
    function append(check = {}) {
      if (rows.children.length >= 12) return;
      const row = document.createElement('div'); row.className = 'verify-check-row';
      const name = input('验收项名称', 'text', check.name || '', '例如：单元测试'); name.maxLength = 80; name.dataset.field = 'name';
      const command = input('验收项命令', 'text', check.command || '', '例如：npm test'); command.maxLength = 2000; command.dataset.field = 'command';
      const timeout = input('验收项超时秒数', 'number', check.timeoutMs == null ? '' : check.timeoutMs / 1000, '默认'); timeout.min = '1'; timeout.max = '3600'; timeout.dataset.field = 'timeout';
      const remove = document.createElement('button'); remove.type = 'button'; remove.className = 'ghost small'; remove.textContent = '移除'; remove.setAttribute('aria-label', '移除验收项');
      remove.addEventListener('click', () => { row.remove(); changed(); });
      row.append(name, command, timeout, remove); rows.append(row);
      lock();
    }
    add.addEventListener('click', () => { append(); changed(); rows.lastElementChild?.querySelector('input').focus(); });
    return {
      read: () => [...rows.children].map((r) => {
        const sec = r.querySelector('[data-field=timeout]').value;
        return { name: r.querySelector('[data-field=name]').value, command: r.querySelector('[data-field=command]').value, ...(sec === '' ? {} : { timeoutMs: Number(sec) * 1000 }) };
      }),
      set: (checks = []) => {
        rows.replaceChildren();
        if (Array.isArray(checks)) for (const c of checks.slice(0, 12)) append(c);
        root.open = rows.children.length > 0;
        lock();
      },
      setDisabled: (on) => { disabled = Boolean(on); lock(); },
    };
  };
})();
