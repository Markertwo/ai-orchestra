(() => {
  'use strict';
  const node = (tag, cls, text) => {
    const item = document.createElement(tag);
    item.className = cls;
    if (text) item.textContent = text;
    return item;
  };
  class StrategyPanel {
    constructor(api) {
      this.api = api;
      this.host = node('section', 'strategy-panel');
      this.host.setAttribute('aria-label', '选择组织方案');
      this.host.hidden = true;
      document.getElementById('attn').before(this.host);
    }
    clear() {
      this.pending = null;
      this.host.hidden = true;
      this.host.replaceChildren();
    }
    card(proposal, pending) {
      const card = node('label', 'strategy-card');
      const input = node('input', 'strategy-choice');
      input.type = 'checkbox';
      input.value = proposal.id;
      const recommended = proposal.id === pending.recommendedId ? ' · 领导推荐' : '';
      const title = node('b', '', proposal.organization + recommended);
      card.append(input, title);
      card.append(node('p', '', proposal.steps.join(' → ')));
      card.append(node('p', '', `可能使用 ${proposal.workers} 个 Worker · ${proposal.value}`));
      card.append(node('p', '', '成本与风险：' + proposal.costRisk));
      card.append(node('p', '', '核验：' + proposal.verification));
      input.addEventListener('change', () => {
        this.submit.disabled = !this.host.querySelector('.strategy-choice:checked');
      });
      return card;
    }
    show(pending) {
      if (!pending || pending.kind !== 'strategy') return this.clear();
      if (this.pending?.strategyId === pending.strategyId && this.pending?.version === pending.version &&
          this.pending?.runId === pending.runId) return;
      this.pending = pending;
      this.host.replaceChildren(node('b', 'strategy-heading', '选择组织方案'));
      this.host.append(node('p', 'hint', '可选择一个或合并多个，再补充调整。推荐只供参考，选择后继续。'));
      const cards = node('div', 'strategy-cards');
      this.submit = node('button', 'primary', '按选择继续');
      this.submit.type = 'button';
      this.submit.disabled = true;
      cards.append(...pending.proposals.map(proposal => this.card(proposal, pending)));
      this.adjustment = node('textarea', 'strategy-adjustment');
      this.adjustment.maxLength = 2000;
      this.adjustment.rows = 2;
      this.adjustment.placeholder = '调整说明（可选）';
      this.adjustment.setAttribute('aria-label', '组织方案调整说明');
      this.error = node('span', 'strategy-error');
      this.error.setAttribute('role', 'status');
      const actions = node('div', 'actions');
      actions.append(this.error, this.submit);
      this.host.append(cards, this.adjustment, actions);
      this.submit.addEventListener('click', () => this.send(pending));
      this.host.hidden = false;
    }
    async send(pending) {
      if (this.pending !== pending) return;
      const proposalIds = [...this.host.querySelectorAll('.strategy-choice:checked')].map(item => item.value);
      if (!proposalIds.length) return;
      const payload = {
        runId: pending.runId, strategyId: pending.strategyId, version: pending.version,
        proposalIds, adjustment: this.adjustment.value,
      };
      this.submit.disabled = true;
      try {
        const result = await this.api.selectStrategy(payload);
        if (this.pending !== pending) return;
        if (!result?.ok) throw new Error(result?.error || '未能保存方案选择');
        this.clear();
      } catch (error) {
        if (this.pending !== pending) return;
        this.error.textContent = error.message;
        this.submit.disabled = false;
      }
    }
    event(event, replay) {
      if (replay) return;
      if (event.type === 'strategy_proposals') this.show(event);
      if (['strategy_selected', 'run_started', 'run_finished'].includes(event.type)) this.clear();
    }
  }
  window.createStrategyPanel = api => new StrategyPanel(api);
})();
