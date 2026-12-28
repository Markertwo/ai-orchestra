'use strict';
// What each engine can actually do on THIS machine, read from the installed tools instead of a hard-coded list:
//   Claude Code  -> its local model catalog cache (~/.claude/cache/model-catalog/*-cc.json)
//   Codex CLI    -> `codex debug models`
// Every reader fails soft (returns []), and the UI still lets you type any model name.
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawn } = require('node:child_process');
const { pinProcessAsync: pinProcess, terminateOwned } = require('./owned-process');

const CLAUDE_EFFORTS = ['low', 'medium', 'high', 'xhigh', 'max'];

// ---- Claude Code -----------------------------------------------------------------------------
function claudeCatalogDir() {
  return path.join(process.env.CLAUDE_CONFIG_DIR || path.join(os.homedir(), '.claude'), 'cache', 'model-catalog');
}

// `surface: cc` is the CLI (the `ccd` files belong to the desktop app). Parses one cache file's JSON text.
function parseClaudeCatalog(text) {
  let data;
  try { data = JSON.parse(text); } catch { return []; }
  const models = data && data.catalog && data.catalog.config && data.catalog.config.models;
  if (!Array.isArray(models)) return [];
  return models
    .filter((m) => m && typeof m.id === 'string')
    .map((m) => {
      const rt = m.runtime || {};
      const efforts = (m.thinking && Array.isArray(m.thinking.effort_options) ? m.thinking.effort_options.map((e) => e.id) : [])
        .filter((e) => CLAUDE_EFFORTS.includes(e));
      return {
        slug: m.id,
        name: String(m.name || m.short_name || m.id),
        efforts,
        defaultEffort: rt.default_effort || null,
        fast: Boolean(m.fast_mode),
        main: m.section === 'main',            // the current generation; the rest are older models
      };
    });
}

function readClaudeModels(dir = claudeCatalogDir()) {
  let files = [];
  try { files = fs.readdirSync(dir).filter((f) => f.endsWith('-cc.json')); } catch { return []; }
  const newest = files
    .map((f) => { try { return { f, t: fs.statSync(path.join(dir, f)).mtimeMs }; } catch { return null; } })
    .filter(Boolean)
    .sort((a, b) => b.t - a.t)[0];
  if (!newest) return [];
  try { return parseClaudeCatalog(fs.readFileSync(path.join(dir, newest.f), 'utf8')); } catch { return []; }
}

// ---- Codex CLI -------------------------------------------------------------------------------
// Fixed arguments, no user input, so running through the shell (needed for codex.cmd on Windows) is safe.
function readCodexModels(timeoutMs = 20000) {
  return new Promise((resolve) => {
    let out = '';
    let done = false;
    let child;
    const finish = (value) => { if (!done) { done = true; clearTimeout(timer); resolve(value); } };
    const timer = setTimeout(() => {
      if (process.platform === 'win32') terminateOwned(child).then(() => finish([]));
      else { try { child.kill(); } catch { /* already gone */ } finish([]); }
    }, timeoutMs);
    try {
      child = spawn('codex debug models', { shell: true, windowsHide: true, stdio: ['ignore', 'pipe', 'ignore'] });
      pinProcess(child);
    } catch { return finish([]); }
    child.stdout.setEncoding('utf8');
    child.stdout.on('data', (d) => { out += d; });
    child.on('error', () => finish([]));
    child.on('close', () => finish(parseCodexModels(out)));
  });
}

const delegates = (level) => level.effort === 'ultra' || /delegat/i.test(String(level.description || ''));
function parseCodexModels(text) {
  let data;
  try { data = JSON.parse(text); } catch { return []; }
  const models = Array.isArray(data && data.models) ? data.models : [];
  return models
    .filter((m) => m && typeof m.slug === 'string' && m.visibility === 'list')
    .map((m) => ({
      slug: m.slug,
      name: String(m.display_name || m.slug),
      defaultEffort: m.default_reasoning_level || null,
      // a tier that delegates to the model's own sub-agents is not offered for either role (engines.DELEGATING_EFFORTS)
      efforts: (m.supported_reasoning_levels || []).filter((l) => l && l.effort && !delegates(l)).map((l) => l.effort),
      fast: (m.service_tiers || []).some((t) => t.id === 'priority'),
      main: true,
    }));
}

let codexCache = null;
const listCodexModels = () => (codexCache || (codexCache = readCodexModels().then((r) => { if (!r.length) codexCache = null; return r; })));

// ---- Antigravity CLI ---------------------------------------------------------------------------
// `agy models` (asks the service, ~2 s): "Fetching available models..." then one "<id>\t<name>" line per model. The effort tier is
// part of the id (gemini-3.8-flash-high, claude-sonnet-5-5-medium), so each line is one choice and no separate effort is offered.
function parseAgyModels(text) {
  return String(text || '').split(/\r?\n/).map((l) => /^([A-Za-z0-9][A-Za-z0-9._-]*)\t+(.+)$/.exec(l.trim())).filter(Boolean)
    .map(([, slug, name]) => ({ slug, name: name.trim(), efforts: [], defaultEffort: null, fast: false, main: !/^gpt-oss/i.test(slug) }));
}
function readAgyModels(timeoutMs = 20000) {
  const { resolveProgram } = require('./engines');
  const program = resolveProgram('agy');
  if (!program) return Promise.resolve([]);
  return new Promise((resolve) => {
    let out = '';
    let done = false;
    let child;
    const finish = (value) => { if (!done) { done = true; clearTimeout(timer); resolve(value); } };
    const timer = setTimeout(() => {
      if (process.platform === 'win32') terminateOwned(child).then(() => finish([]));
      else { try { child.kill(); } catch { /* already gone */ } finish([]); }
    }, timeoutMs);
    try {
      child = spawn(program.file, ['models'], { windowsHide: true, stdio: ['ignore', 'pipe', 'ignore'] });
      pinProcess(child);
    } catch { return finish([]); }
    child.stdout.setEncoding('utf8');
    child.stdout.on('data', (d) => { out += d; });
    child.on('error', () => finish([]));
    child.on('close', () => finish(parseAgyModels(out)));
  });
}
let agyCache = null;
const listAgyModels = () => (agyCache || (agyCache = readAgyModels().then((r) => { if (!r.length) agyCache = null; return r; })));

async function listCatalog() {
  const [codex, agy] = await Promise.all([listCodexModels(), listAgyModels()]);
  return { claude: readClaudeModels(), codex, agy };
}

module.exports = { listCatalog, listCodexModels, listAgyModels, readClaudeModels, parseClaudeCatalog, parseCodexModels, parseAgyModels, claudeCatalogDir, CLAUDE_EFFORTS };
