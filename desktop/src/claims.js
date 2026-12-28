'use strict';
// Who owns what across the app's conversations. Each conversation (several per window, owner "<window>.<session>") has its own
// TerminalManager (its own two terminals and its own run); what must never be shared between two of them is claimed here:
//   ws:<folder>    a run is launching or going in that workspace: a second run there would commit into the same repository, wipe
//                  the first one's message folder and make each run's boundary check see the other's work as a violation
//   thread:<id>    a window's terminals hold that conversation: opening it in a second window would resume the same agent session
//                  in two programs at once
//   run:<id>       the run is live in some window (it is not "interrupted", and nobody else may resume or discard it)
// The claims live in the main process only (the app is single-instance), so a plain map is the whole truth.
const path = require('node:path');
const fs = require('node:fs');

function foldPath(s) {
  s = path.normalize(s);
  if (s.length > path.parse(s).root.length) s = s.replace(/[\\/]+$/, '');
  return process.platform === 'win32' || process.platform === 'darwin' ? s.toLowerCase() : s;
}

// Existing workspaces use their filesystem identity (junctions/symlinks included). Missing paths retain
// lexical normalization for small unit fixtures; launch validation always requires an existing realpath.
function folderKey(p, { allowMissing = true } = {}) {
  const abs = path.resolve(String(p || ''));
  try { fs.lstatSync(abs); return foldPath(fs.realpathSync.native(abs)); }
  catch (e) {
    if (e.code === 'ENOENT' && allowMissing) return foldPath(abs);
    throw e;
  }
}

// The folder as the filesystem spells it (Windows: the real letter case), for paths the app uses or shows. folderKey is only for
// comparing: it is lower-cased on Windows, and a lower-cased workspace leaks into cwd and TEMP, where Codex and Node compare case.
function realFolder(p) {
  const real = fs.realpathSync.native(path.resolve(String(p || '')));
  return real.length > path.parse(real).root.length ? real.replace(/[\\/]+$/, '') : real;
}

function overlaps(a, b) {
  const childOf = (parent, child) => child === parent || child.startsWith(parent.endsWith(path.sep) ? parent : parent + path.sep);
  return childOf(a, b) || childOf(b, a);
}

class Claims {
  constructor() { this.map = new Map(); }        // key -> owner

  // Takes `key` for `owner`. Returns null when it now belongs to `owner` (also when it already did), otherwise the other owner.
  claim(key, owner) {
    if (typeof key === 'string' && key.startsWith('ws:')) {
      const target = key.slice(3);
      for (const [held, holder] of this.map) {
        if (held.startsWith('ws:') && overlaps(held.slice(3), target) && holder !== owner) return holder;
      }
    }
    const holder = this.map.get(key);
    if (holder !== undefined && holder !== owner) return holder;
    this.map.set(key, owner);
    return null;
  }

  // Lets go of `key`, but only when `owner` holds it (a late release never frees someone else's claim).
  release(key, owner) { if (this.map.get(key) === owner) this.map.delete(key); }

  releaseAll(owner) { for (const [k, o] of this.map) if (o === owner) this.map.delete(k); }

  holder(key) {
    if (typeof key === 'string' && key.startsWith('ws:')) {
      const target = key.slice(3);
      for (const [held, holder] of this.map) if (held.startsWith('ws:') && overlaps(held.slice(3), target)) return holder;
      return null;
    }
    const h = this.map.get(key); return h === undefined ? null : h;
  }

  // Every claimed key with the given prefix ('run:', 'thread:'...), as { id, owner }.
  list(prefix) {
    const out = [];
    for (const [k, o] of this.map) if (k.startsWith(prefix)) out.push({ id: k.slice(prefix.length), owner: o });
    return out;
  }
}

const wsKey = (workspace) => 'ws:' + folderKey(workspace);
const threadKey = (id) => 'thread:' + id;
const runKey = (id) => 'run:' + id;

module.exports = { Claims, folderKey, realFolder, wsKey, threadKey, runKey };
