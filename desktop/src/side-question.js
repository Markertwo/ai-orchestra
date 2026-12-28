'use strict';
// "/btw": the person asks the Lead something on the side. The question goes to a throwaway fork of the Lead's own native
// conversation (it knows the goal, the Worker reports and its decisions so far), read-only, and the answer comes back to the
// person alone. The Lead's conversation, the run and its reports never see the question or the answer.
//   Codex:  app-server thread/fork with ephemeral: true on the Lead's thread (CodexRpc.side), the same as Codex's own /side.
//   Claude: `claude -p --resume <id> --fork-session --no-session-persistence` with read tools only.
const { spawn } = require('node:child_process');
const { pinProcessAsync: pinProcess, terminateOwned } = require('./owned-process');

const MAX_QUESTION = 4000;
const SIDE_TIMEOUT_MS = 5 * 60 * 1000;
const SIDE_RULES = 'Side question boundary. The person asks the question below on the side, while the orchestrated task may still ' +
  'be going on. Answer it from this conversation so far and, if needed, by reading files. Read only: do not edit files, do not run ' +
  'commands with side effects, do not delegate, and do not continue, decide or act on the main task. If the latest turn above looks ' +
  'unfinished, it is still going on in the main conversation: it was not interrupted. Your answer is shown to the ' +
  'person alone and is not part of the main conversation. Answer in the language of the question, briefly and directly.';

function sideQuestion(text) {
  const q = String(text ?? '').trim();
  if (!q) throw new Error('请在 /btw 后面写下想问的问题');
  if (q.length > MAX_QUESTION || q.includes('\0')) throw new Error(`问题太长（最多 ${MAX_QUESTION} 字）`);
  return q;
}

// The value after a flag in a launch's argument list ("--model x" -> "x"), or null.
const argAfter = (args, flag) => { const i = (args || []).indexOf(flag); return i >= 0 && typeof args[i + 1] === 'string' ? args[i + 1] : null; };

function claudeSideArgs(launch, question) {
  // (a program started through another one, e.g. a test stand-in, keeps the arguments before the first flag)
  const prefix = [];
  for (const a of launch.args || []) { if (String(a).startsWith('-')) break; prefix.push(a); }
  const args = [...prefix, '-p',`${SIDE_RULES}\n\nQuestion:\n${question}`, '--resume', launch.sessionId, '--fork-session', '--no-session-persistence',
    '--output-format', 'json', '--permission-mode', 'default', '--allowedTools', 'Read,Grep,Glob',
    '--disallowedTools', 'Bash,Write,Edit,NotebookEdit,Task,Agent,WebFetch,WebSearch'];
  const model = argAfter(launch.args, '--model');
  if (model) args.push('--model', model);
  return args;
}

// Claude Code answers in print mode from a fork of the session; its JSON result names the answer and what it cost.
function askClaude(launch, question, { timeoutMs = SIDE_TIMEOUT_MS, spawnFn = spawn } = {}) {
  if (!launch?.sessionId) return Promise.reject(new Error('领导的会话还没有开始：先发送一条请求，再用 /btw 提问'));
  const started = Date.now();
  const child = spawnFn(launch.file, claudeSideArgs(launch, question), { cwd: launch.cwd, env: launch.env, windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'] });
  try { pinProcess(child); } catch { /* identity is best effort; the timeout below still ends it */ }
  let out = '', err = '';
  child.stdout.on('data', (d) => { out = (out + d).slice(-4 * 1024 * 1024); });
  child.stderr.on('data', (d) => { err = (err + d).slice(-8192); });
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => { terminateOwned(child).catch(() => {}); reject(new Error('旁支提问超时（5 分钟），已停止')); }, timeoutMs);
    child.once('error', (e) => { clearTimeout(timer); reject(new Error('无法启动 Claude Code：' + e.message)); });
    child.once('exit', (code) => {
      clearTimeout(timer);
      let r = null;
      try { r = JSON.parse(out.trim().split('\n').filter(Boolean).pop() || 'null'); } catch { /* not JSON: said below */ }
      if (!r || r.is_error || typeof r.result !== 'string') { reject(new Error(`Claude Code 没有给出回答（退出码 ${code}）${(r && r.result) || err ? '：' + String((r && r.result) || err).trim().slice(-400) : ''}`)); return; }
      resolve({ answer: r.result.trim(), engine: 'claude', cost: Number.isFinite(r.total_cost_usd) ? r.total_cost_usd : null, seconds: (Date.now() - started) / 1000 });
    });
  });
}

module.exports = { SIDE_RULES, SIDE_TIMEOUT_MS, sideQuestion, claudeSideArgs, askClaude };
