(() => {
  'use strict';
  const node = (tag, text = '') => {
    const item = document.createElement(tag);
    item.textContent = text;
    return item;
  };
  class SelfDevelopmentPanel {
    constructor(options) {
      Object.assign(this, options);
      document.getElementById('btn-self-dev').addEventListener('click', () => this.begin());
      document.getElementById('btn-self-dev-verify').addEventListener('click', () => this.verify());
    }
    observe(metadata) {
      if (!metadata?.authorizationId) return;
      this.authorizationId = metadata.authorizationId;
      document.getElementById('btn-self-dev-verify').disabled = false;
    }
    attachObservation(value) {
      if (!/^[a-f0-9]{64}$/.test(value.fingerprint || '') || !value.basisHash || !Number.isInteger(value.revision)) return;
      this.sourceObservation = { ...value, view: this.current() };
    }
    fields(config) {
      const box = node('div');
      for (const [id, title, value] of [
        ['selfdev-goal', '要为 AI Orchestra 修改什么', config.goal || ''],
        ['selfdev-plan', '回归计划', '保留默认1+1、边界限制和双报告；复现目标，核对实际界面，并验证配置与历史回退。'],
      ]) {
        const label = node('label', title);
        const input = node('textarea');
        input.id = id;
        input.rows = 3;
        input.style.width = '100%';
        input.value = value;
        label.append(input);
        box.append(label);
      }
      return box;
    }
    async begin() {
      this.close();
      const config = this.readConfig();
      const box = this.fields(config);
      const view = this.current();
      try {
        if (!(await this.ask({ title: '开发 AI Orchestra', extra: box,
          body: '先准备独立候选、稳定控制器和配置/历史备份。确认候选后，Lead 提供方案供你选择。',
          ok: '准备候选与备份' }))) return;
        const goal = box.querySelector('#selfdev-goal').value;
        const source = this.sourceObservation;
        const linked = source && source.view === view && goal.includes(source.text);
        this.toast('正在准备独立候选与完整备份…');
        const result = await this.api.selfDevPrepare({ goal, plan: box.querySelector('#selfdev-plan').value,
          configuration: config, ...(linked ? { sourceObservation: {
            fingerprint: source.fingerprint, basisHash: source.basisHash, revision: source.revision,
          } } : {}) });
        if (!result?.ok) throw new Error(result?.error || '准备自开发候选失败');
        if (view !== this.current()) {
          this.toast('候选已保存；对话已变化，请回到原窗口核对后再发起', 'bad');
          return;
        }
        const receipt = result.value;
        const detail = node('pre', `目标：${receipt.goal}\n回归：${receipt.plan}\n候选：${receipt.candidate}\n` +
          `稳定控制器 SHA-256：${receipt.controllerHash}\n备份 SHA-256：${receipt.backupHash}`);
        detail.style.whiteSpace = 'pre-wrap';
        detail.style.overflowWrap = 'anywhere';
        if (!(await this.ask({ title: '核对自开发候选', extra: detail, ok: '发起自开发并等待方案选择',
          body: '将使用当前选择的 Lead/Worker 在独立候选中开发。核验通过后提供切换与回退脚本，由你执行切换。' }))) return;
        this.beforeStart();
        const started = await this.api.selfDevStart({ authorizationId: receipt.authorizationId,
          manifestHash: receipt.manifestHash, config });
        if (!started?.ok) throw new Error(started?.error || '自开发未能启动');
        this.observe(receipt);
      } catch (error) { this.toast(error.message, 'bad'); }
    }
    async verify() {
      this.close();
      if (!this.authorizationId) return;
      try {
        this.toast('正在独立核对候选界面与回退副本…');
        const result = await this.api.selfDevVerify(this.authorizationId);
        if (!result?.ok) throw new Error(result?.error || '自开发核验未通过');
        const value = result.value;
        const paths = (value.switchScripts || []).map(item => item.path).join('\n');
        const detail = node('pre', paths);
        detail.style.whiteSpace = 'pre-wrap';
        detail.style.overflowWrap = 'anywhere';
        await this.ask({ title: '自开发核验结果', body: value.functionalVerification + '。切换待你执行。',
          extra: detail, ok: '关闭' });
      } catch (error) { this.toast(error.message, 'bad'); }
    }
  }
  window.createSelfDevelopmentPanel = options => new SelfDevelopmentPanel(options);
})();
