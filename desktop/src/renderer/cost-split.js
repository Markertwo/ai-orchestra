(() => {
  'use strict';
  // The cost's split by role and part, opened from the cost in the top bar.
  // Split from app.js: what it shares with the rest of the page is on O (window.OrchApp), see docs/ENGINEERING.md.
  const O = window.OrchApp || (window.OrchApp = {});
  const { $, el } = window.OrchDom;
  const { ROLES, ROLE_LABEL, fmtTokens, fmtUsd } = window.OrchWording;
  Object.assign(O, { renderCostSplit, setPhase });
  let SPLIT_PARTS, splitTokens, splitUsd, SPLIT_ROWS;
  // noCacheWrite: Codex has no cache writes (OpenAI bills none), so its usage leaves the part out; that part is 0, not unknown,
  // and the role's total and cache hit rate are still known.
  function asSplit(x, noCacheWrite = false) {
    const out = { reasoning: x?.reasoning == null ? null : Number(x.reasoning), usd: {} };
    for (const k of SPLIT_PARTS) { out[k] = x?.[k] == null ? null : Number(x[k]); out.usd[k] = x?.usd?.[k] == null ? null : Number(x.usd[k]); }
    if (noCacheWrite && x && typeof out.input === 'number') { if (out.cacheWrite == null) out.cacheWrite = 0; if (out.usd.cacheWrite == null) out.usd.cacheWrite = 0; }
    return out;
  }
  function addSplit(a, b, noCacheWrite = false) {
    const x = asSplit(a, noCacheWrite);
    const y = asSplit(b, noCacheWrite);
    x.reasoning = x.reasoning == null || y.reasoning == null ? null : x.reasoning + y.reasoning;
    for (const k of SPLIT_PARTS) { x[k] = x[k] == null || y[k] == null ? null : x[k] + y[k]; x.usd[k] = x.usd[k] == null || y.usd[k] == null ? null : x.usd[k] + y.usd[k]; }
    return x;
  }

  function renderCostSplit() {
    const prior = O.state.priorUsage;
    const priorCost = (O.state.prior.lead || 0) + (O.state.prior.worker || 0);
    const codex = (role) => Boolean(O.cfg[role] && O.cfg[role].engine === 'codex');
    const hasPrior = priorCost > 0 || Boolean(prior && (prior.missing || splitTokens(addSplit(asSplit(prior.lead, codex('lead')), asSplit(prior.worker, codex('worker')))) > 0));
    $('cost-scope').hidden = !hasPrior;
    const scope = hasPrior ? O.costScope : 'run';
    $('cost-scope-thread').setAttribute('aria-pressed', String(scope === 'thread'));
    $('cost-scope-run').setAttribute('aria-pressed', String(scope === 'run'));
    const run = O.state.details || {};
    const cols = ROLES.map((role) => ({ role, u: scope === 'thread' ? addSplit(run[role], prior && prior[role], codex(role)) : asSplit(run[role], codex(role)) }));
    cols.push({ role: 'all', u: addSplit(cols[0].u, cols[1].u) });

    const notes = [];
    const runCost = O.state.cost || 0;
    if (scope === 'thread') notes.push(O.state.cost == null || O.state.prior.lead === null || O.state.prior.worker === null ? '对话包含未计量成本，无法给出完整累计成本。' : `这个对话累计 ${fmtUsd(runCost + priorCost)} = 这一次请求 ${fmtUsd(runCost)} + 之前的请求 ${fmtUsd(priorCost)}`);
    const missing = (scope === 'thread' && prior && prior.missing) || 0;
    if (missing) notes.push(`之前有 ${missing} 条请求未取得完整分项；未知字段显示未计量`);
    if (run.partial) notes.push('这一次请求开始时还没有分项统计：表里只有恢复之后的部分');
    if (!O.state.details && runCost > 0) notes.push('这一次请求是旧版本记录的，只有总价，没有分项');
    if (O.state.unpriced) notes.push('有模型不在价目表里：它的 token 计入了，费用没有算进去');
    notes.push('按 API 公开价格折算，实时更新，只做监测；用订阅时并不按这个扣费');
    $('cost-pop-note').replaceChildren(...notes.map((t) => el('div', '', t)));

    if (cols.every((c) => splitTokens(c.u) === 0)) { $('cost-split').replaceChildren(el('div', 'empty', '还没有用量。发送一个请求后，这里会实时显示两个角色的输入、输出和缓存命中。')); return; }
    const who = (role) => {
      const live = O.termState[role] && O.termState[role].observed && O.termState[role].observed.model;
      const info = O.modelInfo(O.cfg[role].engine, O.cfg[role].model);
      return live || (info ? info.name : O.cfg[role].model) || O.ENGINE_SHORT[O.cfg[role].engine] || 'Claude';
    };
    const head = el('tr', '', '', el('th', '', '类别'));
    for (const c of cols) head.append(c.role === 'all' ? el('th', '', '合计') : el('th', c.role, ROLE_LABEL[c.role], el('span', 'who', who(c.role))));
    const cell = (n, usd) => el('td', '', '', el('span', 'tok', fmtTokens(n)), el('span', 'usd', O.fmtUsdFine(usd)));
    const body = el('tbody');
    for (const [k, label, sub] of SPLIT_ROWS) {
      if (k === 'cacheWrite' && cols[2].u.cacheWrite === 0) continue;       // Codex never has one
      const tr = el('tr', '', '', el('td', 'label', label, el('span', 'sub', sub)));
      for (const c of cols) tr.append(cell(c.u[k], c.u.usd[k]));
      body.append(tr);
      if (k === 'output' && cols.some(c => c.u.reasoning > 0)) {
        const r = el('tr', 'minor', '', el('td', 'label', '其中思考'));
        for (const c of cols) r.append(el('td', '', fmtTokens(c.u.reasoning)));
        body.append(r);
      }
    }
    const total = el('tr', 'total', '', el('td', '', '合计'));
    for (const c of cols) total.append(cell(splitTokens(c.u), splitUsd(c.u)));
    body.append(total);
    const rate = el('tr', 'rate', '', el('td', '', '缓存命中率'));
    for (const c of cols) {
      const prompt = c.u.input + c.u.cacheRead + c.u.cacheWrite;
      rate.append(el('td', '', !['input', 'cacheRead', 'cacheWrite'].every(k => typeof c.u[k] === 'number') ? '未计量' : prompt ? `${Math.round((100 * c.u.cacheRead) / prompt)}%` : '—'));
    }
    body.append(rate);
    $('cost-split').replaceChildren(el('table', 'split', '', el('thead', '', '', head), body));
  }

  // Where the loop is right now (top bar), and which terminal is the one working.
  function setPhase(step) {
    for (const li of document.querySelectorAll('#phase li')) {
      li.classList.toggle('on', li.dataset.step === step);
      if (li.dataset.step === 'confirm') li.hidden = step !== 'confirm';
    }
    $('pane-lead').classList.toggle('active', step === 'lead');
    $('pane-worker').classList.toggle('active', step === 'worker');
  }
  // What this part did at load, in the same place in the page's start-up: app.js calls it there.
  O.initCostSplit = () => {

  // ---- the cost's split (opens from the cost in the top bar) ------------------------------------------------------------
  // Per role, tokens and their cost the way the API bills them: input that missed the cache, cache hits, cache writes (Claude),
  // output (with the thinking part, Codex). The same arithmetic as the app's usage.js (the page cannot load Node modules).
  SPLIT_PARTS = ['input', 'cacheRead', 'cacheWrite', 'output'];
  // (the split is read for its small parts too: "$0.0012", never "<$0.01" for every cell of a cheap run)
  O.fmtUsdFine = (n) => (n == null ? '未计量' : n > 0 && n < 0.01 ? '$' + n.toFixed(n < 0.0001 ? 6 : 4) : fmtUsd(n));
  splitTokens = (u) => SPLIT_PARTS.every(k => typeof u[k] === 'number') ? u.input + u.cacheRead + u.cacheWrite + u.output : null;
  splitUsd = (u) => SPLIT_PARTS.every(k => typeof u.usd[k] === 'number') ? u.usd.input + u.usd.cacheRead + u.usd.cacheWrite + u.usd.output : null;
  SPLIT_ROWS = [
    ['input', '输入', '没命中缓存的提示'],
    ['cacheRead', '缓存命中', '从缓存读的上下文，价格低得多'],
    ['cacheWrite', '缓存写入', '写进缓存的上下文'],
    ['output', '输出', '回复、代码、工具调用'],
  ];
  O.costScope = 'thread';                     // 'thread': the conversation so far (as the top bar) | 'run': this request only
  };
})();
