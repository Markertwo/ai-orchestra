'use strict';
// The exploration mode's ledger and its loop guards (see shared/modes.js).
//
// In explore mode the lead names, for every task it delegates, the hypothesis that task tests and what the previous result taught.
// The app keeps those as a ledger, shows it back to the lead every round (a lead whose context was compacted still has it), and
// judges two things from it without trusting the lead's opinion of its own progress:
//   - a hypothesis that is (nearly) one already tested is a loop, not an experiment;
//   - a round whose `learned` is empty or repeats the previous one taught nothing.
// Either counts as a round without progress, so the no-progress limit of the run stops a search that goes in circles.
// One exception, bounded: an experiment that never actually ran (a real run: the worker refused the path it was given) may be sent
// again once, with `retry: true`; that round still counts as no progress, and a second retry is a repeat.

const SAME = 0.5;                     // similarity at or above which two texts say the same thing (reworded: 0.54-1; a different idea: 0.2-0.36)
// "nothing" itself, not a negative result: 没有发现内存泄漏 (no leak found) and 无法复现 (cannot reproduce) are facts learned.
const NOTHING = /^(?:(?:nothing(?: new)?|none|n\/?a|no new \w+)[.!]?$|-+$|(?:无|没有|暂无|尚无)(?:新的?(?:发现|信息|结论|进展)?|收获|进展)?[。.!！]?$|没学到)/i;
const clean = (s, max) => (typeof s === 'string' ? s.replace(/[\x00-\x1f]/g, ' ').replace(/\s+/g, ' ').trim().slice(0, max) : '');

// Latin words without filler words or a plural "s", and CJK characters alone and in pairs: enough to tell "the same idea reworded"
// from a new one, in both languages.
const FILLER = new Set(['the', 'an', 'is', 'are', 'was', 'be', 'to', 'of', 'in', 'on', 'as', 'it', 'its', 'and', 'or', 'that', 'this', 'by', 'for', 'with', 'at']);
const CJK_FILLER = new Set([...'的是了一个在和也就都而及与着']);
function tokens(text) {
  const out = new Set();
  const s = String(text || '').toLowerCase();
  for (let w of s.match(/[a-z0-9_]{2,}/g) || []) {
    if (FILLER.has(w)) continue;
    if (w.length > 3 && w.endsWith('s') && !w.endsWith('ss')) w = w.slice(0, -1);
    out.add(w);
  }
  for (const run of s.match(/[㐀-鿿]+/g) || []) {
    const chars = [...run].filter((ch) => !CJK_FILLER.has(ch));
    for (let i = 0; i < chars.length; i++) { out.add(chars[i]); if (i + 1 < chars.length) out.add(chars[i] + chars[i + 1]); }
  }
  return out;
}

function similarity(a, b) {
  const x = tokens(a);
  const y = tokens(b);
  if (!x.size || !y.size) return 0;
  let both = 0;
  for (const t of x) if (y.has(t)) both++;
  return both / (x.size + y.size - both);
}

// The lead's `explore` field, cleaned: { charter: { question, success, stop }, hypothesis, learned }. Anything malformed is dropped,
// never a reason to reject the decision.
function normalizeExplore(value) {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return null;
  const c = value.charter && typeof value.charter === 'object' && !Array.isArray(value.charter) ? value.charter : null;
  const charter = c ? { question: clean(c.question, 600), success: clean(c.success, 600), stop: clean(c.stop, 600) } : null;
  const out = { hypothesis: clean(value.hypothesis, 600), learned: clean(value.learned, 1000) };
  if (charter && (charter.question || charter.success || charter.stop)) out.charter = charter;
  if (value.retry === true) out.retry = true;
  return out.hypothesis || out.learned || out.charter ? out : null;
}

// A new decision's place in the ledger. `ledger`: [{ round, hypothesis, result }] of earlier rounds; the lead's `learned` is the
// result of the latest of them (filled in here), its `hypothesis` what the task it delegates now tests. Returns whether the new
// hypothesis repeats one already tested (it is then not added: the task is sent back, see conductor), whether it is the one
// allowed retry of an experiment that did not run (`retryOf`: that earlier entry), and whether the result it reports taught nothing new.
function recordRound(ledger, explore, round) {
  const hypothesis = (explore && explore.hypothesis) || '';
  const learned = (explore && explore.learned) || '';
  const prev = ledger[ledger.length - 1] || null;
  const known = ledger.some((e) => e !== prev && e.result && similarity(e.result, learned) >= SAME);
  const learnedNothing = Boolean(prev) && (!learned || NOTHING.test(learned) || known);
  if (prev && learned && !prev.result) prev.result = learned;
  let repeatOf = null;
  if (hypothesis) for (const e of ledger) if (e.hypothesis && similarity(e.hypothesis, hypothesis) >= SAME) { repeatOf = e; break; }
  let retryOf = null;
  if (repeatOf && explore.retry === true && !repeatOf.retried) { repeatOf.retried = true; retryOf = repeatOf; repeatOf = null; }
  if (hypothesis && !repeatOf) ledger.push({ round, hypothesis, result: '', ...(retryOf ? { retryOf: retryOf.round } : {}) });
  return { repeatOf, retryOf, learnedNothing };
}

// An experiment that was never sent (the App could not prepare its batch, the person sent the task back) is taken out of the
// ledger again, so the Lead proposing it once more is not a repeat.
function forgetUnsent(ledger, round) {
  const last = ledger[ledger.length - 1];
  if (!last || last.round !== round || last.result) return;
  ledger.pop();
  if (last.retryOf) { const original = ledger.find((e) => e.round === last.retryOf); if (original) original.retried = false; }
}

// The ledger as the lead reads it (the charter first, then the most recent experiments).
function ledgerText(charter, ledger, max = 12) {
  const lines = [];
  if (charter) {
    if (charter.question) lines.push(`Question: ${charter.question}`);
    if (charter.success) lines.push(`Answered when: ${charter.success}`);
    if (charter.stop) lines.push(`Stop when: ${charter.stop}`);
  }
  const shown = ledger.slice(-max);
  if (ledger.length > shown.length) lines.push(`(${ledger.length - shown.length} earlier experiment(s) not shown)`);
  for (const e of shown) lines.push(`- Round ${e.round}${e.retryOf ? ` (round ${e.retryOf} again)` : ''}: "${e.hypothesis}" -> ${e.result || '(result not reported yet)'}`);
  return lines.join('\n');
}

module.exports = { similarity, normalizeExplore, recordRound, forgetUnsent, ledgerText, SAME };
