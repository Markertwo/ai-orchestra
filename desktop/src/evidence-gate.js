'use strict';
// Evidence the lead can cite, and the gate a "finish: succeeded" must pass (PRD §13).
//
// Every fact the app measured and showed the lead gets an id: ev-check-N (a check the app ran), ev-diff-N (a round's commit, with the
// content hash of each file it touched), ev-lead-N (the tools the lead itself called in its review turn, as the app observed them),
// ev-report-N (the worker's report: an index, producer "worker", never enough on its own). A requirement is "verified" only when the
// lead judged it met AND cited at least one fact produced by the app (or its own observed tool use) that still matches the delivered
// tree: a check run on the current HEAD, a diff whose files are unchanged since, or tool calls made on the current HEAD.
//
// finish: succeeded settles as SUCCEEDED only if every active required requirement is met (with such evidence) or waived by the
// person, and the person's own checks last passed on the current tree. Otherwise PARTIAL (something required is not met) or
// UNVERIFIED (all claimed, not all shown).
const pad = (n) => String(n).padStart(3, '0');

function createIndex() { return { next: { check: 1, diff: 1, lead: 1, report: 1, artifact: 1 }, items: {} }; }

class EvidenceIndex {
  constructor(state) { this.s = state || createIndex(); this.s.next ||= { check: 1, diff: 1, lead: 1, report: 1 }; this.s.items ||= {}; }
  get state() { return this.s; }

  add(kind, producer, fields) {
    this.s.next[kind] ||= 1;
    const id = `ev-${kind}-${this.s.next[kind]++}`;
    this.s.items[id] = { id, kind, producer, at: new Date().toISOString(), ...fields };
    const ids = Object.keys(this.s.items);
    if (ids.length > 2000) delete this.s.items[ids[0]];
    return id;
  }
  get(id) { return this.s.items[id] || null; }

  // a check run by the app: { phase, round, status: pass|fail|na, head, treeClean, checks: [{name, status}], attachment }
  check(fields) { return this.add('check', 'app', fields); }
  // a round's commit: { round, sha, head, files: { path: blobHash | null (deleted) } }
  diff(fields) { return this.add('diff', 'app', fields); }
  artifact(fields) { return this.add('artifact', 'app', fields); }
  // the lead's own observed tool calls in one turn: { turn, head, steps: [...] }
  lead(fields) { return this.add('lead', 'app_observed_lead', fields); }
  // the worker's report (an index only)
  report(fields) { return this.add('report', 'worker', fields); }
}

// tree: { head, files(path) -> blob hash | null }. Whether one piece of evidence still describes the delivered tree.
function bound(ev, tree) {
  if (!ev) return false;
  if (ev.delivery === false) return false; // a measured isolated candidate has not been delivered by merely existing
  if (ev.kind === 'check' || ev.kind === 'lead') {
    if (ev.snapshotFingerprint || tree.fingerprint) return ev.head === tree.head && Boolean(ev.snapshotFingerprint) && ev.snapshotFingerprint === tree.fingerprint;
    return ev.head === tree.head && (ev.kind !== 'check' || ev.treeClean !== false);
  }
  if (ev.kind === 'diff' || ev.kind === 'artifact') return Object.entries(ev.files || {}).every(([p, h]) => tree.blob(p) === h) && Object.keys(ev.files || {}).length > 0;
  return false;
}

// results: the latest review result per requirement { R-001: { status, evidenceRefs, basis, waiverMessageId? } }
// requiredChecks: the person's own checks (null when they set none): { last: { status, head } | null }
function gate({ ledger, results, index, tree, personChecks = null }) {
  const gaps = [];
  let unmet = 0;
  for (const r of ledger.required()) {
    const x = results[r.requirementId];
    if (!x) { gaps.push({ requirementId: r.requirementId, problem: 'not reviewed: no met / not_met judgement was given' }); unmet++; continue; }
    // judged before the requirement last changed (the person edited or restored it): it has to be judged again
    if (x.requirementRevision !== undefined && r.revision !== undefined && x.requirementRevision !== r.revision) { gaps.push({ requirementId: r.requirementId, problem: 'changed after it was judged: the current text has not been reviewed' }); unmet++; continue; }
    if (x.status === 'waived') continue;
    if (x.status !== 'met') { gaps.push({ requirementId: r.requirementId, problem: `judged ${x.status}` }); unmet++; continue; }
    const cited = (x.evidenceRefs || []).map((id) => [id, index.get(id)]);
    const unknown = cited.filter(([, ev]) => !ev).map(([id]) => id);
    const app = cited.filter(([, ev]) => ev && ev.producer !== 'worker');
    if (!app.length) {
      gaps.push({ requirementId: r.requirementId, problem: unknown.length ? `cites unknown evidence ${unknown.join(', ')}` : 'cites no fact measured by the app (only the worker\'s word, or nothing)' });
      continue;
    }
    if (!app.some(([, ev]) => bound(ev, tree))) gaps.push({ requirementId: r.requirementId, problem: `its evidence (${app.map(([id]) => id).join(', ')}) no longer matches the delivered files: later changes made it stale` });
  }
  if (personChecks) {
    const last = personChecks.last;
    if (!last) gaps.push({ requirementId: null, problem: 'the person\'s checks have not run on the delivered tree' });
    else if (last.status !== 'pass') gaps.push({ requirementId: null, problem: `the person's checks last ended ${last.status}` });
    else if (last.head !== tree.head || ((last.snapshotFingerprint || tree.fingerprint) && last.snapshotFingerprint !== tree.fingerprint)) gaps.push({ requirementId: null, problem: 'the person\'s checks last passed on an older tree or different file contents' });
  }
  const settle = !gaps.length ? 'SUCCEEDED' : unmet ? 'PARTIAL' : 'UNVERIFIED';
  return { pass: !gaps.length, settle, gaps };
}

module.exports = { EvidenceIndex, createIndex, gate, bound, pad };
