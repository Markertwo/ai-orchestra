'use strict';
// Usage limits of the subscriptions behind the CLIs (cost brief 2026-10-29 §5.6). Measured in the evaluation that day: the
// Claude 5-hour limit and the Codex weekly limit both ended runs half way, and everything spent until then was lost.
//   - A limit that resets within QUOTA_WAIT_MAX_MS is waited out: the App waits until the reset and sends the same message
//     again in the same session (see Conductor.waitQuota). A later reset, none said (out of credits), or the person choosing not
//     to wait holds the run instead: it is continued later, or with another engine for that role (run-hold.js).
//   - Before a run, a usage level the CLIs themselves report (Codex: its rate-limit percentages; Claude: the "You've used
//     N% of your 5-hour limit" line it prints) of LOW_PERCENT or more is said, so a long task is not started blind.
const QUOTA_WAIT_MAX_MS = 6 * 3600 * 1000;
const LOW_PERCENT = 85;
const MONTHS = { jan: 0, feb: 1, mar: 2, apr: 3, may: 4, jun: 5, jul: 6, aug: 7, sep: 8, oct: 9, nov: 10, dec: 11 };

// When the limit in this message resets (ms since the epoch), or null when it does not say.
//   Claude: "You've hit your 5-hour limit · resets 1:10am (America/New_York)" (the next such local time)
//   Codex:  "... try again at Nov 4th, 2026 1:38 AM."
function resetAt(text, now = Date.now()) {
  const s = String(text || '');
  // agy (Antigravity CLI): "RESOURCE_EXHAUSTED (code 429): Individual quota reached. ... Resets in 4h21m44s." (runs 2026-11-21..22,
  // which ended instead of waiting because this form was not read)
  const rel = /\b(?:resets?|try again|retry)\s+in\s+((?:\d+\s*(?:days?|d|hours?|hrs?|h|minutes?|mins?|m|seconds?|secs?|s)(?![A-Za-z])[\s,]*(?:and\s+)?)+)/i.exec(s);
  if (rel) {
    const unit = { d: 86400, h: 3600, m: 60, s: 1 };
    let sec = 0;
    for (const p of rel[1].matchAll(/(\d+)\s*(d|h|m|s)/gi)) sec += Number(p[1]) * unit[p[2].toLowerCase()];
    if (sec > 0) return now + sec * 1000;
  }
  const codex = /try again at ([A-Za-z]{3})[a-z]*\.? (\d{1,2})(?:st|nd|rd|th)?,? (\d{4}),? (\d{1,2}):(\d{2})\s*(AM|PM)/i.exec(s);
  if (codex) {
    const hour = (Number(codex[4]) % 12) + (/pm/i.test(codex[6]) ? 12 : 0);
    const t = new Date(Number(codex[3]), MONTHS[codex[1].toLowerCase()], Number(codex[2]), hour, Number(codex[5])).getTime();
    return Number.isFinite(t) ? t : null;
  }
  const claude = /resets\s+(?:at\s+)?(\d{1,2})(?::(\d{2}))?\s*(am|pm)/i.exec(s);
  if (claude) {
    const d = new Date(now);
    d.setHours((Number(claude[1]) % 12) + (/pm/i.test(claude[3]) ? 12 : 0), Number(claude[2] || 0), 0, 0);
    if (d.getTime() <= now) d.setDate(d.getDate() + 1);
    return d.getTime();
  }
  return null;
}

// What a terminal says about its usage before a run: { percent, window } or null.
function usageLevel(session) {
  const q = session && session.quota;
  if (q && (Number.isFinite(q.primary) || Number.isFinite(q.secondary))) {
    const pick = (q.secondary || 0) > (q.primary || 0) ? ['secondary', 'weekly'] : ['primary', '5-hour'];
    return { percent: q[pick[0]], window: pick[1] };
  }
  let screen = '';
  try { screen = session && session.screenText ? session.screenText() : ''; } catch { /* closed */ }
  const m = /used (\d{1,3})% of your (5-hour|weekly|daily)[^\n]*limit/i.exec(screen);
  return m ? { percent: Number(m[1]), window: m[2].toLowerCase() } : null;
}

module.exports = { QUOTA_WAIT_MAX_MS, LOW_PERCENT, resetAt, usageLevel };
