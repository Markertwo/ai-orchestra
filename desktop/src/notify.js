'use strict';
// When something needs a person (or a long run ends) while the window is in the background, say so. Pure functions: what to
// say. main.js decides whether to show it (only when the window is not focused).
// How a run ended is worded by shared/conclusion.js, the same rules the window uses for its status and banner: a run that was
// only reviewed (no verify command) is never announced as "verified".
const { conclusionOf, explain } = require('./shared/conclusion');

const ROLE = { lead: '领导', worker: '执行者' };

// where: a short name of the window's project, put in front when more than one window is open ("[todo-cli] ...")
function notificationFor(item, { where = '' } = {}) {
  const n = message(item);
  if (!n || !where) return n;
  return { ...n, title: `[${where}] ${n.title}` };
}

function message(item) {
  if (!item) return null;
  if (item.kind === 'attention') {
    return item.on ? { title: `⏸ ${ROLE[item.role] || item.role}终端在等你`, body: '有一个对话框（信任文件夹 / 权限确认）需要你在终端里回答' } : null;
  }
  const ev = item.ev;
  if (!ev) return null;
  switch (ev.type) {
    case 'run_finished': {
      const c = conclusionOf(ev);
      return { title: c.title, body: c.body || explain(ev.outcome).slice(0, 120) };
    }
    case 'run_held': return { title: `⏸ ${ROLE[ev.role] || ev.role}的账户${ev.kind === 'account' ? '登录失效' : '额度用完'}，运行已暂停`, body: (ev.resets_at ? `约 ${new Date(ev.resets_at).toLocaleString()} 恢复；` : '') + '可以稍后继续，或换一个引擎/模型继续' };
    case 'awaiting_answer': return { title: '❓ 领导有个问题要问你（运行已暂停）', body: String(ev.question || '').replace(/\s+/g, ' ').slice(0, 120) };
    case 'awaiting_confirmation': return { title: '⏸ 领导想派一个任务，等你批准', body: String(ev.task || '').replace(/\s+/g, ' ').slice(0, 120) };
    case 'boundary_violation': return { title: `⛔ ${ROLE[ev.role] || ev.role}越界了`, body: String(ev.detail || '').slice(0, 120) };
    // the lead's update for the person: the run goes on, nothing waits for an answer
    case 'lead_consult': return ev.decision === 'redirect' && ev.applied
      ? { title: '↩ 领导根据你的留言叫停了执行者，重新安排', body: String(ev.summary || '').replace(/\s+/g, ' ').slice(0, 160) }
      : { title: '💬 领导看了你的留言（当前任务继续）', body: String(ev.summary || '').replace(/\s+/g, ' ').slice(0, 160) };
    case 'lead_brief': return { title: '💬 领导同步进展（运行继续）', body: String(ev.text || '').replace(/\s+/g, ' ').slice(0, 160) };
    case 'notice': return ['state_save_failed', 'log_save_failed'].includes(ev.code) ? { title: '⚠ 无法保存运行记录', body: '后续派发已暂停，请检查磁盘空间和目录权限' } : null;
    default: return null;
  }
}

module.exports = { notificationFor };
