'use strict';
// A role's token use split the way the API bills it, each part with what it cost at API prices (`usd`, see pricing.js):
//   input      prompt tokens that were not in the cache (full price)
//   cacheRead  prompt tokens served from the cache (cache hits, a fraction of the price)
//   cacheWrite prompt tokens written to the cache (Claude only; above the input price)
//   output     generated tokens; `reasoning` is the part of them that was thinking (Codex reports it, Claude does not)
// Figures are cumulative; what a run or a turn used is the difference of two of them.
const PARTS = ['input', 'cacheRead', 'cacheWrite', 'output'];
const COUNTS = [...PARTS, 'reasoning'];

function emptyUsage() {
  return { input: 0, cacheRead: 0, cacheWrite: 0, output: 0, reasoning: 0, usd: { input: 0, cacheRead: 0, cacheWrite: 0, output: 0 } };
}

// Any object (saved by an older version, sent over IPC, missing) as a well-formed usage.
function asUsage(x) {
  const out = emptyUsage();
  if (!x || typeof x !== 'object') return out;
  for (const k of COUNTS) out[k] = Number(x[k]) || 0;
  for (const k of PARTS) out.usd[k] = Number(x.usd && x.usd[k]) || 0;
  return out;
}

function combine(a, b, sign) {
  const x = asUsage(a);
  const y = asUsage(b);
  const out = emptyUsage();
  for (const k of COUNTS) out[k] = Math.max(0, x[k] + sign * y[k]);
  for (const k of PARTS) out.usd[k] = Math.max(0, x.usd[k] + sign * y.usd[k]);
  return out;
}
const addUsage = (a, b) => combine(a, b, 1);
// (never negative: a count that went down — a session that was replaced — is not a refund)
const subUsage = (a, b) => combine(a, b, -1);

module.exports = { PARTS, emptyUsage, asUsage, addUsage, subUsage };
