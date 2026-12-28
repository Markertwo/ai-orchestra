'use strict';
// What a native turn's failure says about the provider, shared by the single-Worker turn and the multi-Worker assignment runner.
// what an agent says when its account cannot go on (Codex: usage_limit_exceeded / "out of credits"; Claude: rate_limit, billing)
const QUOTA = /usage_limit|usage limit|rate_limit|rate limit|out of credits|credit|quota|billing/i;
const AUTH = /authentication|unauthorized|oauth_org_not_allowed|account_on_hold|not_logged_in|login.required|token.*expired/i;
// the provider is busy for a while (Codex: server_overloaded "Selected model is at capacity"; Claude: server_error / overloaded):
// the same model can answer again later, so the turn waits and is sent again instead of ending the run
const OVERLOADED = /overloaded|at capacity|server_error|service_unavailable|temporarily unavailable/i;
const PROVIDER_BUSY_WAITS_MS = [30000, 60000, 120000, 240000, 300000];

// Marks a native failure in place (quota / account / overloaded), in the same order the single-Worker turn checks them.
function classifyProviderError(e) {
  if (!e || e.code !== 'failure') return e;
  const text = `${e.error || ''} ${e.message || ''}`;
  if (QUOTA.test(text)) e.quota = true;
  else if (AUTH.test(text)) e.account = true;
  else if (OVERLOADED.test(text)) e.overloaded = true;
  return e;
}

module.exports = { QUOTA, AUTH, OVERLOADED, PROVIDER_BUSY_WAITS_MS, classifyProviderError };
