(() => {
  'use strict';
  window.createDiagnosticsPanel = (root, api) => {
    const body = root.querySelector('[data-diagnostics-body]');
    const refresh = root.querySelector('[data-diagnostics-refresh]');
    const exportButton = root.querySelector('[data-diagnostics-export]');
    const feedback = root.querySelector('[data-diagnostics-feedback]');
    let pending = null;
    const node = (tag, text, cls = '') => { const n = document.createElement(tag); n.textContent = text; n.className = cls; return n; };
    const gb = (n) => `${(n / 1024 ** 3).toFixed(1)} GB`;
    async function load() {
      if (pending) return pending;
      refresh.disabled = true;
      pending = (async () => {
        try {
          const r = await api.diagnostics();
          if (!r?.ok || !r.value?.runtime) throw new Error(r?.error || '诊断暂不可用');
          const d = r.value, s = d.runtime, recent = d.recent;
          const lines = [
            `${s.logicalCpus} 个逻辑 CPU · 内存 ${gb(s.freeMemoryBytes)} 可用 / ${gb(s.totalMemoryBytes)} · 应用占用 ${gb(s.appRssBytes)}`,
            `应用事件循环延迟 P95 ${s.eventLoopP95Ms ?? '—'} ms · ${d.active.filter((a) => a.running).length} 个运行中对话`,
            `最近 ${recent.sampled} 次记录：自动验收通过 ${recent.verified} · 仅领导审查 ${recent.reviewed} · 终端连接故障 ${recent.statuses.transport_error || 0}`,
            `验收项执行 ${recent.verification.checks} 次 · 失败 ${recent.verification.failed} · 超时 ${recent.verification.timedOut} · 状态备份恢复 ${recent.storage.recovered}`,
          ];
          for (const [role, label] of [['lead', '领导'], ['worker', '执行者']]) {
            const t = recent.turns[role];
            lines.push(`${label}：${t.calls} 次调用，失败 ${t.failed}，平均 ${t.averageMs == null ? '—' : (t.averageMs / 1000).toFixed(1) + ' 秒'}，上下文压缩 ${recent.compactions[role]} 次`);
          }
          body.replaceChildren(...lines.map((l) => node('div', l)), ...d.recommendations.map((r) => node('div', r.message, 'warn')));
          feedback.textContent = `更新于 ${new Date(d.generatedAt).toLocaleTimeString()}；历史统计为抽样，旧版本的指标可能缺失。`;
        } catch (e) { body.replaceChildren(node('div', e.message, 'warn')); }
      })().finally(() => { refresh.disabled = false; pending = null; });
      return pending;
    }
    refresh.addEventListener('click', load);
    root.querySelector('[data-feedback-open]').addEventListener('click', async () => {
      try {
        const r = await api.openFeedback();
        feedback.textContent = r?.ok ? '已在浏览器中打开反馈页；可以附上导出的诊断文件' : `无法打开反馈页：${r?.error || '未知错误'}`;
      } catch (e) { feedback.textContent = `无法打开反馈页：${e.message}`; }
    });
    exportButton.addEventListener('click', async () => {
      exportButton.disabled = true;
      try {
        const r = await api.exportDiagnostics();
        feedback.textContent = !r?.ok ? `导出失败：${r?.error || '未知错误'}` : r.value ? `已导出：${r.value}` : '已取消导出';
      } catch (e) { feedback.textContent = `导出失败：${e.message}`; }
      finally { exportButton.disabled = false; }
    });
    return { load };
  };
})();
