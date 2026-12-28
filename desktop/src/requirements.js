'use strict';
// The requirement ledger of a run (PRD §8). The whole check of "done" (§13) rests on it, so its ids come from the app:
//   - the lead lists the goal's requirements in its first decision (protocol v2 `requirements`); the app numbers them R-001, R-002…
//   - the person may add, edit, make optional or withdraw any of them at any time from the window (a trusted UI operation, id ui-…)
//   - the lead may add or reword later, and may only PROPOSE a withdrawal citing the person's own message (m-…), never on its own
//   - an id is never reused; a withdrawn requirement stays in the ledger with who withdrew it
// Every change is a new revision, logged with its source (lead decision, person message, UI operation).
const pad = (n) => String(n).padStart(3, '0');
const now = () => new Date().toISOString();

function createLedger() { return { revision: 0, nextId: 1, nextUiOp: 1, items: [], log: [] }; }

class RequirementLedger {
  constructor(state) { this.s = state || createLedger(); }

  get state() { return this.s; }
  get revision() { return this.s.revision; }
  ids() { return this.s.items.map((r) => r.requirementId); }
  get(id) { return this.s.items.find((r) => r.requirementId === id) || null; }
  active() { return this.s.items.filter((r) => r.status === 'active'); }
  required() { return this.active().filter((r) => r.kind === 'required'); }

  bump(entry) {
    this.s.revision += 1;
    this.s.log.push({ revision: this.s.revision, at: now(), ...entry });
    if (this.s.log.length > 500) this.s.log.splice(0, this.s.log.length - 500);
    return this.s.revision;
  }

  add({ text, kind = 'required', suggestedCheck = '', sourceMessageIds = [], source }) {
    const r = {
      requirementId: `R-${pad(this.s.nextId++)}`, text: String(text).trim().slice(0, 500), kind: kind === 'optional' ? 'optional' : 'required',
      suggestedCheck: String(suggestedCheck || '').slice(0, 500), sourceMessageIds: [...sourceMessageIds], status: 'active', revision: 0, createdBy: source, withdrawnBy: null, history: [],
    };
    this.s.items.push(r);
    r.revision = this.bump({ op: 'add', id: r.requirementId, by: source });
    return r;
  }

  // The lead's requirement changes from one decision (already validated by the gateway). Returns { refs: {ref: R-xxx}, changed }.
  applyLead(changes, { decisionId, round }) {
    const refs = {};
    let changed = 0;
    const source = { kind: 'lead', decisionId, round };
    for (const c of changes || []) {
      if (c.change === 'add') { refs[c.ref] = this.add({ ...c, source }).requirementId; changed++; continue; }
      const r = this.get(c.targetId);
      if (!r) continue;
      if (c.change === 'modify') {
        if (r.status !== 'active') continue;
        r.history.push({ text: r.text, kind: r.kind, revision: r.revision });
        r.text = c.text; r.kind = c.kind; r.suggestedCheck = c.suggestedCheck || r.suggestedCheck;
        r.sourceMessageIds = [...new Set([...r.sourceMessageIds, ...c.sourceMessageIds])];
        r.revision = this.bump({ op: 'modify', id: r.requirementId, by: source });
        changed++;
      } else if (c.change === 'withdraw_proposal' && r.status === 'active') {
        // the gateway only lets this through when it cites a message of the person (not the goal): their words drop it
        r.status = 'withdrawn';
        r.withdrawnBy = { kind: 'person_message', messageIds: c.sourceMessageIds, proposedBy: decisionId };
        r.revision = this.bump({ op: 'withdraw', id: r.requirementId, by: { ...source, messageIds: c.sourceMessageIds } });
        changed++;
      }
    }
    return { refs, changed };
  }

  // A change the person made in the window. op: { action: 'add'|'edit'|'withdraw'|'restore', id?, text?, kind? }
  applyUser(op) {
    const uiOpId = `ui-${pad(this.s.nextUiOp++)}`;
    const source = { kind: 'person_ui', uiOpId };
    if (op.action === 'add') {
      const text = String(op.text || '').trim();
      if (!text) throw new Error('需求内容不能为空');
      return { uiOpId, requirement: this.add({ text, kind: op.kind, sourceMessageIds: [], source }) };
    }
    const r = this.get(op.id);
    if (!r) throw new Error(`没有这条需求：${op.id}`);
    if (op.action === 'edit') {
      const text = op.text === undefined ? r.text : String(op.text).trim().slice(0, 500);
      if (!text) throw new Error('需求内容不能为空');
      r.history.push({ text: r.text, kind: r.kind, revision: r.revision });
      r.text = text;
      if (op.kind === 'required' || op.kind === 'optional') r.kind = op.kind;
    } else if (op.action === 'withdraw') {
      if (r.status === 'withdrawn') return { uiOpId, requirement: r };
      r.status = 'withdrawn';
      r.withdrawnBy = { kind: 'person_ui', uiOpId };
    } else if (op.action === 'restore') {
      r.status = 'active';
      r.withdrawnBy = null;
    } else throw new Error(`未知的需求操作：${op.action}`);
    r.revision = this.bump({ op: op.action, id: r.requirementId, by: source });
    return { uiOpId, requirement: r };
  }

  // What the lead is shown every turn: the ledger as it is now.
  text() {
    if (!this.s.items.length) return '(no requirements yet)';
    return this.s.items.map((r) => `- ${r.requirementId} [${r.kind}${r.status === 'withdrawn' ? ', WITHDRAWN by the person' : ''}] ${r.text}`).join('\n');
  }

  // For the window and the report.
  view() {
    return { revision: this.s.revision, items: this.s.items.map(({ requirementId, text, kind, status, suggestedCheck, sourceMessageIds, createdBy, withdrawnBy, revision }) => ({ requirementId, text, kind, status, suggestedCheck, sourceMessageIds, createdBy, withdrawnBy, revision })) };
  }
}

module.exports = { RequirementLedger, createLedger };
