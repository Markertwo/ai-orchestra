(() => {
  'use strict';
  class RoundPanel {
    constructor({ api, current, ask, toast }) {
      Object.assign(this, { api, current, ask, toast });
      this.button = document.createElement('button');
      this.button.id = 'round-limit-more';
      this.button.type = 'button';
      this.button.className = 'menu-item';
      this.button.setAttribute('role', 'menuitem');
      this.button.textContent = '增加 Worker 批次上限…';
      this.button.disabled = true;
      document.getElementById('manual-lead').before(this.button);
      this.button.addEventListener('click', () => this.extend());
    }
    restore(run) {
      if (run && typeof run === 'object') this.legacy = !run.roundAccounting || run.roundAccounting === 'legacy_turns';
      this.button.textContent = this.legacy ? '增加旧版决策回合上限…' : '增加 Worker 批次上限…';
      this.button.disabled = !run;
      if (Number.isInteger(run?.workerRounds)) {
        document.getElementById('stat-round').textContent = `${run.workerRounds}/${run.maxRounds}`;
      }
    }
    event(event, replay) {
      if (replay) return;
      if (event.type === 'run_started') {
        this.legacy = false;
        this.restore(true);
      }
      if (event.type === 'run_resumed') this.restore({ roundAccounting: event.round_accounting || 'legacy_turns' });
      if (event.type === 'leader_decision') this.restore({
        roundAccounting: event.round_accounting || (event.protocol === 2 ? 'worker_batches' : 'legacy_turns'),
      });
      if (event.type === 'run_finished' || event.type === 'resume_refused' || event.type === 'run_held') this.restore(false);
      if (event.type === 'batch_round') {
        document.getElementById('stat-round').textContent = `${event.worker_round}/${event.max_rounds}`;
      }
      if (event.type === 'round_limit_changed') {
        const stat = document.getElementById('stat-round');
        const used = stat.textContent.split('/')[0] || '0';
        stat.textContent = `${used}/${event.next}`;
      }
    }
    async extend() {
      const before = this.current();
      if (!before.running || !before.runId) return;
      const unit = this.legacy ? '旧版决策回合' : 'Worker 批次';
      const label = document.createElement('label');
      label.textContent = `增加的${unit}数 `;
      const input = document.createElement('input');
      input.id = 'round-limit-extra';
      input.type = 'number';
      input.min = '1';
      input.max = '30';
      input.value = '1';
      label.append(input);
      const approved = await this.ask({
        title: '增加运行上限', body: `增加 ${unit} 上限；随后继续当前模式的调度与核验。`,
        ok: '增加', extra: label,
      });
      if (!approved) return;
      const after = this.current();
      if (!after.running || before.runId !== after.runId) return this.toast('运行已改变，请重新选择', 'bad');
      const extra = Number(input.value);
      if (!Number.isInteger(extra) || extra < 1 || extra > 30) return this.toast('请输入 1–30 的整数', 'bad');
      try {
        const result = await this.api.extendRounds(before.runId, extra);
        if (!result?.ok) throw new Error(result?.error || '未能增加上限');
        this.toast(`已明确增加 ${extra} 个${unit}，原上限和新上限已保存`);
      } catch (error) { this.toast(error.message, 'bad'); }
    }
  }
  window.createRoundPanel = options => new RoundPanel(options);
})();
