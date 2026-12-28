'use strict';
// A small diagnostic log (<userData>/logs/app.log, about 1 MB, one rotated copy). What went wrong is otherwise gone when the
// window closes. It records what happened (starts, endings, boundary events, errors), never what you or the agents wrote.
const fs = require('node:fs');
const path = require('node:path');

function createLogger(dir, { maxBytes = 1024 * 1024 } = {}) {
  const file = path.join(dir, 'app.log');
  const write = (level, message, extra) => {
    try {
      fs.mkdirSync(dir, { recursive: true });
      if (fs.existsSync(file) && fs.statSync(file).size > maxBytes) {
        fs.rmSync(file + '.1', { force: true });
        fs.renameSync(file, file + '.1');
      }
      fs.appendFileSync(file, `${new Date().toISOString()} ${level} ${message}${extra ? ' ' + JSON.stringify(extra) : ''}\n`);
    } catch { /* logging must never be the thing that breaks the app */ }
  };
  return { file, info: (m, e) => write('INFO', m, e), warn: (m, e) => write('WARN', m, e), error: (m, e) => write('ERROR', m, e) };
}

// One line per event worth keeping, without any text the person or the agents wrote.
function describeEvent(ev) {
  switch (ev && ev.type) {
    case 'run_started': return ['info', 'run started', { id: String(ev.run_dir || '').split(/[\\/]/).pop(), workspace: ev.workspace, lead: ev.lead && `${ev.lead.engine}/${ev.lead.model || 'default'}`, worker: ev.worker && `${ev.worker.engine}/${ev.worker.model || 'default'}` }];
    case 'run_finished': return ['info', 'run finished', { status: ev.status, rounds: ev.rounds, tokens: ev.tokens, changed: ev.changed_count, blocked: ev.blocked_attempts }];
    case 'boundary_violation': return ['warn', 'boundary violation', { role: ev.role, kind: ev.kind, paths: (ev.paths || []).length }];
    case 'guard_blocked': return ['info', 'guard blocked an action', { role: ev.role, tool: ev.tool }];
    case 'run_aborted': return ['error', 'run aborted', { message: ev.message }];
    case 'notice': return ev.level === 'warn' ? ['warn', 'notice', { code: ev.code }] : null;
    default: return null;
  }
}

module.exports = { createLogger, describeEvent };
