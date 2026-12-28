(() => {
  'use strict';
  class PausePanel {
    constructor({ api, current, close, status, toast }) {
      Object.assign(this, { api, current, close, status, toast });
      this.pause = null;
      this.button = document.createElement('button');
      this.button.id = 'orchestration-pause';
      this.button.type = 'button';
      this.button.className = 'menu-item';
      this.button.setAttribute('role', 'menuitem');
      document.getElementById('manual-lead').before(this.button);
      this.banner = document.createElement('div');
      this.banner.id = 'orchestration-banner';
      this.banner.className = 'bar warn';
      this.banner.setAttribute('role', 'status');
      document.getElementById('manual-banner').after(this.banner);
      this.button.addEventListener('click', () => this.change());
      this.restore(null);
    }
    restore(run) {
      this.pause = run?.orchestrationPause || null;
      this.button.disabled = !run || this.pause?.state === 'reconciling';
      this.button.textContent = !this.pause ? '暂停新任务派发' :
        this.pause.state === 'requested' ? '取消暂停请求' : '核对并恢复新派发';
      this.banner.hidden = !this.pause;
      this.banner.textContent = this.pause ? this.pause.state === 'requested' ?
        '已请求暂停新派发；当前任务、收集和核验仍继续。' : this.pause.state === 'reconciling' ?
          '正在核对当前会话和文件；新派发仍暂停。' : '新派发已暂停；恢复前会核对文件，并请领导重新规划。' : '';
    }
    event(event, replay) {
      if (replay) return;
      if (event.type === 'run_started') this.restore({});
      if (event.type === 'run_resumed') this.restore({ orchestrationPause: event.orchestration_pause });
      if (['run_finished', 'resume_refused', 'run_held'].includes(event.type)) this.restore(null);
      if (event.type !== 'orchestration_pause') return;
      const pause = event.state === 'released' ? null : event;
      this.restore({ orchestrationPause: pause });
      if (pause?.state === 'held') this.status('已暂停新派发', 'warn');
      if (!pause) this.status('运行中', 'running');
    }
    async change() {
      const current = this.current();
      if (!current.running || !current.runId) return;
      this.close();
      const pause = this.pause;
      this.button.disabled = true;
      try {
        const result = await this.api.orchestrationControl(
          current.runId, pause ? 'resume' : 'pause', pause?.pauseId || '', pause?.revision);
        if (!result?.ok) throw new Error(result?.error || '未能改变派发状态');
      } catch (error) {
        this.toast(error.message, 'bad');
      } finally {
        if (this.current().runId === current.runId) this.button.disabled = false;
      }
    }
  }
  window.createPausePanel = options => new PausePanel(options);
})();
