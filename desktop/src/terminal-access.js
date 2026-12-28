'use strict';

const canonicalRole = role => role === 'worker-1' ? 'worker' : role;
function terminalSession(manager, role) {
  role = canonicalRole(role);
  if (typeof role !== 'string' || !Object.hasOwn(manager.sessions || {}, role)) return null;
  if (role !== 'lead' && role !== 'worker' && !manager.workerRegistry?.has(role)) return null;
  return manager.sessions[role];
}

function terminalRoles(manager) {
  return Object.keys(manager.sessions || {}).filter(role => terminalSession(manager, role));
}

function isTerminalReply(data, origin) {
  if (origin !== 'terminal') return false;
  // + mode reports (DECRQM `ESC[?2026;2$y`) and the kitty keyboard flags report (`ESC[?0u`): the Antigravity CLI asks for both
  // at start-up (measured, agy 1.5.2: `ESC[?2026$p`, `ESC[?2027$p`, `ESC[?u`); the window's answer was taken for typing and
  // requested a takeover of the worker terminal, so the run never sent it its task (real-ui run 20261107-045111-026000).
  const device = '\\x1b\\[(?:[?>]?[\\d;]*c|\\??\\d+;\\d+R|\\??\\d+n|[IO]|\\??\\d+;\\d+\\$y|\\?\\d*u)';
  const rgb = '\\x1b\\](?:10|11|12);rgb:[a-fA-F0-9]{1,4}/[a-fA-F0-9]{1,4}/[a-fA-F0-9]{1,4}(?:\\x07|\\x1b\\\\)';
  return new RegExp(`^(?:${device}|${rgb})+$`).test(data);
}

// SGR (mode 1006) mouse reports. Codex 0.164 turns on any-event tracking (mode 1003, measured): every pointer move over its
// terminal sends one. Moves, drags and the wheel (bits 32 / 64) are passive; a press or release is a click.
// wheel: ticks up minus ticks down (wheelAt: where the last one was); press: a button went down (not a release).
const MOUSE = /\x1b\[<(\d+);(\d+);(\d+)([Mm])/g;
function mouseReport(data, origin) {
  if (origin !== 'terminal' || typeof data !== 'string') return null;
  const reports = [...data.matchAll(MOUSE)];
  if (!reports.length || reports.map(r => r[0]).join('') !== data) return null;
  let wheel = 0, wheelAt = null, press = false;
  for (const [, code, x, y, kind] of reports) {
    const b = Number(code);
    if ((b & 64) && !(b & 128) && (b & 3) < 2) { wheel += (b & 3) ? -1 : 1; wheelAt = [Number(x), Number(y)]; }
    else if (!(b & 96) && kind === 'M') press = true;
  }
  return { passive: reports.every(r => Number(r[1]) & 96), wheel, wheelAt, press };
}
// What brings a transcript scrolled up by `ticks` wheel ticks back to its newest line: as many wheel-down reports, with room for
// output that arrived meanwhile (scrolling past the bottom does nothing).
function wheelToBottom(ticks, [x, y] = [1, 1]) {
  return `\x1b[<65;${x};${y}M`.repeat(Math.min(600, Math.max(0, ticks) * 2 + 60));
}

module.exports = { terminalSession, terminalRoles, isTerminalReply, mouseReport, wheelToBottom, canonicalRole };
