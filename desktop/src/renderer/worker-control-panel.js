(() => {
  'use strict';
  class WorkerControlPanel {
    constructor(options) {
      Object.assign(this, options);
      this.button = document.getElementById('btn-stop-worker');
      this.button.addEventListener('click', () => this.offer(this.selected()));
    }
    refresh() {
      const ref = this.selected();
      const current = this.current();
      this.button.hidden = !ref || !current.running;
      this.button.disabled = !ref || ref.cancelRequested || !current.running || current.runId !== ref.runId;
      if (ref) this.button.textContent = '停止 ' + ref.workerId.replace('worker-', 'W') + ' 当前任务…';
    }
    async offer(ref) {
      this.close();
      if (!ref || ref.cancelRequested) return;
      const before = this.current();
      if (!before.running || before.runId !== ref.runId) return;
      const label = ref.workerId.replace('worker-', 'W');
      try {
        const approved = await this.ask({ title: '停止 ' + label + ' 当前任务？', ok: '停止此任务', danger: true,
          body: '其他 Worker 继续，已产生的内容与原始证据会保留。需求仍有效；停止不等于完成或撤回需求。' });
        if (!approved || JSON.stringify(before) !== JSON.stringify(this.current())) return;
        const result = await this.api.stopWorker({ ...ref, requestId: crypto.randomUUID() });
        if (!result?.ok) throw new Error(result?.error || '任务已变化，请重新查看');
        this.toast(label + ' 当前任务已请求停止；等待原生回执与批次收集');
      } catch (error) {
        this.toast(error.message, 'bad');
      }
    }
  }
  window.createWorkerControlPanel = options => new WorkerControlPanel(options);
})();

