'use strict';
// A data-only MCP for the Lead's run-local notes/scripts. It cannot dispatch or execute anything.
const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const readline = require('node:readline');

function notePath(config, name, { create = false } = {}) {
  if (config.role !== 'lead' || typeof config.runDir !== 'string' || !config.runId || path.basename(config.runDir) !== config.runId) throw new Error('scratch is not bound to an active App run');
  const root = path.join(config.runDir, 'lead-scratch');
  if (config.leadScratchRoot !== root || !fs.existsSync(root) || fs.lstatSync(root).isSymbolicLink()) throw new Error('invalid scratch root');
  if (typeof name !== 'string' || !name || name.length > 240 || path.isAbsolute(name)) throw new Error('note path must be relative');
  const parts = name.replaceAll('\\', '/').split('/');
  if (parts.some((p) => !p || p === '.' || p === '..' || /[\x00-\x1f:*?"<>|]/.test(p) || /[. ]$/.test(p))) throw new Error('invalid note path');
  let current = root;
  for (let i = 0; i < parts.length; i++) {
    current = path.join(current, parts[i]);
    if (fs.existsSync(current) && fs.lstatSync(current).isSymbolicLink()) throw new Error('scratch links are not allowed');
    if (create && i < parts.length - 1 && !fs.existsSync(current)) fs.mkdirSync(current);
  }
  const relative = path.relative(fs.realpathSync.native(root), path.resolve(current));
  if (relative.startsWith('..') || path.isAbsolute(relative)) throw new Error('note escapes scratch');
  return current;
}

function operate(config, tool, input) {
  if (input.runId !== config.runId) throw new Error('note request belongs to another run');
  const file = notePath(config, input.path, { create: tool === 'write_note' });
  if (tool === 'write_note') {
    if (typeof input.content !== 'string' || Buffer.byteLength(input.content, 'utf8') > 1024 * 1024) throw new Error('note content exceeds 1 MiB');
    const temp = file + `.tmp-${process.pid}`;
    try { fs.writeFileSync(temp, input.content, { flag: 'wx', mode: 0o600 }); fs.renameSync(temp, file); }
    finally { if (fs.existsSync(temp)) fs.unlinkSync(temp); }
  } else if (tool !== 'read_note') throw new Error('unknown scratch tool');
  const stat = fs.statSync(file);
  if (!stat.isFile() || stat.size > 1024 * 1024) throw new Error('invalid note file');
  const bytes = fs.readFileSync(file);
  return { path: input.path, content: bytes.toString('utf8'), sha256: crypto.createHash('sha256').update(bytes).digest('hex'), producer: 'lead', deliveryArtifact: false, runId: config.runId };
}

function serve(configFile) {
  const reply = (id, result) => process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id, result }) + '\n');
  readline.createInterface({ input: process.stdin }).on('line', (line) => {
    let m;
    try { m = JSON.parse(line); } catch { return; }
    if (!Object.prototype.hasOwnProperty.call(m, 'id')) return;
    if (m.method === 'initialize') return reply(m.id, { protocolVersion: m.params.protocolVersion, capabilities: { tools: {} }, serverInfo: { name: 'orchestra-lead-scratch', version: '1.0.0' } });
    if (m.method === 'tools/list') return reply(m.id, { tools: ['read_note', 'write_note'].map((name) => ({ name, description: `${name === 'write_note' ? 'Save' : 'Read'} a Lead note or analysis script in this App run's lead-scratch only. Never a delivery artifact.`, inputSchema: { type: 'object', properties: { runId: { type: 'string' }, path: { type: 'string' }, ...(name === 'write_note' ? { content: { type: 'string' } } : {}) }, required: name === 'write_note' ? ['runId', 'path', 'content'] : ['runId', 'path'], additionalProperties: false }, annotations: { readOnlyHint: name === 'read_note', destructiveHint: false, openWorldHint: false } })) });
    if (m.method === 'tools/call') {
      try {
        const cfg = JSON.parse(fs.readFileSync(configFile, 'utf8'));
        if (cfg.scratchHelperSha256 && crypto.createHash('sha256').update(fs.readFileSync(__filename)).digest('hex') !== cfg.scratchHelperSha256) throw new Error('scratch helper snapshot changed');
        return reply(m.id, { content: [{ type: 'text', text: JSON.stringify(operate(cfg, m.params.name, m.params.arguments || {})) }], isError: false });
      } catch (e) { return reply(m.id, { content: [{ type: 'text', text: e.message }], isError: true }); }
    }
    if (m.method === 'ping') return reply(m.id, {});
    if (m.method === 'resources/list') return reply(m.id, { resources: [] });
    if (m.method === 'prompts/list') return reply(m.id, { prompts: [] });
    process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id: m.id, error: { code: -32601, message: 'method not found' } }) + '\n');
  });
}
if (require.main === module) serve(process.argv[2]);
module.exports = { notePath, operate, serve };
