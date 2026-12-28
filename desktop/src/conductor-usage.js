'use strict';
// Extracted Conductor usage responsibilities. Method bodies are
// byte-identical to the frozen pre-refactor class; the coordinator supplies its
// existing lexical dependencies after preserving their original import order.
module.exports = ({ reportUsage, emptyUsage, asUsage, addUsage, subUsage, isoWithOffset, status }) => ({

  // ---- token use and budget ------------------------------------------------------------------
  registerWorkerUsage(workerId, session) {
    const key = workerId === 'worker-1' ? 'worker' : workerId;
    if (!this.usageSeen[key]) { const u = session.usage || {}; this.usageSeen[key] = { last: u.fresh || 0, lastCost: u.cost || 0, lastDetail: asUsage(u.detail), initialSequence: u.sequence || 0 }; }
    this.accountingSessions.set(key, session);
    (this.st.workerUsage ||= {})[workerId] ||= { tokens: 0, cost: 0, measured: false, submitted: false, detail: emptyUsage(), source: null };
  },

  batchNativeWait(key, on, workerId) {
    if (on === this.batchWaits.has(key)) return;
    if (on) {
      if (!this.batchWaits.size && this.model.state !== 'PAUSED') { this.pauseFor('waiting_person'); this.batchPauseOwned = true; }
      this.batchWaits.add(key);
    } else {
      this.batchWaits.delete(key);
      if (!this.batchWaits.size && this.batchPauseOwned) { if (this.model.state === 'PAUSED' && this.model.m.pauseReason === 'waiting_person') this.unpause(); this.batchPauseOwned = false; }
    }
    this.emitEvent('terminal_attention', { role: 'worker', worker_id: workerId, on, automaticInputHeld: this.batchWaits.size > 0 }); this.saveState();
  },

  // Each agent reports its own cumulative usage (Claude: transcript, Codex: session log); this run's share is what it grew by
  // since the run (or the resumed run) began. Codex's figure can land a moment after the turn ends, so wait briefly for it.
  // The cost is the same usage at the API's public prices (pricing.js): watched, never limited.
  initUsage() {
    this.st.usageMeasured ||= { lead: this.st.tokens.lead > 0, worker: this.st.tokens.worker > 0 };
    for (const role of ['lead', 'worker']) {
      const u = this.sessions[role].usage || {};
      this.usageSeen[role] = { last: u.fresh || 0, lastCost: u.cost || 0, lastDetail: asUsage(u.detail), initialSequence: u.sequence || 0 };
    }
  },


  async account(role, { final = false, session = null, usageKey = role, workerId = null } = {}) {
    const s = session || this.sessions[role];
    if (role === 'worker' && s === this.sessions.worker && this.st.workerUsage?.['worker-1']) workerId ||= 'worker-1';
    const seen = this.usageSeen[usageKey];
    // (only an agent that has reported usage before is waited for: a stand-in or an old version never will)
    for (let i = 0; i < 6 && s.usage && s.usage.fresh > 0 && s.usage.fresh === seen.last; i++) await new Promise((r) => setTimeout(r, 100));
    if (this.nativeUsageMeasured(role, s, usageKey)) {
      this.st.usageMeasured[role] = true;
      (this.st.usageFields ||= {})[role] = s.usage.availableFields;
      (this.st.usageSources ||= {})[role] = { kind: s.usage.source || 'native-usage', cliVersion: s.usage.cliVersion || s.launch?.cli?.version || null, sequence: s.usage.sequence ?? null, capturedAt: new Date().toISOString() };
    }
    const now = (s.usage && s.usage.fresh) || 0;
    const delta = Math.max(0, now - seen.last);
    seen.last = now;
    this.st.tokens[role] += delta;
    const nowCost = (s.usage && s.usage.cost) || 0;
    const costDelta = Math.max(0, nowCost - (seen.lastCost || 0));
    seen.lastCost = nowCost;
    this.st.cost[role] += costDelta;
    const nowDetail = asUsage(s.usage && s.usage.detail);
    this.st.detail[role] = addUsage(this.st.detail[role], subUsage(nowDetail, seen.lastDetail));
    if (workerId && this.st.workerUsage?.[workerId]) {
      const seat = this.st.workerUsage[workerId]; seat.tokens += delta; seat.cost += costDelta;
      seat.measured ||= this.nativeUsageMeasured(role, s, usageKey); seat.detail = addUsage(seat.detail, subUsage(nowDetail, seen.lastDetail)); seat.source = s.usage?.source || null;
    }
    seen.lastDetail = nowDetail;
    if (s.usage && s.usage.unpriced) this.unpriced[role] = true;
    this.st.usageUnpriced = { ...this.unpriced };
    const total = this.st.tokens.lead + this.st.tokens.worker;
    const published = this.publishedUsage();
    if (!final || delta > 0) {
      this.emitEvent('usage', {
        role, ...(workerId ? { worker_id: workerId } : {}), turn_tokens: published.measured[role] ? delta : null, total_tokens: published.tokens[role], run_tokens: Object.values(published.tokens).every(Number.isFinite) ? total : null, quota: s.quota || null,
        turn_cost: published.cost[role] === null ? null : costDelta, total_cost: published.cost[role], run_cost: Object.values(published.cost).every(Number.isFinite) ? this.st.cost.lead + this.st.cost.worker : null,
        costs: published.cost, unpriced: this.unpriced[role], details: published.detail, usage_measured: published.measured, usage_sources: published.sources,
      });
    }
    this.softWarning(total);
  },


  // Each role's cost in this run including what the turn in progress has used so far (USD), and the two together.
  nativeUsageMeasured(role, session = null, usageKey = role) {
    const u = (session || this.sessions[role])?.usage, seen = this.usageSeen[usageKey];
    return u?.measured !== false && Number.isFinite(u?.fresh) && (!Number.isFinite(u.sequence) || u.sequence > (seen?.initialSequence || 0));
  },

  publishedUsage(live = false) {
    const measured = {}, tokens = {}, fields = {}, sources = {};
    for (const role of ['lead', 'worker']) {
      const u = this.sessions[role]?.usage || {}, seen = this.usageSeen[role];
      measured[role] = Boolean(this.st.usageMeasured?.[role] || (live && this.nativeUsageMeasured(role)));
      tokens[role] = this.st.tokens[role] + (live ? Math.max(0, (u.fresh || 0) - (seen?.last || 0)) : 0);
      fields[role] = live ? (u.availableFields || this.st.usageFields?.[role]) : this.st.usageFields?.[role];
      sources[role] = this.st.usageSources?.[role] || null;
    }
    for (const [key, s] of this.accountingSessions) if (key !== 'worker') {
      tokens.worker += live ? Math.max(0, (s.usage?.fresh || 0) - (this.usageSeen[key]?.last || 0)) : 0;
    }
    const seats = Object.entries(this.st.workerUsage || {});
    const seatKey = id => id === 'worker-1' ? 'worker' : id;
    // while a turn runs, any Worker seat that reports native usage makes the Worker figures live (W1 may not have run yet)
    if (live && !measured.worker) measured.worker = seats.some(([id]) => this.nativeUsageMeasured('worker', this.accountingSessions.get(seatKey(id)), seatKey(id)));
    // a seat that was never sent a message used nothing; one that was sent something and reported nothing stays unknown
    const used = seats.filter(([, u]) => u.submitted !== false);
    if (used.length) measured.worker &&= used.every(([id, u]) => u.measured || (live && this.nativeUsageMeasured('worker', this.accountingSessions.get(seatKey(id)), seatKey(id))));
    // likewise a Lead that was never sent a message in this run (fast mode accepted by the App) used nothing: $0, not unknown
    if (!measured.lead && !this.st.metrics?.turns?.lead?.calls && !this.st.tokens.lead) measured.lead = true;
    return reportUsage({ tokens, measured, cost: live ? this.liveCosts() : this.st.cost, detail: live ? this.liveDetails() : this.details(), fields, sources, unpriced: { ...this.unpriced } });
  },


  liveCosts() {
    const out = {};
    for (const role of ['lead', 'worker']) {
      const s = this.sessions[role];
      const seen = this.usageSeen[role];
      out[role] = this.st.cost[role] + (seen ? Math.max(0, ((s && s.usage && s.usage.cost) || 0) - (seen.lastCost || 0)) : 0);
    }
    for (const [key, s] of this.accountingSessions) if (key !== 'worker') out.worker += Math.max(0, (s.usage?.cost || 0) - (this.usageSeen[key]?.lastCost || 0));
    return out;
  },


  liveCost() { const c = this.liveCosts(); return c.lead + c.worker; },


  // Each role's tokens and cost in this run split into billed parts (usage.js), with or without the turn in progress.
  // `partial`: the run began under a version that did not record the split, so its earlier part is only in the totals.
  details() { return { lead: this.st.detail.lead, worker: this.st.detail.worker, partial: Boolean(this.st.detail.partial) }; },

  liveDetails() {
    const out = this.details();
    for (const role of ['lead', 'worker']) {
      const s = this.sessions[role];
      const seen = this.usageSeen[role];
      if (seen && s && s.usage) out[role] = addUsage(out[role], subUsage(s.usage.detail, seen.lastDetail));
    }
    for (const [key, s] of this.accountingSessions) if (key !== 'worker' && s.usage) out.worker = addUsage(out.worker, subUsage(s.usage.detail, this.usageSeen[key]?.lastDetail));
    return out;
  },


  // While a turn runs, the window's figures move with it (at most every 2 s). Not written to the log: the turn's `usage` event is.
  reportLive() {
    const now = Date.now();
    if (now - this.liveAt < 2000) return;
    this.liveAt = now;
    const usage = this.publishedUsage(true);
    this.emit('event', { v: 1, type: 'usage_live', ts: isoWithOffset(), live: true, run_tokens: Object.values(usage.tokens).every(Number.isFinite) ? this.liveTokens() : null, run_cost: Object.values(usage.cost).every(Number.isFinite) ? usage.cost.lead + usage.cost.worker : null, costs: usage.cost, details: usage.detail, usage_measured: usage.measured, unpriced: this.unpriced.lead || this.unpriced.worker });
  },


  // Tokens of the run including what the turn in progress has used so far.
  liveTokens() {
    let t = 0;
    for (const role of ['lead', 'worker']) {
      const s = this.sessions[role];
      t += this.st.tokens[role] + Math.max(0, ((s.usage && s.usage.fresh) || 0) - ((this.usageSeen[role] && this.usageSeen[role].last) || 0));
    }
    for (const [key, s] of this.accountingSessions) if (key !== 'worker') t += Math.max(0, (s.usage?.fresh || 0) - (this.usageSeen[key]?.last || 0));
    return t;
  },


  softWarning(total) {
    if (this.maxTokens > 0 && !this.softWarned && total >= this.maxTokens * 0.8 && total < this.maxTokens) {
      this.softWarned = true;
      this.emitEvent('notice', { level: 'warn', code: 'budget_soft', message: `${total} of ${this.maxTokens} tokens used (80%)` });
    }
  },


  // Called whenever an agent reports usage DURING its turn: the budget is enforced while the turn runs, not only after it.
  watchBudget(role) {
    if (!this.maxTokens || this.budgetHit) return;
    const live = this.liveTokens();
    this.softWarning(live);
    if (live >= this.maxTokens) {
      this.budgetHit = true;
      this.emitEvent('notice', { level: 'warn', code: 'budget_hard', message: `${live} of ${this.maxTokens} tokens used: the ${role}'s turn is interrupted` });
      for (const s of new Set([...Object.values(this.sessions), ...this.accountingSessions.values()])) if (s.pending) s.abortTurn();
      if (this.batchInFlight) this.ac.abort();
    }
  },


  budgetExceeded() { return this.maxTokens > 0 && this.st.tokens.lead + this.st.tokens.worker >= this.maxTokens; },

  budgetOutcome() { return { status: 'budget', text: `token budget reached (${this.st.tokens.lead + this.st.tokens.worker} of ${this.maxTokens})` }; },
});
