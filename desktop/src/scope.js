'use strict';
// The folders the person allows changes in for one request ("可改动范围"). Empty: the whole workspace, as before.
//
// Reading stays free (the lead needs the context); changes are held to these folders in three ways: both agents are told,
// a Claude worker's file-edit tools are refused outside them (hooks/guard.js reads SCOPE_FILE), and for every engine the
// app puts back whatever the worker changed elsewhere before it commits the round (conductor.js), which also covers shell
// commands the guard cannot judge.
const path = require('node:path');

const SCOPE_FILE = path.join('.orchestra', 'scope.json');
const MAX = 20;

// Workspace-relative folders with forward slashes and no trailing slash. Anything that is not plainly a folder inside the
// workspace (absolute, "..", the app's own folders) is dropped; a folder inside another one already listed is dropped too.
function normalizeScope(list) {
  if (!Array.isArray(list)) return [];
  const out = [];
  for (const raw of list) {
    if (typeof raw !== 'string') continue;
    const p = raw.trim().replace(/\\/g, '/').replace(/^(\.\/)+/, '').replace(/\/+$/, '').replace(/\/{2,}/g, '/');
    if (!p || p === '.' || /^[A-Za-z]:|^\//.test(p)) continue;
    const segs = p.split('/');
    if (segs.some((s) => s === '..' || s === '.') || ['.git', '.orchestra', '.tmp'].includes(segs[0].toLowerCase())) continue;
    out.push(p);
  }
  const key = (p) => (process.platform === 'win32' ? p.toLowerCase() : p);
  const kept = [...new Set(out)].sort((a, b) => a.length - b.length)
    .filter((p, i, all) => !all.slice(0, i).some((q) => key(p) === key(q) || key(p).startsWith(key(q) + '/')));
  return kept.slice(0, MAX);
}

// Is a workspace-relative file path (forward slashes) inside the scope? An empty scope holds everything.
function inScope(scope, file) {
  if (!scope || !scope.length) return true;
  const key = (p) => (process.platform === 'win32' ? p.toLowerCase() : p);
  const f = key(String(file).replace(/\\/g, '/').replace(/^\.\//, ''));
  return scope.some((d) => f === key(d) || f.startsWith(key(d) + '/'));
}

module.exports = { normalizeScope, inScope, SCOPE_FILE };
