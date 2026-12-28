(() => {
  'use strict';
  // Each role's engine / model / effort pickers, and whether they have drifted from what the terminals were opened with.
  // Split from app.js: what it shares with the rest of the page is on O (window.OrchApp), see docs/ENGINEERING.md.
  const O = window.OrchApp || (window.OrchApp = {});
  const { $, el } = window.OrchDom;
  const { ROLES, fmtTokens, fmtUsd } = window.OrchWording;
  Object.assign(O, { boundaryLine, renderRole, readRole, wireRole, swapRoles, markDirty });
  let PERMISSION_TEXT;

  function fillModels(role) {
    const c = O.cfg[role];
    const sel = $(`${role}-model`);
    sel.replaceChildren(new Option(c.engine === 'codex' ? '默认（沿用 Codex 配置）' : c.engine === 'agy' ? '默认（沿用 Antigravity 设置）' : '默认（沿用 Claude 设置）', ''));
    const models = O.catalog[c.engine] || [];
    for (const m of models.filter((x) => x.main)) sel.append(new Option(m.name, m.slug));
    const older = models.filter((x) => !x.main);
    if (older.length) {
      const g = document.createElement('optgroup');
      g.label = '更早的版本';
      for (const m of older) g.append(new Option(m.name, m.slug));
      sel.append(g);
    }
    sel.append(new Option('自定义…', '__custom'));
    const known = Boolean(c.model) && [...sel.options].some((o) => o.value === c.model && o.value !== '__custom');
    // "custom" stays selected while the name is still being typed (the model is empty until then). A saved model drawn before
    // the list arrived also shows as custom; once the list names it, it is selected there: keeping "custom" with its field
    // cleared would send an empty model, i.e. the CLI default instead of the person's choice.
    const custom = !known && (O.customMode[role] || Boolean(c.model));
    sel.value = custom ? '__custom' : (known ? c.model : '');
    O.customMode[role] = custom;
    if (known) $(`${role}-model-custom`).value = '';
    else if (c.model) $(`${role}-model-custom`).value = c.model;
    $(`${role}-model-custom`).hidden = sel.value !== '__custom';
  }

  function fillEffortsAndSpeed(role) {
    const c = O.cfg[role];
    const info = O.modelInfo(c.engine, c.model);
    const tiered = c.engine === 'agy' && O.AGY_TIERED.test(c.model || '');
    const efforts = tiered ? [] : info && info.efforts.length ? info.efforts : O.EFFORTS[c.engine] || [];
    const sel = $(`${role}-effort`);
    sel.replaceChildren();
    if (c.engine !== 'codex') sel.append(new Option(tiered ? '随模型' : '默认', ''));
    for (const e of efforts) sel.append(new Option(e, e));
    if (![...sel.options].some((o) => o.value === c.effort)) c.effort = c.engine === 'codex' ? (efforts.includes('medium') ? 'medium' : efforts[0]) : '';
    sel.value = c.effort;
    const speed = $(`${role}-speed`);
    const fast = [...speed.options].find((o) => o.value === 'fast');
    fast.textContent = c.engine === 'codex' ? '快速（约 2 倍速，更耗额度）' : c.engine === 'agy' ? '快速（Antigravity 不提供）' : '快速（仅部分模型）';
    fast.disabled = c.engine === 'agy' || Boolean(info && !info.fast);
    if (fast.disabled && c.speed === 'fast') c.speed = 'standard';
    speed.value = c.speed;
  }

  function boundaryLine(role) {
    const c = O.cfg[role];
    const box = $(`bd-${role}`);
    box.replaceChildren();
    const add = (cls, text) => box.append(el('span', cls, text));
    if (role === 'lead') {
      add('', '边界：');
      add('', c.engine === 'claude' ? '不写交付树 · 只读 shell 护栏（无系统沙箱）· 运行内 Lead 笔记 · 普通 MCP / Skills · 拒绝原生委派'
        : c.engine === 'agy' ? '不写交付树 · 只读 shell 护栏（无系统沙箱）· 拒绝子代理 / 工作流 / 浏览器 · 未审核的工具一律拒绝'
          : '不写交付树 · 系统沙箱 read-only · 运行内 Lead 笔记 · 普通 MCP / Skills · 拒绝原生委派');
    } else {
      add('', '边界：');
      add('', c.engine === 'claude'
        ? '只能写工作目录 · 护栏与原生审批（无系统沙箱）· 普通 MCP / Skills · 禁止模型委派 · 权限：' + (PERMISSION_TEXT[c.permission] || PERMISSION_TEXT.auto)
        : c.engine === 'agy'
          ? `只能写工作目录 · 护栏（无系统沙箱）· ${c.network ? '允许联网' : '禁止联网'} · 禁止子代理 / 工作流 / 浏览器 · 未审核的工具一律拒绝`
          : `只能写工作目录 · 系统沙箱 workspace-write · ${c.network ? '允许联网' : '禁止联网'} · 普通 MCP / Skills · 禁止模型委派`);
    }
    const live = O.termState[role] && O.termState[role].observed;
    if (live && Object.keys(live).length) {
      const parts = [live.model, live.sandbox, live.permissionMode, live.guardHook === 'active' && '护栏已接入', live.effort && `思考 ${live.effort}`].filter(Boolean);
      add('ok', '实际生效：' + parts.join(' · '));
    }
    const ts = O.termState[role] || {};
    const use = [];
    if (ts.usage && ts.usage.fresh > 0) use.push(`本终端已用 ${fmtTokens(ts.usage.fresh)} token${typeof ts.usage.cost === 'number' ? `（≈ ${fmtUsd(ts.usage.cost)}）` : ''}`);
    if (ts.quota && typeof ts.quota.primary === 'number') use.push(`额度已用 ${ts.quota.primary}%（5 小时）${typeof ts.quota.secondary === 'number' ? ` / ${ts.quota.secondary}%（每周）` : ''}`);
    if (use.length) add('use', use.join(' · '));
  }

  function renderRole(role) {
    const c = O.cfg[role];
    $(`${role}-engine`).value = c.engine;
    fillModels(role);
    fillEffortsAndSpeed(role);
    if (role === 'worker') {
      $('worker-network').checked = Boolean(c.network);
      $('worker-permission').value = PERMISSION_TEXT[c.permission] ? c.permission : 'auto';
      // Codex runs in its OS sandbox and never asks; agy: 自动 = its prompts are off (always-proceed), otherwise it asks you
      $('worker-permission-wrap').hidden = c.engine === 'codex';
    }
    boundaryLine(role);
    roleChip(role);
  }

  // The model name in a terminal's header: what that role runs with, at a glance. Clicking it opens the pickers.
  function roleChip(role) {
    const c = O.cfg[role];
    const info = O.modelInfo(c.engine, c.model);
    const model = info ? info.name : (c.model || '默认模型');
    const parts = [O.ENGINE_SHORT[c.engine] || 'Claude', model, c.effort, c.speed === 'fast' ? '快速' : ''].filter(Boolean);
    $(`pick-${role}`).replaceChildren(el('span', 'chip-text', parts.join(' · ')), el('span', 'caret', '▾'));
    $(`pick-${role}`).title = parts.join(' · ') + '\n换引擎、模型、思考等级、速度、权限';   // the whole name, also when the chip is narrow
  }

  function readRole(role) {
    const c = O.cfg[role];
    c.engine = $(`${role}-engine`).value;
    const m = $(`${role}-model`).value;
    c.model = m === '__custom' ? $(`${role}-model-custom`).value.trim() : m;
    c.effort = $(`${role}-effort`).value;
    c.speed = $(`${role}-speed`).value;
    if (role === 'worker') { c.network = $('worker-network').checked; c.permission = $('worker-permission').value; }
    roleChip(role);
  }

  function wireRole(role) {
    $(`${role}-engine`).addEventListener('change', () => {
      const c = O.cfg[role];
      c.engine = $(`${role}-engine`).value; c.model = ''; c.effort = c.engine === 'codex' ? 'medium' : ''; c.speed = 'standard';
      O.customMode[role] = false;
      renderRole(role); O.saveForm(); markDirty();
    });
    $(`${role}-model`).addEventListener('change', () => {
      O.customMode[role] = $(`${role}-model`).value === '__custom';
      readRole(role); O.cfg[role].effort = $(`${role}-effort`).value; renderRole(role); O.saveForm(); markDirty();
      if (O.customMode[role]) $(`${role}-model-custom`).focus();
    });
    $(`${role}-model-custom`).addEventListener('input', () => { readRole(role); O.saveForm(); markDirty(); });
    for (const part of ['effort', 'speed']) $(`${role}-${part}`).addEventListener('change', () => { readRole(role); O.saveForm(); markDirty(); });
  }

  function swapRoles() {
    if (O.running) return;
    const { network, permission } = O.cfg.worker;
    const lead = { ...O.cfg.lead };
    O.cfg.lead = { ...O.cfg.worker };
    O.cfg.worker = { ...lead, network, permission };
    delete O.cfg.lead.network;
    delete O.cfg.lead.permission;
    for (const role of ROLES) renderRole(role);
    O.saveForm(); markDirty();
  }

  function markDirty() {
    const b = $('btn-terminals');
    if (!O.terminalsOpen()) { b.textContent = '启动终端'; b.classList.add('primary-soft'); return; }
    const dirty = JSON.stringify(O.terminalsConfig()) !== O.appliedSig;
    b.textContent = dirty ? '应用设置并重启终端' : '重启终端';
    b.classList.toggle('primary-soft', dirty);
  }
  // What this part did at load, in the same place in the page's start-up: app.js calls it there.
  O.initRolePickers = () => {

  // ---- role pickers ------------------------------------------------------------------------------
  O.catalog = { claude: [], codex: [], agy: [] };
  O.cfg = {
    lead: { engine: 'claude', model: '', effort: '', speed: 'standard' },
    worker: { engine: 'codex', model: '', effort: 'medium', speed: 'standard', network: false, permission: 'auto' },
  };
  PERMISSION_TEXT = { auto: '自动：Claude 自己判断常规命令，高风险的仍会问你', acceptEdits: '自动接受编辑：白名单之外的命令会问你', manual: '每次询问：白名单之外的所有命令都会问你' };

  O.customMode = { lead: false, worker: false };
  O.modelInfo = (engine, slug) => (O.catalog[engine] || []).find((m) => m.slug === slug) || null;

  // ---- what the terminals were opened with, and whether the pickers have drifted from it ----------
  // the seats a multi-Worker run may hold, W1 included (the App accepts 1..8)
  O.maxWorkers = () => Math.min(8, Math.max(2, Math.round(Number($('f-max-workers').value)) || 4));
  // the team is applied to the open terminals when a run starts: changing it never restarts them
  O.teamConfig = () => ({ multiWorkerEnabled: $('f-multi-worker').checked, maxWorkers: O.maxWorkers() });
  O.terminalsConfig = () => ({
    workspace: $('f-workspace').value.trim(),
    lead: { engine: O.cfg.lead.engine, model: O.cfg.lead.model, effort: O.cfg.lead.effort, speed: O.cfg.lead.speed },
    worker: { engine: O.cfg.worker.engine, model: O.cfg.worker.model, effort: O.cfg.worker.effort, speed: O.cfg.worker.speed, network: Boolean(O.cfg.worker.network), permission: O.cfg.worker.permission || 'auto' },
  });
  O.terminalsOpen = () => ROLES.every((r) => !['closed', 'exited'].includes(O.termState[r].state));

  O.initLogView();                       // log-view.js
  };
})();
