'use strict';

// Batch chunks already in this event task, without a timer that can outlive a hidden window.
function queueTerminalOutput(ctx, sess, role, data, send) {
  sess.pending[role] = (sess.pending[role] || '') + data;
  if (ctx.outputQueued) return;
  ctx.outputQueued = true;
  queueMicrotask(() => {
    ctx.outputQueued = false;
    const current = ctx.sessions.get(ctx.active);
    if (!current || ctx.hidden || ctx.win.isDestroyed() || !ctx.win.isVisible()) return;
    for (const name of Object.keys(current.pending)) {
      const chunk = current.pending[name];
      current.pending[name] = '';
      if (chunk) send(ctx, 'term:data', { role: name, data: chunk, sid: current.sid });
    }
  });
}

module.exports = { queueTerminalOutput };
