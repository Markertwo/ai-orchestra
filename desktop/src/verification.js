'use strict';
// Named, sequential acceptance checks. Every configured check is required; a failure cannot be hidden by a later exit code 0.
const { performance } = require('node:perf_hooks');
const crypto = require('node:crypto');
const { runVerify, tail } = require('./gitops');

const MAX_CHECKS = 12;
const DEFAULT_TIMEOUT = 300000;
function command(value, label) {
  if (typeof value !== 'string' || !value.trim() || value.length > 2000 || value.includes('\0')) throw new Error(`${label}需要有效命令（最多 2000 字）`);
  return value.trim();
}
function normalizeChecks(verify = '', checks = []) {
  if (typeof verify !== 'string' || verify.length > 2000 || verify.includes('\0')) throw new Error('验收命令无效（最多 2000 字）');
  if (!Array.isArray(checks) || checks.length > MAX_CHECKS) throw new Error(`最多配置 ${MAX_CHECKS} 项验收`);
  const out = verify.trim() ? [{ id: 'primary', name: '验收命令', command: verify.trim(), timeoutMs: null }] : [];
  for (const [i, check] of checks.entries()) {
    if (!check || typeof check !== 'object' || Array.isArray(check)) throw new Error(`第 ${i + 1} 项验收无效`);
    const name = check.name === undefined ? `验收 ${i + 1}` : check.name;
    if (typeof name !== 'string' || !name.trim() || name.length > 80 || /[\r\n\0]/.test(name)) throw new Error(`第 ${i + 1} 项验收名称无效（最多 80 字）`);
    const timeout = check.timeoutMs;
    if (timeout !== undefined && timeout !== null && (!Number.isInteger(timeout) || timeout < 1000 || timeout > 3600000)) throw new Error(`第 ${i + 1} 项验收超时应在 1～3600 秒之间`);
    out.push({ id: `check-${i + 1}`, name: name.trim(), command: command(check.command, `第 ${i + 1} 项验收`), timeoutMs: timeout ?? null });
  }
  if (out.length > MAX_CHECKS) throw new Error(`最多配置 ${MAX_CHECKS} 项验收（包括主命令）`);
  return out;
}
function describeChecks(checks) {
  if (checks.length === 1 && checks[0].id === 'primary') return checks[0].command;
  return checks.map((c) => `${c.name}: ${c.command}`).join('\n');
}

async function runChecks(workspace, checks, { timeoutMs = DEFAULT_TIMEOUT, signal, onStart = () => {}, onResult = () => {}, onOutput = null, execute = runVerify } = {}) {
  if (!checks.length) return { ok: null, output: '(no verify command configured)', full: '', code: null, checks: [], durationMs: 0 };
  const results = [], sections = [];
  const started = performance.now();
  for (const check of checks) {
    if (signal?.aborted) return { ok: false, cancelled: true, output: tail(sections.join('\n\n'), 3000), full: sections.join('\n\n'), checks: results, durationMs: Math.round(performance.now() - started) };
    onStart({ id: check.id, name: check.name });
    const start = performance.now(), startedAt = new Date().toISOString();
    const effectiveTimeout = check.timeoutMs ?? timeoutMs;
    const actualCommand = check.command.trim();
    if (onOutput && !(checks.length === 1 && check.id === 'primary')) onOutput('=== ' + check.name + ' ===\n');
    const result = await execute(workspace, actualCommand, { timeout: effectiveTimeout, signal, onOutput });
    if (onOutput && !(checks.length === 1 && check.id === 'primary')) onOutput('\n=== exit ' + result.code + ' ===\n');
    // Hash the exact normalized command passed to the executor and its effective timeout.
    // The command itself never enters the result/event, including for hidden checks.
    const checkDefinitionHash = crypto.createHash('sha256').update(JSON.stringify({ version: 1, command: actualCommand, timeoutMs: effectiveTimeout })).digest('hex');
    const record = { id: check.id, name: check.name, cwd: workspace, startedAt, endedAt: new Date().toISOString(), checkDefinitionHash, status: result.cancelled ? 'cancelled' : result.ok ? 'pass' : 'fail', code: result.code ?? null, timeoutMs: effectiveTimeout, timedOut: Boolean(result.timedOut), durationMs: Math.round(performance.now() - start), output: result.output };
    results.push(record);
    sections.push(checks.length === 1 && check.id === 'primary' ? result.full : `=== ${check.name} · ${record.status} ===\n${result.full}`);
    onResult(record);
    if (result.cancelled) break;
  }
  const cancelled = signal?.aborted || results.some((r) => r.status === 'cancelled');
  const summary = checks.length === 1 && checks[0].id === 'primary' ? '' : results.map((r) => `${r.status.toUpperCase()} · ${r.name}${r.timedOut ? ' (timeout)' : ''}`).join('\n') + '\n\n';
  const full = sections.join('\n\n');
  // Keep a failed check's evidence visible even if the last check passed with a large output.
  const evidence = results.filter((r) => r.status !== 'pass').concat(results.filter((r) => r.status === 'pass')).map((r) => r.output || '').join('\n\n');
  const failure = results.find((r) => r.status !== 'pass');
  return { ok: !cancelled && results.length === checks.length && results.every((r) => r.status === 'pass'), code: failure ? failure.code : cancelled ? null : 0,
    cancelled: Boolean(cancelled), timedOut: results.some((r) => r.timedOut), checks: results, durationMs: Math.round(performance.now() - started), full, output: summary + evidence.slice(0, 3000) };
}

module.exports = { MAX_CHECKS, DEFAULT_TIMEOUT, normalizeChecks, describeChecks, runChecks };
