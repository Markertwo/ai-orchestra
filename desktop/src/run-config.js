'use strict';
// One main-process input boundary. Renderer values and persisted values use explicit units.
const { normalizeChecks, DEFAULT_TIMEOUT } = require('./verification');
const { normalizeMode, MODES } = require('./shared/modes');
const { normalizeScope } = require('./scope');
const { normalizeTeam } = require('./worker-registry');
const number = (value, lo, hi, fallback) => {
  if (value === undefined || value === null || value === '') return fallback;
  const n = Number(value);
  if (!Number.isFinite(n)) throw new Error('运行参数必须是有限数值');
  return Math.min(hi, Math.max(lo, n));
};
function normalizeRunOptions(cfg) {
  if (!cfg || typeof cfg !== 'object' || Array.isArray(cfg)) throw new Error('运行设置无效');
  const goal = cfg.goal;
  if (typeof goal !== 'string' || !goal.trim() || goal.length > 20000 || goal.includes('\0')) throw new Error('目标不能为空，且最多 20000 字');
  const verify = cfg.verify ?? '';
  const checks = cfg.verifyChecks ?? [];
  const normalized = normalizeChecks(verify, checks);       // reject malformed suites before launching a terminal
  const team = normalizeTeam(cfg);
  return {
    goal, verify: verify.trim(), verifyChecks: normalized.filter((c) => c.id !== 'primary').map((c) => ({ name: c.name, command: c.command, ...(c.timeoutMs != null ? { timeoutMs: c.timeoutMs } : {}) })),
    hideVerify: Boolean(cfg.hideVerify && (verify.trim() || checks.length)),
    maxRounds: Math.round(number(cfg.maxRounds, 1, 30, MODES[normalizeMode(cfg.mode)].preset.maxRounds)),
    maxFailures: Math.round(number(cfg.maxFailures, 1, 10, 2)), confirm: Boolean(cfg.confirm),
    maxTokens: Math.round(number(cfg.maxTokensK, 0, 1000000, 0) * 1000), maxStagnation: Math.round(number(cfg.maxStagnation, 0, 10, 2)),
    leadTimeoutMs: number(cfg.leadTimeoutSec, 10, 3600, 600) * 1000, workerTimeoutMs: number(cfg.workerTimeoutSec, 10, 7200, 1200) * 1000,
    verifyTimeoutMs: number(cfg.verifyTimeoutSec, 1, 3600, DEFAULT_TIMEOUT / 1000) * 1000, autonomy: cfg.autonomy !== false, mode: normalizeMode(cfg.mode),
    scope: normalizeScope(cfg.scope), autoChecks: cfg.autoChecks !== false,
    multiWorkerEnabled: team.enabled, maxWorkers: team.maxWorkers,
    ...(cfg.strategyEnabled === true ? { strategyEnabled: true } : {}),
  };
}
module.exports = { normalizeRunOptions };
