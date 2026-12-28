'use strict';
const crypto = require('node:crypto');
const { terminalRoles } = require('./terminal-access');
const { nativeRef, sameRef } = require('./input-ownership');
const { waitForControl, cancelled } = require('./control-wait');
function announce(c, pause) {
  c.saveState();
  c.emitEvent('orchestration_pause', { runId: c.runId, ...pause });
}
function request(c) {
  if (c.stopRequested || c.ac.signal.aborted) throw cancelled();
  if (c.st.orchestrationPause) return { ...c.st.orchestrationPause };
  const pause = {
    pauseId: crypto.randomUUID(), revision: (c.st.pauseRevision || 0) + 1,
    state: 'requested', requestedAt: new Date().toISOString(),
  };
  c.st.pauseRevision = pause.revision;
  c.st.orchestrationPause = pause;
  announce(c, pause);
  return { ...pause };
}
function recover(c) {
  const previous = c.st.orchestrationPause;
  if (!previous) return;
  c.st.pauseRevision = Math.max(c.st.pauseRevision || 0, previous.revision || 0);
  c.st.orchestrationPause = null;
  const pause = request(c);
  c.st.orchestrationPause.recoveredFrom = previous.pauseId;
  c.saveState();
  return pause;
}
function pinSessions(c) {
  return terminalRoles(c).map(role => ({ role, session: c.sessions[role], ref: nativeRef(c.sessions[role]) }));
}
function assertSessions(c) {
  for (const pin of c.pauseSessions || []) {
    const session = c.sessions[pin.role];
    if (session !== pin.session || (pin.ref && !sameRef(pin.ref, nativeRef(session)))) {
      throw new Error('原生会话已改变；不能恢复旧的暂停请求');
    }
    if (session.pending || session.dialog || session.attention || session.rpc?.turn) {
      throw new Error('请先结束当前原生回合或处理原生审批');
    }
  }
}
async function release(c, pauseId, revision) {
  const pause = c.st.orchestrationPause;
  if (!pause || pause.pauseId !== pauseId || pause.revision !== revision || pause.state === 'reconciling') {
    throw new Error('暂停请求已过期，请刷新当前运行');
  }
  if (pause.state === 'held') {
    assertSessions(c);
    pause.state = 'reconciling';
    announce(c, pause);
    try {
      if (!(await c.checkWorkspaceStable('after_orchestration_pause'))) {
        c.stopGraceful();
        return false;
      }
      assertSessions(c);
    } catch (error) {
      pause.state = 'held';
      announce(c, pause);
      throw error;
    }
  }
  c.st.orchestrationPause = null;
  c.pauseSessions = null;
  if (c.model.state === 'PAUSED' && c.model.m.pauseReason === 'orchestration_pause') c.unpause();
  announce(c, { ...pause, state: 'released' });
  for (const done of [...(c.pauseWaiters || [])]) done();
  return true;
}
async function beforeDispatch(c, decision) {
  const pause = c.st.orchestrationPause;
  if (!pause) return false;
  c.gateway.record(decision.decisionId, { kind: 'delegate_batch', round: c.st.round, actionDeferred: true });
  c.pauseSessions = pinSessions(c);
  pause.state = 'held';
  c.pauseFor('orchestration_pause');
  const waiting = waitForControl(c, 'pauseWaiters');
  announce(c, pause);
  await waiting;
  if (c.stopRequested || c.ac.signal.aborted) throw cancelled();
  // the discarded task's experiment never ran: proposing it again is no repeat
  if (Array.isArray(c.st.ledger)) require('./explore').forgetUnsent(c.st.ledger, c.st.round);
  c.st.prompt = require('./protocol').leadNext({ marker: '{{MARKER}}', text:
    'The person paused new dispatches. The previous proposed task was discarded, never sent or counted. ' +
    'Input/workspace reconciliation is complete. Inspect current files and evidence, then issue a NEW decision.' });
  c.st.round++;
  c.saveState();
  return true;
}
module.exports = { request, release, beforeDispatch, recover };
