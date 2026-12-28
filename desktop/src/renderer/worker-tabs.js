(() => {
  'use strict';
  const valid = role => role === 'worker' || /^worker-(?:[2-9]|[1-9]\d+)$/.test(role);
  const label = role => role === 'worker' ? 'W1' : 'W' + role.slice(7);
  const node = (tag, cls, text) => {
    const n = document.createElement(tag);
    n.className = cls;
    if (text) n.textContent = text;
    return n;
  };
  function reconcile(parent, children) {
    for (const [index, child] of children.entries()) {
      if (parent.children[index] !== child) parent.insertBefore(child, parent.children[index] || null);
    }
    for (const child of [...parent.children]) if (!children.includes(child)) child.remove();
  }

  class WorkerTabs {
    constructor({ make, fitAll, state, changed, dispose, onStop, onFailure, current }) {
      this.make = make;
      this.fitAll = fitAll;
      this.state = state;
      this.changed = changed;
      this.dispose = dispose;
      Object.assign(this, { onStop, onFailure, current });
      this.enabled = false;
      this.pane = document.getElementById('pane-worker');
      this.wrap = this.pane.querySelector('.term-wrap');
      this.primary = node('div', 'worker-view');
      this.primary.id = 'view-worker';
      this.primary.append(...this.wrap.children);
      this.wrap.append(this.primary);
      this.bar = node('div', 'worker-tabs');
      this.bar.setAttribute('role', 'tablist');
      this.bar.setAttribute('aria-label', 'Worker 终端');
      this.bar.hidden = true;
      this.pane.querySelector('.pane-head').append(this.bar);
      this.restore = node('button', 'ghost small', '⋯');
      this.restore.type = 'button';
      this.restore.setAttribute('aria-label', '恢复 Worker 标签');
      this.menu = node('div', 'worker-restore role-pop');
      this.menu.hidden = true;
      this.pane.append(this.menu);
      this.seats = new Map();
      this.selectedRole = 'worker';

      this.restore.addEventListener('mousedown', e => e.preventDefault());
      this.restore.addEventListener('click', () => { this.menu.hidden = !this.menu.hidden; });
      document.addEventListener('keydown', e => { if (e.key === 'Escape') this.menu.hidden = true; });
      this.ensure('worker');
    }
    choose(role) {
      if (!this.seats.has(role)) return;
      this.selectedRole = role;
      this.seats.get(role).hidden = false;
      this.seats.get(role).unread = false;
      for (const [key, seat] of this.seats) {
        seat.view.hidden = key !== this.selectedRole;
        seat.button.setAttribute('aria-selected', String(key === this.selectedRole));
        seat.button.tabIndex = key === this.selectedRole ? 0 : -1;
      }
      this.draw();
      this.fitAll();
      this.changed?.();
    }
    hide(role) {
      if (role === 'worker') return;
      this.seats.get(role).hidden = true;
      if (this.selectedRole === role) this.choose('worker');
      this.draw();
    }
    makeButton(role, seat) {
      const button = node('button', 'worker-tab');
      button.type = 'button';
      button.setAttribute('role', 'tab');
      button.setAttribute('aria-controls', seat.view.id);
      button.addEventListener('mousedown', e => e.preventDefault());
      button.addEventListener('click', () => this.choose(role));
      const action = () => {
        if (seat.startupFailure?.evidence) this.onFailure?.(seat.startupFailure);
        else if (this.enabled && seat.controlRef) this.onStop?.({ ...seat.controlRef });
      };
      button.addEventListener('contextmenu', event => {
        event.preventDefault();
        action();
      });
      button.addEventListener('keydown', e => {
        if (e.key === 'ContextMenu' || (e.key === 'F10' && e.shiftKey)) {
          e.preventDefault();
          action();
          return;
        }
        const keys = [...this.seats.keys()].filter(key => !this.seats.get(key).hidden);
        const delta = e.key === 'ArrowRight' ? 1 : e.key === 'ArrowLeft' ? -1 : 0;
        if (!delta) return;
        e.preventDefault();
        this.choose(keys[(keys.indexOf(role) + delta + keys.length) % keys.length]);
        this.seats.get(this.selectedRole).button.focus();
      });
      return button;
    }
    ensure(role) {
      if (!valid(role)) return false;
      if (this.seats.has(role)) return true;
      const view = role === 'worker' ? this.primary : node('div', 'worker-view');
      view.id = 'view-' + role;
      if (role !== 'worker') {
        for (const [id, cls] of [['term', 'term'], ['hint', 'term-hint'], ['empty', 'term-empty']]) {
          const item = node('div', cls);
          item.id = id + '-' + role;
          item.hidden = id !== 'term';
          if (id === 'empty') {
            const card = node('div', 'empty-card');
            card.append(node('div', 'empty-note', `${label(role)} 是领导按需增派的执行者，只在多 Worker 运行里打开；它的终端已关闭或还没有启动。`));
            item.append(card);
          }
          view.append(item);
        }
        view.hidden = true;
        this.wrap.append(view);
        this.state[role] ||= { state: 'starting' };
        this.make(role);
      }
      const seat = { view, hidden: false, unread: false, state: 'starting', task: '', model: '实际模型未知' };
      seat.button = this.makeButton(role, seat);
      seat.id = node('span', 'worker-tab-id', label(role));
      seat.taskLabel = node('span', 'worker-tab-task');
      seat.status = node('span', 'worker-tab-state');
      seat.badge = node('span', 'worker-tab-unread');
      seat.button.append(seat.id, seat.taskLabel, seat.status, seat.badge);
      seat.restore = node('button', 'pop-item', '恢复 ' + label(role));
      seat.restore.type = 'button';
      seat.restore.addEventListener('mousedown', e => e.preventDefault());
      seat.restore.addEventListener('click', () => { this.choose(role); this.menu.hidden = true; });
      seat.close = node('button', 'worker-tab-close', '×');
      seat.close.type = 'button';
      seat.close.setAttribute('aria-label', '隐藏 ' + label(role) + '（保持运行）');
      seat.close.addEventListener('mousedown', e => e.preventDefault());
      seat.close.addEventListener('click', () => this.hide(role));
      this.seats.set(role, seat);
      this.draw();
      return true;
    }
    draw() {
      this.bar.hidden = this.seats.size <= 1;
      const visible = [];
      const hidden = [];
      for (const [role, seat] of this.seats) {
        seat.taskLabel.textContent = seat.task.slice(0, 12);
        seat.status.textContent = seat.review || seat.state;
        seat.badge.textContent = seat.unread ? '●' : '';
        seat.button.title = `${role} · ${seat.task || '尚无分工'} · ${seat.model}`;
        seat.button.setAttribute('aria-selected', String(role === this.selectedRole));
        seat.button.tabIndex = role === this.selectedRole ? 0 : -1;
        if (!seat.hidden) visible.push(seat.button);
        else hidden.push(seat.restore);
        if (role !== 'worker' && !seat.hidden) visible.push(seat.close);
      }
      if (hidden.length) visible.push(this.restore);
      reconcile(this.bar, visible);
      reconcile(this.menu, hidden);
    }
    update(role, next) {
      if (!this.ensure(role)) return;
      const seat = this.seats.get(role);
      const labels = { busy: '工作中', idle: '空闲', ready: '就绪', starting: '启动中', closed: '未启动', exited: '已退出' };
      seat.startupFailure = next.startupFailure || seat.startupFailure;
      // a seat the App closed after collecting its result has not crashed
      const retired = next.retired || seat.lifecycle === 'retired';
      seat.state = seat.startupFailure ? '启动失败' : next.attention ? '等你处理' : retired && ['exited', 'closed'].includes(next.state) ? '已收束' : labels[next.state] || '状态未知';
      seat.model = next.observed?.model || '实际模型未知';
      this.draw();
    }
    // `live`: the open terminals' registry (not a replayed run's): an extra seat it no longer lists belongs to an earlier run
    registry(snapshot, { live = false } = {}) {
      this.enabled = snapshot?.enabled === true;
      if (live && Array.isArray(snapshot?.slots)) {
        const listed = new Set(snapshot.slots.map(slot => slot.workerId));
        for (const role of [...this.seats.keys()]) if (role !== 'worker' && !listed.has(role)) this.drop(role);
        if (!this.seats.has(this.selectedRole)) this.choose('worker');
      }
      for (const slot of snapshot?.slots || []) {
        const role = slot.workerId === 'worker-1' ? 'worker' : slot.workerId;
        if (!this.ensure(role)) continue;
        const seat = this.seats.get(role);
        seat.startupFailure = slot.startupFailure || seat.startupFailure;
        seat.lifecycle = slot.lifecycle;
        seat.task = slot.currentAssignment || slot.reason || '';
        // a closed seat (also one replayed from an earlier run) shows how it ended, not a terminal that never reported
        const live = this.state[role], ended = ['retired', 'failed', 'exited'].includes(slot.lifecycle);
        this.update(role, ended && (!live || live.state === 'starting') ? { state: 'exited', retired: slot.lifecycle === 'retired' } : live || { state: slot.sessionState });
      }
      this.changed?.();
    }
    output(role) {
      if (!this.ensure(role)) return;
      if (role !== this.selectedRole || this.seats.get(role).hidden) this.seats.get(role).unread = true;
      this.draw();
    }
    drop(role) {
      const seat = this.seats.get(role); if (!seat || role === 'worker') return;
      this.dispose?.(role);
      seat.view.remove();
      this.seats.delete(role);
      delete this.state[role];
    }
    reset() {
      this.enabled = false;
      for (const role of [...this.seats.keys()]) this.drop(role);
      this.menu.hidden = true;
      Object.assign(this.seats.get('worker'), { task: '', unread: false, review: '', completed: false, controlRef: null });
      this.choose('worker');
    }
    event(event) {
      if (['run_started', 'run_resumed'].includes(event.type)) {
        for (const entry of this.seats.values()) {
          entry.completed = false;
          entry.assignmentId = null;
          entry.review = '';
          entry.controlRef = null;
        }
      }
      // a replayed run brings back its seats from its own events
      if (event.type === 'worker_registry' && event.workers) { this.registry(event.workers); return; }
      const workerId = event.worker_id || event.workerId || event.role;
      const role = workerId === 'worker-1' ? 'worker' : workerId;
      if (event.type === 'executor_started' && valid(role)) this.ensure(role);
      const seat = this.seats.get(role);
      if (seat && event.type === 'executor_started') {
        seat.assignmentId = event.assignment_id;
        seat.task = event.task || seat.task;
        seat.review = '';
        seat.completed = false;
        if (event.assignment_id && event.attempt_id && Number.isInteger(event.epoch)) seat.controlRef = {
          runId: event.run_id || this.current?.().runId, epoch: event.epoch,
          workerId: workerId === 'worker' ? 'worker-1' : workerId,
          assignmentId: event.assignment_id, attemptId: event.attempt_id, cancelRequested: false,
        };
      }
      if (seat && event.type === 'executor_finished') {
        seat.controlRef = null;
        seat.completed = event.status === 'COMPLETED' || event.attempt_status === 'COMPLETED' || event.ok === true;
        seat.review = seat.completed ? '待核验' : '未完成';
      }
      if (seat?.controlRef && event.type === 'worker_stop_requested') seat.controlRef.cancelRequested = true;
      if (event.type === 'run_finished' && event.status === 'done' && event.gate?.pass === true) {
        for (const entry of this.seats.values()) {
          const verified = !Array.isArray(event.verified_assignments) || event.verified_assignments.includes(entry.assignmentId);
          if (entry.completed && verified) entry.review = '已核验';
        }
      }
      this.draw();
      this.changed?.();
    }
    restoreTurns(turns) {
      for (const seat of this.seats.values()) seat.controlRef = null;
      for (const ref of turns || []) {
        const role = ref.workerId === 'worker-1' ? 'worker' : ref.workerId;
        if (this.ensure(role)) this.seats.get(role).controlRef = { ...ref };
      }
      this.changed?.();
    }
    controlFor(role = this.selectedRole) {
      return this.enabled ? this.seats.get(role)?.controlRef || null : null;
    }
    selected() { return this.selectedRole; }
  }
  window.createWorkerTabs = options => new WorkerTabs(options);
})();
