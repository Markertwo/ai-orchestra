'use strict';
// App-owned native Worker seats. A slot is not an assignment or a native sub-agent.
const crypto = require('node:crypto');
const { EventEmitter } = require('node:events');
const clone = value => JSON.parse(JSON.stringify(value));
const fail = (code, message) => Object.assign(new Error(message), { code });
function normalizeTeam(config = {}) {
  const max = config.maxWorkers === undefined ? 4 : Number(config.maxWorkers);
  if (!Number.isInteger(max) || max < 1 || max > 8) throw new Error('Worker 并发上限必须是 1..8 的整数');
  return { enabled: config.multiWorkerEnabled === true, maxWorkers: max };
}
class WorkerRegistry extends EventEmitter {
  constructor({ primary, workspace, template, enabled = false, maxWorkers = 4, factory, persist = () => {}, admit = () => ({ allowed: true }), state = null }) {
    super();
    if (!primary || !workspace || !template) throw new Error('W1、工作目录与固定 Worker 模板不可缺失');
    const team = normalizeTeam({ multiWorkerEnabled: enabled, maxWorkers });
    this.enabled = team.enabled; this.maxWorkers = team.maxWorkers;
    this.template = Object.freeze(Object.fromEntries(Object.entries(clone(template)).sort(([a], [b]) => a.localeCompare(b))));
    this.templateHash = crypto.createHash('sha256').update(JSON.stringify(this.template)).digest('hex');
    this.factory = factory; this.persist = persist; this.admit = admit;
    this.entries = new Map(); this.nextWorkerNumber = 2; this.tail = Promise.resolve(); this.abort = new AbortController();
    this.addEntry('worker-1', workspace, 'primary'); this.bind('worker-1', primary);
    if (state) {
      // allowTemplateChange: the person continued a held run with another worker engine/model (TerminalManager.resumeRun); seats of
      // the old template may only be history then (retired, failed, exited), and they keep the template hash they had
      const changed = state.allowTemplateChange === true && Array.isArray(state.slots) &&
        state.slots.every((s) => s.workerId === 'worker-1' || ['retired', 'failed', 'exited'].includes(s.lifecycle));
      if (state.v !== 1 || (state.templateHash !== this.templateHash && !changed) || !Array.isArray(state.slots)) throw new Error('Worker 注册表版本或模板不兼容，不能自动恢复');
      for (const prior of state.slots) {
        if (prior.workerId === 'worker-1') continue;
        if (!/^worker-(?:[2-9]|[1-9]\d+)$/.test(prior.workerId) || !Number.isSafeInteger(Number(prior.workerId.slice(7))) || this.entries.has(prior.workerId)) throw new Error('Worker 身份损坏');
        const slot = { ...clone(prior), nativeObserved: false, sessionState: 'closed', lifecycle: ['retired', 'failed', 'exited'].includes(prior.lifecycle) ? prior.lifecycle : 'unknown' };
        this.entries.set(slot.workerId, { slot, session: null, detach: null });
        this.nextWorkerNumber = Math.max(this.nextWorkerNumber, Number(slot.workerId.slice(7)) + 1);
      }
      if (Number.isSafeInteger(state.nextWorkerNumber)) this.nextWorkerNumber = Math.max(this.nextWorkerNumber, state.nextWorkerNumber);
    }
    this.save();
  }
  addEntry(workerId, workspace, reason) {
    const slot = { workerId, templateHash: this.templateHash, workspace, reason, lifecycle: 'planned', sessionState: 'closed', nativeSession: null, nativeObserved: false, currentAssignment: null, createdAt: new Date().toISOString(), failure: null };
    this.entries.set(workerId, { slot, session: null, detach: null }); return slot;
  }
  getSession(workerId) { return this.entries.get(workerId)?.session || null; }
  has(workerId) { return this.entries.has(workerId); }
  snapshot() { return clone({ v: 1, enabled: this.enabled, maxWorkers: this.maxWorkers, template: this.template, templateHash: this.templateHash, nextWorkerNumber: this.nextWorkerNumber, slots: [...this.entries.values()].map(e => e.slot) }); }
  save() {
    if (this.persistenceError) throw this.persistenceError;
    try { this.persist(this.snapshot()); }
    catch (error) { this.persistenceError = error; this.emit('failure', error); throw error; }
  }
  // a session event that changed nothing the registry records (most state/observed events) is not written again
  changed() {
    if (this.persistenceError) throw this.persistenceError;
    const text = JSON.stringify(this.snapshot());
    if (text === this.lastChange) return;
    this.save(); this.lastChange = text; this.emit('changed', this.snapshot());
  }
  configure({ enabled, maxWorkers }) {
    this.assertAccepting(); const team = normalizeTeam({ multiWorkerEnabled: enabled, maxWorkers });
    if ((!team.enabled && this.liveCount() > 1) || this.liveCount() > team.maxWorkers) throw new Error('请先收束额外Worker，再关闭开关或降低上限');
    if (this.enabled === team.enabled && this.maxWorkers === team.maxWorkers) return;
    this.enabled = team.enabled; this.maxWorkers = team.maxWorkers; this.changed();
  }
  bind(workerId, session) {
    const entry = this.entries.get(workerId); entry.session = session;
    const sync = () => {
      let native; try { native = session.agentRef?.(); } catch { /* no native receipt yet */ }
      if (native) entry.slot.nativeSession = clone(native);
      entry.slot.nativeObserved = Boolean(session.rpc?.threadId || session.startupHookSeen);
      entry.slot.sessionState = session.state;
      if (!['closing', 'retired', 'failed'].includes(entry.slot.lifecycle)) entry.slot.lifecycle = session.state === 'exited' ? 'exited' : entry.slot.currentAssignment || session.state === 'busy' ? 'busy' : ['ready', 'idle'].includes(session.state) ? 'idle' : 'starting';
    };
    const update = () => { sync(); try { this.changed(); } catch { /* sticky failure blocks the next dispatch; owner receives failure */ } };
    for (const event of ['state', 'observed', 'exit']) session.on(event, update);
    entry.detach = () => { for (const event of ['state', 'observed', 'exit']) session.off(event, update); };
    sync();
  }
  liveCount() { return [...this.entries.values()].filter(e => !['retired', 'failed', 'exited'].includes(e.slot.lifecycle)).length; }
  enqueue(operation) { const result = this.tail.then(operation); this.tail = result.catch(() => {}); return result; }
  assertAccepting() {
    if (this.stopped || this.abort.signal.aborted) throw fail('worker_registry_stopped', 'Worker 注册表已停止接收新席位');
    if (this.persistenceError) throw this.persistenceError;
  }
  request(spec = {}) { return this.enqueue(() => this.create(spec)); }
  async create(spec) {
    this.assertAccepting();
    if (!this.enabled) throw fail('multi_worker_disabled', '多 Worker 开关当前关闭');
    if ([...this.entries.values()].some(e => e.slot.lifecycle === 'unknown')) throw fail('worker_reconciliation_required', '旧 Worker 结果待核对，不能自动重建或增派');
    if (Object.keys(spec).some(key => !['workspace', 'reason'].includes(key))) throw fail('worker_template_override', '新增 Worker 不能覆盖模板或携带其他字段');
    if (typeof spec.reason !== 'string' || !spec.reason.trim() || spec.reason.length > 2000) throw fail('worker_reason_required', '增派须给出独立分工和实质收益的理由');
    if (typeof spec.workspace !== 'string' || !spec.workspace) throw fail('worker_workspace_required', '新增 Worker 需要受信分配的独立工作目录');
    if ([...this.entries.values()].some(e => e.slot.workspace === spec.workspace && !['retired', 'failed', 'exited'].includes(e.slot.lifecycle))) throw fail('worker_workspace_shared', '新增 Worker 不能与现有写入席位共用目录');
    const count = this.liveCount() + 1;
    if (count > this.maxWorkers) throw fail('worker_limit', `Worker 上限为 ${this.maxWorkers}，请先收束空闲席位或改为串行`);
    const admission = this.admit({ newCLIs: 1, workers: count, maxWorkers: this.maxWorkers });
    if (!admission?.allowed) throw fail('resource_insufficient', admission?.reason || '资源不可核对，未启动新 Worker');
    const workerId = `worker-${this.nextWorkerNumber++}`, slot = this.addEntry(workerId, spec.workspace, spec.reason.trim());
    this.changed(); // intent must be durable before any CLI starts
    let session;
    try {
      if (typeof this.factory !== 'function') throw new Error('Worker 启动器尚未接入');
      session = await this.factory({ workerId, workspace: spec.workspace, template: this.template, signal: this.abort.signal });
      if (this.stopped || this.abort.signal.aborted) throw fail('worker_creation_cancelled', 'Worker 创建期间已停止');
      this.bind(workerId, session); this.changed(); return clone(slot);
    } catch (error) {
      if (session) await session.killAndWait();
      slot.lifecycle = 'failed'; slot.failure = error.message;
      if (error.startupFailure) slot.startupFailure = clone(error.startupFailure);
      this.changed(); throw error;
    }
  }
  acquire(workerId, assignmentId) {
    this.assertAccepting(); const entry = this.entries.get(workerId);
    if (!entry || !entry.session || entry.slot.lifecycle !== 'idle' || entry.slot.currentAssignment || entry.session.pending) throw fail('worker_busy', 'Worker 尚未空闲或已有活动任务');
    if (typeof assignmentId !== 'string' || !assignmentId) throw new Error('任务身份不可缺失');
    entry.slot.currentAssignment = assignmentId; entry.slot.lifecycle = 'busy'; this.changed(); return entry.session;
  }
  release(workerId, assignmentId) {
    const entry = this.entries.get(workerId);
    if (!entry || !assignmentId || entry.slot.currentAssignment !== assignmentId) return false;
    entry.slot.currentAssignment = null; entry.slot.lifecycle = entry.session?.state === 'exited' ? 'exited' : 'idle'; this.changed(); return true;
  }
  retire(workerId) { return this.enqueue(async () => {
    this.assertAccepting(); if (workerId === 'worker-1') throw fail('primary_worker_retained', 'W1 始终保留，不能作为收束席位关闭');
    const entry = this.entries.get(workerId); if (!entry) throw new Error('没有该 Worker');
    if (entry.slot.currentAssignment || entry.session?.pending) throw fail('worker_busy', 'Worker 有活动任务，不能收束');
    if (entry.slot.lifecycle === 'retired') return false;
    entry.slot.lifecycle = 'closing'; this.changed();
    if (entry.session) await entry.session.killAndWait();
    entry.slot.lifecycle = 'retired'; entry.slot.retiredAt = new Date().toISOString(); entry.detach?.(); this.changed(); return true;
  }); }
  // A new run on terminals that stayed open: the extra seats earlier runs closed are not part of it (its state and reports
  // list only its own). Numbers go on, so one id never names two different terminals in the same window.
  forgetEnded() {
    const removed = [];
    for (const [workerId, entry] of this.entries) if (workerId !== 'worker-1' && ['retired', 'failed', 'exited'].includes(entry.slot.lifecycle)) {
      entry.detach?.(); this.entries.delete(workerId); removed.push(workerId);
    }
    if (removed.length) this.changed();
    return removed;
  }
  stopAccepting() { this.stopped = true; this.abort.abort(); }
  async settled() { await this.tail; }
  detach() { for (const entry of this.entries.values()) entry.detach?.(); }
}
module.exports = { WorkerRegistry, normalizeTeam };
