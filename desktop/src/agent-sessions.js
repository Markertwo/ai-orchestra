'use strict';
// Where the two agents keep their own conversations, so a past conversation can be opened again in the real programs:
//   Claude Code: <config>/projects/<folder>/<session id>.jsonl      (opened again with `claude --resume <id>`)
//   Codex CLI:   <home>/sessions/YYYY/MM/DD/rollout-<time>-<id>.jsonl   (opened again with `codex resume <id>`)
// The app only records WHICH session each role used (see Conductor.agentRefs); the conversation itself stays in the agent's files.
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const ROLLOUT = /^rollout-.*-([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})\.jsonl$/i;

function defaultHomes(env = process.env) {
  return {
    claude: env.CLAUDE_CONFIG_DIR || path.join(os.homedir(), '.claude'),
    codex: env.CODEX_HOME || path.join(os.homedir(), '.codex'),
    agy: env.ORCH_AGY_HOME || path.join(os.homedir(), '.gemini', 'antigravity-cli'),
  };
}

// The transcript of an Antigravity CLI conversation (opened again with `agy --conversation <id>`), or null.
//   <home>/brain/<conversation id>/.system_generated/logs/transcript_full.jsonl
function agyConversationFile(homes, id) {
  if (!UUID.test(String(id)) || !homes.agy) return null;
  const file = path.join(homes.agy, 'brain', String(id), '.system_generated', 'logs', 'transcript_full.jsonl');
  return fs.existsSync(file) ? file : null;
}

const subdirs = (dir) => { try { return fs.readdirSync(dir, { withFileTypes: true }).filter((d) => d.isDirectory()).map((d) => d.name); } catch { return []; } };

// The file of a Claude session, or null.
function claudeSessionFile(homes, id) {
  if (!UUID.test(String(id))) return null;
  const projects = path.join(homes.claude, 'projects');
  for (const folder of subdirs(projects)) {
    const file = path.join(projects, folder, `${id}.jsonl`);
    if (fs.existsSync(file)) return file;
  }
  return null;
}

// The rollout file of a Codex session, or null. Newest day first: a conversation people come back to is usually a recent one.
function codexSessionFile(homes, id) {
  if (!UUID.test(String(id))) return null;
  const root = path.join(homes.codex, 'sessions');
  const desc = (names) => names.sort().reverse();
  for (const y of desc(subdirs(root))) for (const m of desc(subdirs(path.join(root, y)))) for (const d of desc(subdirs(path.join(root, y, m)))) {
    const dir = path.join(root, y, m, d);
    let names = [];
    try { names = fs.readdirSync(dir); } catch { continue; }
    for (const name of names) { const hit = ROLLOUT.exec(name); if (hit && hit[1].toLowerCase() === String(id).toLowerCase()) return path.join(dir, name); }
  }
  return null;
}

// What a role needs to open its old conversation again: { sessionId, file } or null when the agent no longer has it.
function findSession(homes, ref) {
  if (!ref || typeof ref.id !== 'string') return null;
  const file = ref.engine === 'claude' ? claudeSessionFile(homes, ref.id) : ref.engine === 'codex' ? codexSessionFile(homes, ref.id)
    : ref.engine === 'agy' ? agyConversationFile(homes, ref.id) : null;
  return file ? { engine: ref.engine, sessionId: ref.id, file } : null;
}

// The session id a Codex rollout file belongs to (from its name), or null.
function codexIdOfFile(file) {
  const hit = ROLLOUT.exec(path.basename(String(file || '')));
  return hit ? hit[1] : null;
}

// Total tokens a Codex rollout had used so far (the last token_count in it): the baseline for a session that is opened again, so
// what it used in its earlier life is not counted against the new run. Reads only the end of the file.
function codexUsageInFile(file) {
  const t = codexTotalsInFile(file);
  return t ? Math.max(0, t.input - t.cached) + t.output : 0;
}

// The same, as the counts Codex keeps ({ input, cached, output, reasoning }; input includes the cached part, output the reasoning), or null when there are none.
function codexTotalsInFile(file) {
  let fd;
  try {
    fd = fs.openSync(file, 'r');
    const size = fs.fstatSync(fd).size;
    const len = Math.min(size, 2 * 1024 * 1024);
    const buf = Buffer.alloc(len);
    fs.readSync(fd, buf, 0, len, size - len);
    const lines = buf.toString('utf8').split('\n');
    for (let i = lines.length - 1; i >= 0; i--) {
      if (!lines[i].includes('total_token_usage')) continue;
      try {
        const u = JSON.parse(lines[i]).payload.info.total_token_usage;
        return { input: u.input_tokens || 0, cached: u.cached_input_tokens || 0, output: u.output_tokens || 0, reasoning: u.reasoning_output_tokens || 0 };
      } catch { /* a cut line */ }
    }
  } catch { /* no file, no baseline */ } finally { if (fd !== undefined) try { fs.closeSync(fd); } catch { /* closed */ } }
  return null;
}

module.exports = { UUID, defaultHomes, claudeSessionFile, codexSessionFile, agyConversationFile, findSession, codexIdOfFile, codexUsageInFile, codexTotalsInFile };
