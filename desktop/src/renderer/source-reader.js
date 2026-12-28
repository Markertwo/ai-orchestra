(() => {
  'use strict';
  const node = (tag, id, text = '') => {
    const item = document.createElement(tag);
    item.id = id;
    item.textContent = text;
    return item;
  };
  class SourceReader {
    constructor(options) {
      Object.assign(this, options);
      this.sequence = 0;
    }
    currentView(state) {
      const current = this.current();
      return state.sequence === this.sequence && current.runId === state.runId && current.revision === state.revision;
    }
    async load(state, offset) {
      const result = await this.api.readEvidenceSource(state.runId, state.sourceId, offset, state.hash || '');
      if (!this.currentView(state)) return false;
      if (!result?.ok || result.value?.status !== 'ok') throw new Error(result?.error || '来源缺失、不完整或已变化');
      const value = result.value;
      if (state.hash && state.hash !== value.source.sha256) throw new Error('来源内容已变化');
      state.hash = value.source.sha256;
      state.text.textContent = value.text;
      state.meta.textContent = `来源 ${state.sourceId} · SHA-256 ${state.hash} · ` +
        `${value.offset}–${value.offset + value.text.length}/${value.totalChars} 字符`;
      state.next.disabled = value.nextOffset === null;
      state.previous.disabled = offset === 0;
      state.offset = offset;
      state.nextOffset = value.nextOffset;
      return true;
    }
    async page(state, offset) {
      if (offset === null || !this.currentView(state)) return;
      state.next.disabled = true;
      state.previous.disabled = true;
      try { await this.load(state, offset); }
      catch (error) { if (this.currentView(state)) this.toast(error.message, 'bad'); }
    }
    async open(runId, sourceId, hash) {
      const current = this.current();
      if (current.runId !== runId) return;
      const state = { ...current, runId, sourceId, hash, offset: 0, sequence: ++this.sequence };
      const box = node('div', 'evidence-source');
      state.meta = node('div', 'evidence-source-meta');
      state.meta.className = 'hint';
      state.text = node('pre', 'evidence-source-text');
      state.text.className = 'evidence-source-text';
      state.previous = node('button', 'evidence-source-prev', '上一段');
      state.next = node('button', 'evidence-source-next', '下一段');
      for (const button of [state.previous, state.next]) {
        button.type = 'button';
        button.className = 'ghost small';
      }
      state.previous.addEventListener('click', () => this.page(state, Math.max(0, state.offset - 20000)));
      state.next.addEventListener('click', () => this.page(state, state.nextOffset));
      box.append(state.meta, state.text, state.previous, state.next);
      try {
        if (!(await this.load(state, 0))) return;
        await this.ask({ title: '公开核验来源', body: '原文来自本次运行已归档的公开证据。', extra: box, ok: '关闭' });
      } catch (error) {
        if (this.currentView(state)) this.toast(error.message, 'bad');
      } finally {
        if (state.sequence === this.sequence) this.sequence++;
      }
    }
  }
  window.createSourceReader = options => new SourceReader(options);
})();
