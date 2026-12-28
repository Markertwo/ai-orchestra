// What a finished run amounts to, in ONE place: the status pill, the banner in the log, the dot in the conversation list and the
// desktop notification all say the same thing. Loaded by Node (notify.js) and by the window (a plain <script>), so no requires.
//
// The verdict of the delivery report (report.js verdictOf) decides when there is one:
//   accepted          the lead approved AND the verify command passed on exactly the delivered tree      -> green
//   reviewed          the lead approved, no verify command was set: nothing was checked automatically   -> not green
//   accepted_unclean  verify passed, but on a tree that differed from the delivered commit             -> warning
//   verified          protocol 2: the evidence gate passed (each required requirement shown with app evidence) -> green
//   not_done          any other ending (the status says why)
// Without a report (an old log, a report that could not be written) the same rules are applied to the run's status and outcome.
(function (root, factory) {
  if (typeof module === 'object' && module.exports) module.exports = factory();
  else root.OrchConclusion = factory();
}(typeof self !== 'undefined' ? self : this, function () {
  'use strict';
  // status -> [short label, tone, notification title, notification body]
  const STATUS = {
    max_rounds: ['达到轮数上限', 'warn', '⏹ 轮数用完了', '目标还没有完成'],
    blocked: ['领导受阻，需要人工介入', 'warn', '✋ 领导受阻', '需要你介入'],
    executor_failures: ['执行者连续失败', 'bad', '⚠ 执行者连续失败', '已自动停止'],
    stagnation: ['没有进展，已停止', 'warn', '⚠ 没有进展，已停止', '连续几轮没有改动、验收结果也没变'],
    budget: ['达到 token 上限', 'warn', '⚠ 达到 token 上限', '已停止'],
    cost_limit: ['达到成本上限', 'warn', '⚠ 达到成本上限', '已停止'],
    quota: ['额度用完，已停止', 'bad', '⚠ 额度用完了', '智能体的账户额度用完，已停止'],
    boundary_violation: ['越界，已停止', 'bad', '⛔ 有角色越界，已停止', '请查看“边界核验”'],
    model_mismatch: ['模型被替换，已停止', 'bad', '⛔ 实际运行的模型不是你选的', '已停止：换成可用的模型后重新开始（见交付报告）'],
    stopped: ['已停止', 'warn', '⏹ 已停止', ''],
    error: ['出错', 'bad', '❌ 运行出错', ''],
    transport_error: ['终端连接故障', 'bad', '⚠ 终端连接故障', '任务已停止；检查终端后可继续，不会自动重复派活'],
    account_error: ['账户登录异常', 'bad', '⚠ 账户登录异常', '请在对应终端重新登录后继续'],
    storage_error: ['运行记录保存失败', 'bad', '⚠ 运行记录保存失败', '已停止派发任务，请检查磁盘空间和目录权限'],
    sandbox_error: ['沙箱无法启动', 'bad', '⚠ 沙箱无法启动', 'Windows 沙箱不能执行工作区权限配置，请重新打开终端；若仍失败，请查看运行日志'],
    incomplete: ['未完成', 'warn', '未完成', ''],
    unverified: ['完成但未核验', 'warn', '⚠ 完成但未能核验', '领导宣布完成，但 app 没能找到每条需求的证据（见交付报告）'],
    partial: ['部分完成', 'warn', '◐ 部分完成', '有必需的需求没有完成（见交付报告）'],
    failed: ['无法完成', 'bad', '✖ 领导判定无法完成', '见交付报告里的原因'],
    interrupted: ['已中断，可以继续', 'warn', '已中断', ''],
    held: ['账户用不了，已暂停，可以继续', 'warn', '⏸ 账户额度用完，运行已暂停', '额度恢复后点“继续”，或者给停下的角色换一个引擎/模型继续'],
    running: ['运行中', 'running', '运行中', ''],
  };
  const VERDICT = {
    accepted: { label: '完成', tone: 'done', title: '✅ 任务完成', body: '验收通过，改动已获领导批准' },
    verified: { label: '完成（已核验）', tone: 'done', title: '✅ 任务完成', body: '每条必需需求都有 app 测得的证据，领导已逐条核对' },
    reviewed: { label: '已批准，未经自动验收', tone: 'info', title: '☑️ 领导已批准改动', body: '没有设置验收命令：结果只经过领导审查，没有自动验收' },
    accepted_unclean: { label: '完成，但验收版本与交付不一致', tone: 'warn', title: '⚠ 完成，但验收的不是交付的版本', body: '最后一次验收开始时工作区里有未提交的改动，通过验收的版本不完全等于交付的提交（见交付报告）' },
  };

  // The verdict code of a run: from its report when there is one, otherwise from its status and outcome.
  function verdictCode(status, verdict, outcome) {
    const code = verdict && typeof verdict === 'object' ? verdict.code : verdict;
    if (code && (code in VERDICT || code === 'not_done')) return code;
    if (status !== 'done') return 'not_done';
    return /no verify/.test(String(outcome || '')) ? 'reviewed' : 'not_done';
  }

  // ev: a run_finished event (or a history entry: { status, verdict }). Returns { code, tone, label, title, body }.
  // tone: done | info | warn | bad | running | neutral
  function conclusionOf(ev) {
    const status = String((ev && ev.status) || '');
    let code = verdictCode(status, ev && ev.verdict, ev && ev.outcome);
    if (status !== 'done' || ev?.gate?.pass === false) code = 'not_done';
    if (VERDICT[code]) return { code, ...VERDICT[code] };
    const s = STATUS[status];
    const explicit = ev && ev.verdict && (typeof ev.verdict === 'object' ? ev.verdict.code : ev.verdict);
    if (status === 'done' && explicit === 'not_done') return { code, label: '未完成', tone: 'warn', title: '未完成', body: '' };
    if (status === 'done') return { code, label: STATUS.unverified[0], tone: 'warn', title: STATUS.unverified[2], body: STATUS.unverified[3] };
    return s ? { code, label: s[0], tone: s[1], title: s[2], body: s[3] } : { code, label: status || '结束', tone: 'neutral', title: `运行结束：${status}`, body: '' };
  }

  // The reasons the app records are English (they go into logs and the agents' prompts); what a person reads is said in Chinese.
  // Known reasons are translated, anything else is shown as it was recorded.
  const ROLE = { lead: '领导', worker: '执行者' };
  const REASONS = [
    [/^the lead did not produce a usable decision after (\d+) tries$/, '领导连续 $1 次都没有给出可用的决定块'],
    [/^no reply within (\d+)s \(the terminal may be waiting for you\)$/, '$1 秒内没有回复（终端里可能有东西在等你操作）'],
    [/^no activity for (\d+)s \(the terminal may be waiting for you\)$/, '$1 秒内没有任何动静（终端里可能有东西在等你操作）'],
    [/^still working after (\d+)s, the limit for one turn$/, '一直在忙，但已到单步上限 $1 秒'],
    [/^stopped by the lead after a message from the person$/, '领导看了你的留言后叫停了这一步'],
    [/^it wrote the report below after being stopped$/, '下面的报告是停下之后补写的'],
    [/^Antigravity CLI is running (\S+), not the chosen model (\S+) .*$/,
      (m, got, want) => `Antigravity CLI 实际运行的是 ${got}，不是你选的 ${want}：它不认识这个模型名时会不作提示地换成别的模型。App 已在它动手之前停下，请换一个它列出的模型（agy models）后重新发送`],
    [/^Antigravity CLI ignored the chosen model (\S+) \("not recognized"\)( after it could not reach its service at start-up \(Eligibility check failed\))?.*$/,
      (m, model, offline) => `Antigravity CLI 没有采用你选的模型 ${model}${offline ? '：它启动时连不上自己的服务（Eligibility check failed），请检查网络和登录后重新发送' : '：它说不认识这个模型，请换一个它列出的模型（agy models）'}；App 不在别的模型上继续`],
    [/^the terminal did not become ready: the app could not answer its folder-trust question.*$/, '终端没有就绪：App 没能替你回答“信任此文件夹”的提问。请在终端里选“Yes, I trust this folder”，然后重新发送'],
    [/^the terminal did not become ready.*$/, '终端没有就绪（可能有信任文件夹或登录的对话框在等你）'],
    [/^done \(fast mode: the App checks passed, (\d+) file\(s\) changed, no Lead review\)$/, '完成（快速模式：App 验收通过，改动 $1 个文件，领导没有出场）'],
    [/^the (claude|codex|agy) terminal exited \(code (-?\d+)\)$/, (m, e, c) => `${({ claude: 'Claude Code', codex: 'Codex', agy: 'Antigravity CLI' })[e]} 终端退出了（退出码 ${c}）`],
    [/^the terminal exited before it was ready$/, '终端在就绪之前就退出了'],
    [/^the terminal has exited$/, '终端已经退出'],
    [/^a dialog is waiting for you in the terminal.*$/, '终端里有对话框在等你（信任、权限等），app 没有往里输入'],
    [/^the terminal did not accept the message.*$/, '终端没有接收这条消息（是不是有对话框在等你？）'],
    [/^the message did not show up in the terminal's input box.*$/, '消息没有出现在终端的输入框里（按键可能被菜单或对话框截走了），没有按回车'],
    [/^turn aborted: interrupted by the app$/, '这一步被 app 中断了'],
    [/^turn aborted: cancelled before the message was sent$/, '消息发出之前就取消了'],
    [/^turn aborted: (.+)$/, '这一步被中断：$1'],
    [/^(Claude Code|Codex CLI?) stopped the turn: (.+)$/, '$1 中止了这一步：$2'],
    [/^the worker finished without a report$/, '执行者结束了这一步，但没有写报告'],
    [/^no decision block found$/, '回复里没有决定块'],
    [/^the decision block is not valid JSON \((.+)\)$/, '决定块不是合法的 JSON（$1）'],
    [/^the decision block must be a JSON object$/, '决定块必须是一个 JSON 对象'],
    [/^"decision" must be one of (.+)$/, '"decision" 只能是 $1 之一'],
    [/^"(\w+)" must be a string$/, '"$1" 必须是文字'],
    [/^"approved" must be true or false$/, '"approved" 必须是 true 或 false'],
    [/^"checklist" must be a list$/, '"checklist" 必须是列表'],
    [/^checklist entry (\d+) needs an "item" text$/, '核对清单第 $1 项缺少 "item"'],
    [/^checklist entry (\d+) needs "met": true or false$/, '核对清单第 $1 项缺少 "met"（true / false）'],
    [/^token budget reached \((\d+) of (\d+)\)$/, '达到 token 上限（$1 / $2）'],
    [/^(\d+) consecutive worker failures$/, '执行者连续失败 $1 次'],
    [/^max rounds reached$/, '达到轮数上限'],
    [/^(stopped by user|the run was stopped)$/, '已按你的要求停止'],
    [/^(.+) crossed its boundary: (.+)$/, (m, r, d) => `${ROLE[r] || r}越过了它的边界：${d}`],
  ];
  function explain(text) {
    let t = String(text == null ? '' : text).trim().replace(/^error:\s*/, '');
    let who = '';
    const role = /^(lead|worker):\s*(.*)$/s.exec(t);
    if (role) { who = ROLE[role[1]] + '：'; t = role[2]; }
    for (const [re, to] of REASONS) if (re.test(t)) return who + t.replace(re, to);
    return who + t;
  }

  return { conclusionOf, verdictCode, explain, STATUS, VERDICT };
}));
