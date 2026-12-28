(() => {
  'use strict';
  const el = (tag, cls, text, ...children) => {
    const node = document.createElement(tag);
    node.className = cls || '';
    if (text != null) node.textContent = text;
    node.append(...children.filter(Boolean));
    return node;
  };
  const list = (items, cls = '') => el('ul', cls, null,
    ...items.map(item => typeof item === 'string' ? el('li', '', item) : item));
  const section = (title, ...children) => el('div', 'rsec', null, el('h4', '', title), ...children);
  const button = (text, click, cls = 'ghost small') => {
    const node = el('button', cls, text);
    node.type = 'button';
    node.addEventListener('click', click);
    return node;
  };
  class DeliveryView {
    constructor(options) {
      Object.assign(this, options);
    }
    heading(report, runId) {
      const verdict = report.verdict || { code: 'not_done', title: '' };
      const conclusion = window.OrchConclusion.conclusionOf(report);
      const title = report.status && conclusion.code === 'not_done' && verdict.code !== 'not_done' ?
        `旧核验字段：${verdict.title || verdict.code}（请核对当前结论）` : verdict.title;
      const usage = report.usage || {};
      const measured = ['lead', 'worker'].every(role => typeof usage.tokens?.[role] === 'number');
      const tokens = measured ? this.fmtTokens(usage.tokens.lead + usage.tokens.worker) + ' token' : '未计量';
      const changes = report.changes;
      const rounds = report.roundAccounting === 'worker_batches' ? `${report.rounds} 个 Worker 批次` : `${report.rounds} 轮`;
      const sub = `${rounds}${report.resumed ? ` · 中途恢复过 ${report.resumed} 次` : ''} · 用量 ${tokens}` +
        this.costText(usage.cost, usage.unpriced) + ` · ${changes.files.length} 个文件 +${changes.added} / −${changes.deleted}`;
      const why = verdict.code === 'not_done' && report.outcome ?
        el('div', 'verdict-why', this.outcomeText({ status: report.status, outcome: report.outcome })) : null;
      const actions = el('div', 'actions', null);
      for (const [text, what] of [['打开 report.md', 'file'], ['打开运行文件夹', 'folder']]) {
        actions.append(button(text, () => this.openFile(runId, what)));
      }
      if (changes.files.length) actions.append(button('查看整次运行的改动', () => this.showDiff(runId)));
      return el('div', 'verdict ' + (this.verdictClass[conclusion.tone] || 'not_done'), null,
        el('span', 'verdict-icon', verdict.icon || ''), el('div', '', null,
          el('div', 'verdict-conclusion', conclusion.label), el('div', 'verdict-title', title), why,
          el('div', 'verdict-sub', sub), actions));
    }
    checklist(report) {
      if (!report.checklist?.length) return section('逐项核对（领导给出）',
        el('div', 'hint', report.status === 'done' ? '领导没有给出逐项核对清单。' : '运行没有走到“完成”，没有逐项核对。'));
      return section('逐项核对（领导给出）', list(report.checklist.map(item => {
        const code = item.met ? 'ok' : item.waived ? 'waived' : 'bad';
        return el('li', '', null, el('span', 'mk ' + code, item.met ? '✓' : item.waived ? '–' : '✗'),
          el('span', '', item.item + (item.waived ? '（你说不用做）' : '')),
          item.evidence ? el('span', 'ev', ' — ' + item.evidence) : null);
      }), 'checklist'));
    }
    changes(report) {
      const files = report.changes.files;
      const rows = files.slice(0, 60).map(file => el('li', '', null, el('span', 'p', file.path),
        el('span', 'a', file.added == null ? 'bin' : '+' + file.added),
        el('span', 'd', file.deleted == null ? '' : '−' + file.deleted)));
      const box = section('改动', files.length ? list(rows, 'files') : el('div', 'hint', '这次运行没有改动任何文件。'));
      if (files.length > 60) box.append(el('div', 'hint', `…还有 ${files.length - 60} 个文件`));
      const dirty = report.changes.uncommitted || [];
      if (dirty.length) box.append(el('h4', '', `未提交（不属于交付）· ${dirty.length}`),
        list(dirty.slice(0, 20).map(file => `${file.code.trim()} ${file.path}`), 'files'));
      return box;
    }
    verification(report, runId) {
      const verify = report.verify || {};
      const status = value => this.verifyLabels[value] || value;
      const phase = value => this.phaseLabels[value] || value;
      const command = verify.hidden ? '验收命令：隐藏（智能体看不到）' : verify.configured ?
        // several checks are listed as "name: command" lines, the main one named 验收命令 itself: not said twice
        `验收命令：${String(verify.command || '').replace(/^验收命令[：:]\s*/, '')}${verify.chosenByLead ? '（领导从项目自带的检查里选的）' : ''}` : '验收命令：未设置';
      const items = [command];
      for (const old of verify.dropped || []) {
        items.push(`第 ${old.round} 轮撤下：${old.name}${old.last ? `（撤下时${status(old.last)}）` : ''}`);
      }
      if (verify.last) items.push(`最后一次：${status(verify.last.status)}（${phase(verify.last.phase)}` +
        `${verify.last.treeClean === false ? '，开始时工作区有未提交改动' : ''}）`);
      const box = section('验收', list(items));
      if (verify.last?.checks?.length) box.append(list(verify.last.checks.map(check =>
        `${check.name}：${status(check.status)}${check.timedOut ? '（超时）' : ''}` +
        ` · 退出码 ${check.code ?? 'unknown'} · ${(check.durationMs / 1000).toFixed(1)} 秒`)));
      const outputs = (verify.runs || []).filter(run => run.attachment);
      if (outputs.length) box.append(el('div', 'chip-row', null, ...outputs.map(run =>
        button(`${phase(run.phase)} · ${status(run.status)}`, () => this.openFile(runId, run.attachment), 'linklike'))));
      return box;
    }
    boundary(report) {
      const boundary = report.boundary || { checks: {}, blocked: [], violations: [] };
      const rows = ['lead', 'worker'].map(role => {
        const check = boundary.checks?.[role];
        const [tone, word] = check ? this.levelLabels[check.level] || ['unk', check.level] : ['unk', '未核验'];
        return el('li', '', null, el('span', 'lvl ' + tone, `${this.roleLabels[role]}：${word}`),
          check?.problems?.length ? el('span', 'ev', '（' + check.problems.join('；') + '）') : null);
      });
      rows.push(`护栏拦截：${boundary.blocked.length ? boundary.blocked.length + ' 次' : '无'}`);
      rows.push(`越界：${boundary.violations.length ? boundary.violations.map(item =>
        `${this.roleLabels[item.role] || item.role} ${item.kind}`).join('；') : '无'}`);
      return section('边界核验', list(rows));
    }
    extras(report) {
      const nodes = [];
      if (report.artifacts?.length) {
        const items = report.artifacts.flatMap(artifact => Object.entries(artifact.files || {}).map(([file, hash]) =>
          `${file} · SHA-256 ${hash} · ${artifact.id || artifact.evidenceId}`));
        nodes.push(section('声明产物（App 实测）', list(items, 'files')));
      }
      if (report.observationReport) {
        const observations = report.observationReport;
        nodes.push(el('details', 'report-observations', null, el('summary', '', 'App 观察 · 只读'),
          el('div', 'hint', observations.statement || ''), list((observations.records || []).map(item =>
            `${item.observation} · 归因 ${item.attribution?.hypothesis || 'unknown'} / 置信度 ${item.attribution?.confidence || 'unknown'}`))));
      }
      if (report.leadSummary) nodes.push(section('领导最后的评估', el('div', 'card-body', report.leadSummary)));
      return nodes;
    }
    proofs(report, runId) {
      const nodes = [];
      if (report.deliveryProgress?.length) nodes.push(section('各项任务与核验阶段',
        list(report.deliveryProgress.map(item => `${item.workerId} · ${item.assignmentId} · ${item.label}：${item.title}`))));
      const facts = report.evidenceFacts || [];
      if (facts.length) {
        const cards = facts.slice(0, 200).map(fact => {
          const card = el('details', 'report-evidence', null,
            el('summary', '', `${fact.id} · ${fact.kind} · 来源 ${fact.producer}`));
          const files = Object.entries(fact.files || {}).map(([name, hash]) => `${name} · ${hash ?? '已删除'}`);
          if (files.length) card.append(list(files, 'files'));
          for (const ref of [fact.outputEvidence, fact.bundleEvidence, fact.evidence].filter(Boolean)) {
            if (ref.sourceId) card.append(button('读取原始公开来源', () => this.source(runId, ref.sourceId, ref.sha256), 'linklike'));
          }
          for (const step of fact.steps || []) card.append(el('div', 'ev',
            `${step.kind} · ${step.file || step.command || step.text || '原生工具动作'}`));
          return card;
        });
        nodes.push(section('核验证据（App 实测与原生访问）', ...cards));
      }
      const streams = (report.evidenceSources || []).filter(source => source.role === 'lead');
      if (streams.length) nodes.push(section('Lead 检查动作的公开记录', ...streams.map(source =>
        button(`${source.at || ''} · 读取公开原文`, () => this.source(runId, source.sourceId, source.sha256), 'linklike'))));
      return nodes;
    }
    render(report, runId) {
      this.root.replaceChildren(this.heading(report, runId));
      if (report.degraded) this.root.append(el('div', 'notice warn', '降级报告：未经 Lead 最终审核；以下仅为 App 已有事实。'));
      if (report.persistence?.saved === false) this.root.append(el('div', 'notice bad',
        '双报告未完整保存。打开顶栏 ⋯ 菜单，导出本次双报告与公开事实，并检查磁盘空间与权限。'));
      this.root.append(el('div', 'rgrid', null, this.checklist(report), this.changes(report),
        this.verification(report, runId), this.boundary(report),
        section('尚未解决', report.open?.length ? list(report.open, 'open') : el('div', 'hint', '无。'))),
      ...this.proofs(report, runId), ...this.extras(report));
    }
  }
  window.createDeliveryView = options => new DeliveryView(options);
})();
