(() => {
  'use strict';
  // The list of conversations on the left.
  // Split from app.js: what it shares with the rest of the page is on O (window.OrchApp), see docs/ENGINEERING.md.
  const O = window.OrchApp || (window.OrchApp = {});
  const { $, el } = window.OrchDom;
  const { conclusionOf } = window.OrchConclusion;
  const { fmtUsd } = window.OrchWording;
  Object.assign(O, { ago, renderHistory });

  // "刚刚 / 5 分钟 / 3 小时 / 昨天 / 10/3": one short word, like the chat lists of the Claude / Codex desktop apps
  function ago(ms) {
    const d = Date.now() - ms;
    if (d < 60000) return '刚刚';
    if (d < 3600000) return `${Math.floor(d / 60000)} 分钟`;
    if (d < 86400000) return `${Math.floor(d / 3600000)} 小时`;
    if (d < 2 * 86400000) return '昨天';
    const t = new Date(ms);
    return `${t.getMonth() + 1}/${t.getDate()}`;
  }

  // The list: one line per conversation (its title and how long ago), grouped by project folder, newest first. Only a conversation
  // that needs attention says anything more (a dot, and "继续" for one that was interrupted).
  function renderHistory() {
    const box = $('h-list');
    const list = O.threads;                                       // already searched (all requests of every conversation) by the app
    box.replaceChildren();
    if (!list.length) { box.append(el('div', 'history-empty', O.threadQuery ? '没有匹配的对话' : '还没有对话。发送第一个目标后，它会出现在这里。')); return; }
    const groups = new Map();                                   // project folder -> its conversations (the list is newest first already)
    for (const t of list) {
      const name = t.folder || '（未知文件夹）';
      const key = name.toLowerCase();                           // Windows folders: one group whatever the letter case
      if (!groups.has(key)) groups.set(key, { folder: name, items: [] });
      groups.get(key).items.push(t);
    }
    for (const { folder, items } of groups.values()) {
      box.append(el('div', 'history-group', folder));
      for (const t of items) {
        const c = conclusionOf(t);
        const kind = c.tone;
        const item = el('div', 'history-item' + (O.currentThread && O.currentThread.id === t.id ? ' active' : ''), '');
        item.setAttribute('role', 'listitem');
        item.tabIndex = 0;
        const lastLine = t.runCount > 1 && t.lastGoal && t.lastGoal !== t.title ? `\n最近：${t.lastGoal}` : '';
        const elsewhere = t.openIn === 'elsewhere' || t.runningIn === 'elsewhere';
        const background = t.openIn === 'background' || t.runningIn === 'background';
        const cost = typeof t.cost === 'number' ? `\n${t.unmeasuredCostRuns ? '已计量部分' : '成本'} ${fmtUsd(t.cost)}（按 API 价格折算）${t.unmeasuredCostRuns ? `；另有 ${t.unmeasuredCostRuns} 次未计量` : ''}` : t.cost === null ? '\n成本未计量' : '';
        item.title = `${t.title || '（没有目标）'}${lastLine}\n${t.workspace || ''}\n${c.label}${t.runCount > 1 ? ` · 共 ${t.runCount} 条` : ''}${cost}` +
          `${background ? '\n在后台进行：点击切换过去（它不会因此停下）' : elsewhere ? '\n在另一个窗口里打开着：点击切换过去' : ''}`;
        // where it is: running in the background of this window, waiting for you, open in another window
        const here = t.openIn === 'here' || t.runningIn === 'here';
        const tag = t.needsYou && !here ? el('span', 'where need', '需要你')
          : t.runningIn === 'background' ? el('span', 'where running', '运行中')
            : t.runningIn === 'elsewhere' ? el('span', 'where running', '运行中 · 其他窗口')
              : t.openIn === 'elsewhere' ? el('span', 'where', '其他窗口') : null;
        item.append(
          ...(kind === 'done' ? [] : [el('span', 'sdot ' + kind)]),
          el('span', 'history-goal', t.title || '（没有目标）'),
          ...(tag ? [tag] : []),
          el('span', 'when', ago(t.mtimeMs)),
        );
        if (t.status === 'interrupted') {
          const go = el('button', 'link', '继续');
          go.type = 'button';
          go.addEventListener('click', (e) => { e.stopPropagation(); O.resumeRun(t.latestRunId); });
          item.append(go);
        }
        // ⋯ on hover (or a right click), as in the Claude app: what can be done with the conversation
        const more = el('button', 'item-more', '⋯');
        more.type = 'button';
        more.title = '更多操作';
        more.setAttribute('aria-label', '对话操作');
        more.setAttribute('aria-haspopup', 'menu');
        more.setAttribute('aria-expanded', 'false');
        more.addEventListener('click', (e) => { e.stopPropagation(); O.openThreadMenu(t, more); });
        item.addEventListener('contextmenu', (e) => { e.preventDefault(); O.openThreadMenu(t, more); });
        item.append(more);
        const open = () => O.openThread(t.id);
        item.addEventListener('click', open);
        item.addEventListener('keydown', (e) => { if (e.target === item && (e.key === 'Enter' || e.key === ' ')) { e.preventDefault(); open(); } });
        box.append(item);
      }
    }
    if (O.threadsMore) {
      const more = el('button', 'history-more', '加载更多对话');
      more.type = 'button';
      more.addEventListener('click', () => { O.threadLimit += O.PAGE; O.refreshHistory(); });
      box.append(more);
    }
  }
  // What this part did at load, in the same place in the page's start-up: app.js calls it there.
  O.initThreadList = () => {

  // ---- the list of conversations (left side, like the chat list of the Claude / Codex desktop apps) -------------------
  // One entry = one conversation: the requests sent one after another in the same workspace. Opening it shows what happened and
  // brings back its workspace and team, so the next message simply carries on.
  O.threads = [];
  O.currentThread = null;                   // the conversation the next message joins: { id, workspace, title, runIds } or null
  O.viewingId = null;                       // the run shown in the log panel right now
  O.samePath = (a, b) => { const n = (x) => String(x || '').trim().replace(/[\\/]+$/, '').replace(/\//g, '\\').toLowerCase(); return n(a) === n(b); };

  O.initRequirements();                       // requirements.js

  O.initConversationOpen();                       // conversation-open.js
  };
})();
