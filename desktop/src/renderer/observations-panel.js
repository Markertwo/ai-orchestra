(() => {
  'use strict';
  const labels = {
    observed: '已观察', corroborated: '跨运行佐证', proposed: '已提议', user_approved: '用户已批准提议',
    implemented: '已实施（独立候选）', verified: '已核验（独立候选）', rejected: '已拒绝', superseded: '来源已变化，待重新核对',
  };
  const node = (tag, cls, text) => {
    const element = document.createElement(tag);
    element.className = cls || '';
    if (text) element.textContent = text;
    return element;
  };
  class ObservationsPanel {
    constructor(options) {
      Object.assign(this, options);
      this.sequence = 0;
    }
    button(parent, text, action, cls = '') {
      const button = node('button', 'ghost small ' + cls, text);
      button.type = 'button';
      button.addEventListener('click', () => Promise.resolve().then(action).catch(error => this.toast(error.message, 'bad')));
      parent.append(button);
      return button;
    }
    async request(group, action, extra = {}) {
      const result = await this.api.observationAction({
        action, fingerprint: group.fingerprint, basisHash: group.basisHash, revision: group.revision, ...extra,
      });
      if (!result?.ok) throw new Error(result?.error || '观察来源已不可用，请刷新');
      return result.value;
    }
    async draft(group) {
      const before = this.current();
      const input = document.getElementById('f-goal');
      const cursor = [input.selectionStart, input.selectionEnd];
      const result = await this.request(group, 'draft');
      if (JSON.stringify(before) !== JSON.stringify(this.current())) {
        this.toast('对话或草稿已变化，请在当前对话重新发起', 'bad');
        return;
      }
      input.value = before.text + (before.text ? '\n\n' : '') + result.text;
      input.dispatchEvent(new Event('input', { bubbles: true }));
      input.focus();
      input.setSelectionRange(...cursor);
      this.onDraft?.({ fingerprint: result.sourceFingerprint, basisHash: result.basisHash,
        revision: result.revision, text: result.text });
      this.toast('优化任务已放入草稿；核对后可自行发送');
    }
    source(parent, group, source) {
      const row = node('div', 'observation-source');
      row.append(node('code', '', `${source.runId} · 事件 ${source.eventSeq} · SHA-256 ${source.eventHash}`));
      this.button(row, '查看来源报告', async () => {
        const checked = await this.request(group, 'source', { runId: source.runId });
        const result = await this.api.openReport(checked.runId, checked.file);
        if (!result?.ok) throw new Error(result?.error || '无法打开来源报告');
      });
      this.button(row, '撤回此来源', async () => {
        await this.request(group, 'revoke', { runId: source.runId, manifestHash: source.manifestHash });
        await this.load();
      });
      parent.append(row);
    }
    card(group) {
      const details = node('details', 'observation-card');
      details.append(node('summary', '', `${group.observation} · 独立运行 ${group.independentRuns}/${group.totalRuns}`));
      details.append(node('p', 'hint', `${labels[group.status] || group.status} · 归因 unknown · 置信度 unknown`));
      for (const [label, value] of [['影响', group.impact], ['复现条件', group.reproduction], ['建议', group.suggestion]]) {
        details.append(node('p', '', `${label}：${value || '尚未确认'}`));
      }
      for (const source of group.sources) this.source(details, group, source);
      const actions = node('div', 'observation-actions');
      this.button(actions, '发起优化任务', () => this.draft(group), 'observation-draft');
      const targets = { observed: 'proposed', corroborated: 'proposed', proposed: 'user_approved',
        rejected: 'proposed', superseded: 'proposed' };
      const target = targets[group.status];
      if (target) this.button(actions, labels[target], async () => {
        await this.request(group, 'transition', { target });
        await this.load();
      });
      this.implementation(actions, group);
      details.append(actions, node('p', 'hint', '批准提议不确认根因，也不会启动模型或修改源码。实施与核验需绑定自开发证据。'));
      for (const change of group.history || []) {
        details.append(node('div', 'hint', `${change.at} · ${labels[change.from]} → ${labels[change.to]}`));
      }
      return details;
    }
    implementation(parent, group) {
      const choices = group.implementationChoices || [];
      if (!choices.length || !['user_approved', 'implemented'].includes(group.status)) return;
      const select = node('select', 'observation-implementation');
      select.setAttribute('aria-label', '选择关联的自开发候选证据');
      for (const choice of choices) {
        const option = node('option', '', `${choice.runId} · ${choice.candidateCommit.slice(0, 8)} · 独立候选`);
        option.value = choice.authorizationId;
        select.append(option);
      }
      parent.append(select);
      const target = group.status === 'user_approved' ? 'implemented' : 'verified';
      this.button(parent, '记录' + labels[target], async () => {
        await this.request(group, 'transition', { target, proof: {
          authorizationId: select.value, rebindBasisHash: group.basisHash,
        } });
        await this.load();
      }, 'observation-record');
      parent.append(node('p', 'hint', '仅关联来源仍完整的候选结果；新增来源需重新核对和批准提议，用户切换另行执行。'));
    }
    async load() {
      const sequence = ++this.sequence;
      this.root.replaceChildren(node('p', 'hint', '正在核对已保存来源…'));
      try {
        const result = await this.api.observationsList();
        if (sequence !== this.sequence) return;
        if (!result?.ok || !result.value) throw new Error(result?.error || '观察暂不可用');
        const value = result.value;
        this.root.replaceChildren(node('p', 'hint', `最近 ${value.sampledRuns} 次运行：${value.eligibleRuns} 次来源完整。`));
        this.root.append(node('p', 'hint', value.statement));
        this.button(this.root, '刷新来源', () => this.load());
        for (const group of value.clusters) this.root.append(this.card(group));
        if (!value.clusters.length) this.root.append(node('p', '', '当前没有来源完整的工程观察。'));
        for (const item of value.excluded) this.root.append(node('p', 'hint', `${item.runId}：${item.reason}`));
      } catch (error) {
        if (sequence === this.sequence) this.root.replaceChildren(node('p', 'hint', error.message));
      }
    }
  }
  window.createObservationsPanel = options => new ObservationsPanel(options);
})();
