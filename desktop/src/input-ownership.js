'use strict';
const crypto = require('node:crypto');
const { terminalSession, canonicalRole } = require('./terminal-access');
const { waitForControl, cancelled } = require('./control-wait');
const nativeRef = session => session?.agentRef?.() || null;
const sameRef = (a, b) => Boolean(a?.id && b?.id && a.id === b.id && a.engine === b.engine);
function announce(c, control, owner, message) {
  c.saveState();
  c.emitEvent('manual_control', { ...control, owner, message });
}
function request(c, role) {
  role = canonicalRole(role);
  const session = terminalSession(c, role);
  if (!session || c.stopRequested || ['exited', 'closed'].includes(session.state)) throw new Error('当前会话不能接管');
  if (c.awaiting || session.dialog || c.nativeWaits?.size) throw new Error('请先处理当前确认或原生审批');
  if (c.st.manualControl) {
    if (c.st.manualControl.role !== role) throw new Error('请先归还当前接管会话的输入');
    return { ...c.st.manualControl };
  }
  c.st.manualControl = { role, requestId: crypto.randomUUID(), state: 'requested' };
  announce(c, c.st.manualControl, 'person', '接管已请求；当前原生回合结束后在安全点交出输入。');
  return { ...c.st.manualControl };
}
async function wait(c) {
  c.assertPersistence();
  if (c.stopRequested || c.ac.signal.aborted) throw cancelled();
  const control = c.st.manualControl;
  if (!control) return;
  const session = terminalSession(c, control.role);
  if (control.state === 'requested' && !session?.pending && !session?.dialog) {
    control.state = 'active';
    control.nativeRef = nativeRef(session);
    c.manualSession = session;
    c.pauseFor('manual_takeover');
    announce(c, control, 'person', '用户已接管；自动发送暂停。恢复编排前将核对原生会话和工作区。');
  }
  await waitForControl(c, 'manualWaiters');
  if (c.st.manualControl) return wait(c);
}
function owns(c, role, session) {
  const control = c?.st.manualControl;
  return control?.state === 'active' && control.role === canonicalRole(role) && c.manualSession === session &&
    sameRef(control.nativeRef, nativeRef(session));
}
async function release(c, requestId) {
  const control = c.st.manualControl;
  if (!control || control.requestId !== requestId || control.state !== 'active') {
    throw new Error('接管请求已过期或当前回合尚未结束');
  }
  const session = terminalSession(c, control.role);
  if (!owns(c, control.role, session)) throw new Error('原生会话已改变或身份未知；保持暂停，请核对后停止本次运行');
  if (session.pending || session.dialog || session.attention || session.rpc?.turn) {
    throw new Error('请先结束手工回合并处理原生审批，再恢复编排');
  }
  control.state = 'reconciling';
  announce(c, control, 'app', '正在核对原生会话与当前文件；尚未恢复自动发送。');
  try {
    if (!(await c.checkWorkspaceStable('after_manual_control'))) {
      c.stopGraceful();
      return false;
    }
    if (c.manualSession !== session || !sameRef(control.nativeRef, nativeRef(session))) {
      throw new Error('核对期间原生会话发生变化，不能恢复自动发送');
    }
    c.st.leadNote += `\n\nThe person manually controlled the ${control.role} terminal. ` +
      'The same native session is retained. Inspect current files and evidence; do not replay an old task.';
    c.st.manualControl = null;
    c.manualSession = null;
    if (c.model.state === 'PAUSED' && c.model.m.pauseReason === 'manual_takeover') c.unpause();
    announce(c, { ...control, state: 'released' }, 'app', '会话和文件核对完毕，继续编排。');
    for (const done of [...(c.manualWaiters || [])]) done();
    return true;
  } catch (error) {
    control.state = 'active';
    announce(c, control, 'person', '核对未完成，接管仍保留；请处理原因后重试。');
    throw error;
  }
}
module.exports = { request, wait, release, owns, nativeRef, sameRef };
