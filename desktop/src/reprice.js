'use strict';
// A run whose Codex model had no price yet (pricing.js got the row later) recorded its tokens but no cost. When the model has a
// price now, the same requests are priced again from the session's own rollout, request by request, exactly as codex-rpc.js
// prices them live (long prompts and Fast included). The result is used only when the rollout's requests add up to exactly the
// tokens the run recorded for that role; anything else (rollout gone, several workers, a mismatch) stays unpriced.
const fs = require('node:fs');
const { priceOf, codexCostParts } = require('./pricing');
const { defaultHomes, codexSessionFile } = require('./agent-sessions');

const PARTS = ['input', 'cacheRead', 'cacheWrite', 'output'];
const MAX_ROLLOUT_BYTES = 256 * 1024 * 1024;

// The token_count events of a rollout, oldest first: { at (ms), total: { input, cached, output }, prompt }.
function tokenCounts(file) {
  const st = fs.statSync(file);
  if (st.size > MAX_ROLLOUT_BYTES) return null;
  const out = [];
  for (const line of fs.readFileSync(file, 'utf8').split('\n')) {
    if (!line.includes('"token_count"')) continue;
    let e;
    try { e = JSON.parse(line); } catch { continue; }
    const info = e?.payload?.type === 'token_count' ? e.payload.info : null;
    const t = info?.total_token_usage;
    if (!t) continue;
    out.push({ at: Date.parse(e.timestamp), total: { input: t.input_tokens || 0, cached: t.cached_input_tokens || 0, output: t.output_tokens || 0 }, prompt: info.last_token_usage?.input_tokens || 0 });
  }
  return out;
}

// { usd: { input, cacheRead, cacheWrite, output }, cost, file } for one role of one run, or null.
//   state      the run's saved state (agents, config.roles, usageUnpriced)
//   startedAt  when the run began (ms): its requests are the first ones after it
//   recorded   the role's recorded usage split ({ input (not cached), cacheRead, output })
function repriceCodexRole({ state, role, startedAt, recorded, homes = defaultHomes() }) {
  const settings = state?.config?.roles?.[role];
  const agent = state?.agents?.[role];
  if (!state?.usageUnpriced?.[role] || settings?.engine !== 'codex' || agent?.engine !== 'codex') return null;
  if (!priceOf('codex', settings.model) || !Number.isFinite(startedAt) || !recorded) return null;
  // the role's total includes extra Workers' own sessions: W1's rollout alone can never be it, and scanning on into later runs of
  // the same session could match it by chance, so such a run stays unpriced
  if (role === 'worker' && Object.entries(state.workerUsage || {}).some(([id, seat]) => id !== 'worker-1' && (seat?.submitted || seat?.tokens))) return null;
  const want = { input: (recorded.input || 0) + (recorded.cacheRead || 0), cached: recorded.cacheRead || 0, output: recorded.output || 0 };
  if (!want.input && !want.output) return null;
  let file, counts;
  try { file = codexSessionFile(homes, agent.id); counts = file && tokenCounts(file); } catch { return null; }
  if (!counts || !counts.length) return null;
  const first = counts.findIndex((c) => c.at >= startedAt);
  if (first < 0) return null;
  let prev = first > 0 ? counts[first - 1].total : { input: 0, cached: 0, output: 0 };
  const base = prev;
  const usd = { input: 0, cacheRead: 0, cacheWrite: 0, output: 0 };
  const fast = settings.speed === 'fast';
  for (let i = first; i < counts.length; i++) {
    const now = counts[i].total;
    const step = { input: Math.max(0, now.input - prev.input), cached: Math.max(0, now.cached - prev.cached), output: Math.max(0, now.output - prev.output) };
    if (step.input || step.output) {
      const parts = codexCostParts(settings.model, step, { promptTokens: counts[i].prompt, fast });
      for (const k of PARTS) usd[k] += parts[k];
    }
    prev = now;
    const used = { input: now.input - base.input, cached: now.cached - base.cached, output: now.output - base.output };
    if (used.input === want.input && used.cached === want.cached && used.output === want.output) {
      return { usd, cost: PARTS.reduce((sum, k) => sum + usd[k], 0), file };
    }
    if (used.input > want.input || used.output > want.output) return null;
  }
  return null;
}

module.exports = { repriceCodexRole, tokenCounts };
