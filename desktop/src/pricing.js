'use strict';
// What the tokens an agent used would cost at the providers' public API prices (USD per million tokens). Monitoring only: nothing
// is limited by it. Both programs are usually run on a subscription, so this is "what the same work would cost through the API".
//
// Prices checked 2026-10-18 against
//   Anthropic: the Claude API pricing (cache writes 1.25x input for the 5-minute TTL, 2x for 1 hour; cache reads per model)
//   OpenAI:    developers.openai.com/api/docs/pricing (standard tier; "Fast mode" 2x; prompts over 272K tokens: input 2x, output 1.5x)
//   Google:    aistudio.google.com/docs/pricing (Gemini API paid tier, standard; checked 2026-11-07, see GEMINI)
// A model that is not in the table has no price (null): the window says "price unknown" instead of guessing.

const CHECKED = '2026-10-18';

// in / out / cacheRead / cacheWrite5m / cacheWrite1h; `fast`: the multiplier of fast mode on models that have it
const claude = (input, output, readFactor = 0.1, fast = 0) => ({ in: input, out: output, read: input * readFactor, write5m: input * 1.25, write1h: input * 2, fast });
const CLAUDE = [
  ['claude-fable-5-1', claude(10, 50, 0.025)],
  ['claude-mythos-5-1', claude(10, 50, 0.025)],
  ['claude-fable-5', claude(10, 50)],
  ['claude-opus-5-5', claude(4, 20, 0.05, 2)],
  ['claude-opus-5', claude(5, 25, 0.1, 2)],
  ['claude-opus-4-8', claude(5, 25, 0.1, 2)],
  ['claude-opus-4-7', claude(5, 25)],
  ['claude-opus-4-6', claude(5, 25)],
  ['claude-sonnet-5-5', claude(2, 10)],
  ['claude-sonnet-5', claude(2, 10)],
  ['claude-sonnet-4-6', claude(3, 15)],
  ['claude-haiku-5-5', { ...claude(0.1, 0.5), long: { above: 100000, rate: claude(0.5, 2.5) } }],
  ['claude-haiku-4-5', claude(1, 5)],
];

const openai = (input, cached, output) => ({ in: input, read: cached, out: output, fast: 2, long: { above: 272000, inFactor: 2, outFactor: 1.5 } });
const OPENAI = [
  ['gpt-6-astra', openai(10, 1, 50)],
  ['gpt-6.1-sol', openai(2, 0.1, 10)],
  ['gpt-6.1-terra', openai(1, 0.05, 5)],                                          // added from the same page on 2026-10-27
  ['gpt-6-sol', openai(2, 0.2, 10)],
  ['gpt-6-luna', openai(0.1, 0.01, 0.5)],
  ['gpt-5.6-sol', openai(4, 0.4, 20)],
  ['gpt-5.6-terra', openai(2, 0.2, 12)],
  ['gpt-5.6-luna', openai(0.2, 0.02, 1.2)],
  ['gpt-5.3-codex', { in: 1.75, read: 0.175, out: 14, fast: 0 }],
];

// Longest name first, so "claude-opus-5-5" is never priced as "claude-opus-5". A dated id ("claude-haiku-4-5-20251001") or a
// provider prefix ("anthropic.claude-...") still finds its row.
const byLength = (rows) => [...rows].sort((a, b) => b[0].length - a[0].length);
const CLAUDE_ROWS = byLength(CLAUDE);
const OPENAI_ROWS = byLength(OPENAI);

function priceOf(engine, model) {
  const m = String(model || '').toLowerCase();
  if (!m) return null;
  const rows = engine === 'codex' ? OPENAI_ROWS : CLAUDE_ROWS;
  for (const [name, p] of rows) {
    const at = m.indexOf(name);
    if (at < 0) continue;
    const after = m.charAt(at + name.length);
    if (!after || after === '-' || after === '@' || after === '[') return p;      // "...-20251001", "@2025...", "[1m]"; never "claude-opus-5-5" for "claude-opus-5"
  }
  return null;
}

// One Claude API message (its `usage` as the transcript records it) in USD per billed part ({ input, cacheRead, cacheWrite, output },
// see usage.js), or null when the model has no price.
function claudeMessageParts(model, u) {
  const base = priceOf('claude', model);
  if (!base || !u) return null;
  const input = u.input_tokens || 0;
  const read = u.cache_read_input_tokens || 0;
  const written = u.cache_creation_input_tokens || 0;
  const c = u.cache_creation || {};
  const w1h = Math.min(written, c.ephemeral_1h_input_tokens || 0);
  const w5m = written - w1h;
  const prompt = input + read + written;
  const p = base.long && prompt > base.long.above ? base.long.rate : base;
  const f = (u.speed === 'fast' && base.fast ? base.fast : 1) / 1e6;
  return { input: f * input * p.in, cacheRead: f * read * p.read, cacheWrite: f * (w5m * p.write5m + w1h * p.write1h), output: f * (u.output_tokens || 0) * p.out };
}

const sumParts = (p) => p.input + p.cacheRead + p.cacheWrite + p.output;

// The same message in USD, or null.
function claudeMessageCost(model, u) {
  const parts = claudeMessageParts(model, u);
  return parts ? sumParts(parts) : null;
}

// Codex: a step of cumulative usage (input includes the cached part) in USD per billed part, or null. `promptTokens` is the size
// of the request that produced it (long prompts cost more), `fast` whether the session runs in the priority tier.
function codexCostParts(model, { input = 0, cached = 0, output = 0 }, { promptTokens = 0, fast = false } = {}) {
  const p = priceOf('codex', model);
  if (!p) return null;
  const long = p.long && promptTokens > p.long.above;
  const inF = long ? p.long.inFactor : 1;
  const outF = long ? p.long.outFactor : 1;
  const f = (fast && p.fast ? p.fast : 1) / 1e6;
  return { input: f * Math.max(0, input - cached) * p.in * inF, cacheRead: f * cached * p.read * inF, cacheWrite: 0, output: f * output * p.out * outF };
}

// The same step in USD, or null.
function codexCost(model, step, opts) {
  const parts = codexCostParts(model, step, opts);
  return parts ? sumParts(parts) : null;
}

// Gemini API, paid tier, standard (aistudio.google.com/docs/pricing, checked 2026-11-07): in / out (thinking included) / cached
// input read. Google announces increases with their date on the same page (`rises`); `long`: the rate for prompts above `above`.
const GEMINI = [
  ['gemini-4-argon', { in: 2, out: 10, read: 0.1, rises: { at: '2026-12-01', in: 4, out: 20, read: 0.2 } }],
  ['gemini-3.8-flash', { in: 0.75, out: 3.75, read: 0.075, rises: { at: '2027-01-01', in: 1.5, out: 7.5, read: 0.15 } }],
  ['gemini-3.6-flash', { in: 0.75, out: 3.75, read: 0.075, rises: { at: '2027-01-01', in: 1.5, out: 7.5, read: 0.15 } }],
  ['gemini-3.5-flash-lite', { in: 0.3, out: 2.5, read: 0.03 }],
  ['gemini-3.1-pro-preview', { in: 2, out: 12, read: 0.2, long: { above: 200000, in: 4, out: 18, read: 0.4 } }],
  ['gemini-3.1-flash-lite', { in: 0.25, out: 1.5, read: 0.025 }],
  ['gemini-3-flash-preview', { in: 0.5, out: 3, read: 0.05 }],
  ['gemini-2.5-pro', { in: 1.25, out: 10, read: 0.125, long: { above: 200000, in: 2.5, out: 15, read: 0.25 } }],
  ['gemini-2.5-flash', { in: 0.3, out: 2.5, read: 0.03 }],
  ['gemini-2.5-flash-lite', { in: 0.1, out: 0.4, read: 0.01 }],
];
const GEMINI_ROWS = byLength(GEMINI);

// The Gemini rate that applies to one call: the row of the model (agy ids carry the effort tier, "gemini-3.8-flash-high"), the
// announced rate once its date has come, the long-prompt rate above its threshold. null when the model is not in the table.
function geminiRate(model, { promptTokens = 0, at = Date.now() } = {}) {
  const m = String(model || '').toLowerCase();
  for (const [name, row] of GEMINI_ROWS) {
    const i = m.indexOf(name);
    // only an effort tier or a dated version may follow ("gemini-3.8-flash-lite" is another model, not a tier of 3.8 Flash)
    if (i < 0 || !/^(?:-(?:low|medium|high|xhigh|max|\d{3,}[\w.-]*))*$/.test(m.slice(i + name.length))) continue;
    const base = row.rises && at >= Date.parse(`${row.rises.at}T00:00:00Z`) ? row.rises : row;
    return row.long && promptTokens > row.long.above ? row.long : base;
  }
  return null;
}

// Antigravity CLI: one model call as its transcript records it, in USD per billed part, or null. agy serves several providers'
// models: its Claude models are priced from the Claude table, its Gemini models from the Gemini table; others (GPT-OSS) stay
// unpriced and the window says "price unknown" rather than guessing.
// `input` includes the cached part (Gemini's prompt count does; when a transcript reports more cached than input, it is added).
function agyCostParts(model, { input = 0, cacheRead = 0, output = 0, thinking = 0 }, { at = Date.now() } = {}) {
  const name = String(model || '');
  const p = /^claude-/i.test(name) ? priceOf('claude', name) : /^gemini-/i.test(name) ? geminiRate(name, { promptTokens: Math.max(input, cacheRead), at }) : null;
  if (!p) return null;
  const fresh = cacheRead > input ? input : Math.max(0, input - cacheRead);
  return { input: fresh * p.in / 1e6, cacheRead: cacheRead * p.read / 1e6, cacheWrite: 0, output: (output + thinking) * p.out / 1e6 };
}

// "$0.042", "$1.37", "$12.4": short, and never "$0.00" for a cost that is not zero
function formatUsd(n) {
  if (n === null || n === undefined || !Number.isFinite(n)) return '—';
  if (n === 0) return '$0';
  if (n < 0.01) return '<$0.01';
  if (n < 10) return '$' + n.toFixed(2);
  if (n < 1000) return '$' + n.toFixed(1);
  return '$' + Math.round(n).toLocaleString('en-US');
}

module.exports = { CHECKED, priceOf, claudeMessageParts, claudeMessageCost, codexCostParts, codexCost, geminiRate, agyCostParts, formatUsd };
