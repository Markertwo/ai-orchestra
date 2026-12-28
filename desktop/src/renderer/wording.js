(() => {
  'use strict';
  // Fixed wording and number formats of the page: role and engine names, what each notice and result code says, money and token amounts.
  // Nothing here reads the page or the run; app.js and the panels take what they need.
  const ROLES = ['lead', 'worker'];
  const ROLE_LABEL = { lead: '领导', worker: '执行者' };
  // lead / worker, or an extra Worker seat (worker-2 → 执行者 W2)
  const roleName = (role) => ROLE_LABEL[role] || (/^worker-(\d+)$/.test(role || '') ? `执行者 W${role.slice(7)}` : '执行者');
  // Every engine a role can use. Restoring a conversation, an interrupted run or the saved form skips a role whose engine is not
  // listed here and keeps the picker's current engine instead (2026-11-07: an Antigravity worker came back as a Codex worker).
  const ENGINE_LABEL = { claude: 'Claude Code', codex: 'Codex CLI', agy: 'Antigravity CLI' };
  const RESULT = { met: '已满足', not_met: '未满足', blocked: '受阻', waived: '不用做' };
  // How a run ended is worded in one place (../shared/conclusion.js): the status pill, the banner, the list's dot and the desktop
  // notification can never disagree (a run without a verify command is never "verified", an unclean verify is never plain green).
  const { conclusionOf, explain } = window.OrchConclusion;
  const PILL_TONE = { done: 'done', info: 'info', warn: 'warn', bad: 'bad', running: 'running' };
  const BANNER_TONE = { done: 'done', info: 'info', warn: 'warn', bad: 'bad' };
  const DECISION = { delegate: '派活', done: '宣布完成', ask: '问你', blocked: '受阻', checks: '要求检查' };
  const VERIFY = { pass: '通过', fail: '未通过', na: '无验收命令' };
  const PHASE = { initial: '初始状态', after_executor: '执行之后', after_integration: '合并之后', on_done: '领导宣布完成时', resume: '恢复运行时' };
  const LEVEL = { ok: ['ok', '已核实'], warn: ['warn', '与要求不完全一致'], unverified: ['unk', '未能核实'], violation: ['bad', '越界'] };
  const NOTICE = {
    done_verify_failed: '领导说完成了，但验收没有通过 —— 已退回让他继续',
    done_unapproved: '领导宣布完成，却没有批准改动 —— 已退回让他先认真审查',
    empty_task: '领导派了一个空任务 —— 已让他重新给出',
    invalid_decision: '领导的决定块没有通过校验，什么也没执行 —— 已让他改正后重新回答：',
    worker_committed: '执行者自己做了 git 提交（应由 app 提交）—— 它的改动仍会被审查',
    dirty_start: '运行前工作目录里已有未提交的改动 —— 已先单独提交为一个检查点，不会和本次改动混在一起',
    no_progress: '这一轮没有进展（没有文件改动，验收结果也没变）—— 已提醒领导换思路，再来一次就会停止',
    stagnation: '连续多轮没有进展 —— 已自动停止，避免空转烧额度',
    same_engine: '领导和执行者用的是同一种引擎：互相审查的独立性比用两种不同引擎时弱',
    boundary_degraded: '已限制已知的子代理与模型委派入口，并观察本应用拥有的模型进程。普通 MCP 与 Skills 保持可用；未知包装器或远程模型调用可能无法识别。',
    process_observation_unavailable: '暂时无法观察本应用拥有的模型进程树；已知委派入口仍受限制，当前进程观测有缺口。',
    startup_model_process: '终端启动时，CLI 在收到任何输入之前自己启动了一个同名进程 —— 这不是模型发起的委派，终端继续运行；已记录它的启动参数名',
    fast_mode: '快速模式：目标原样交给执行者，App 跑验收；只有验收失败、改动大或执行者报告问题时才请领导',
    fast_escalated: '快速模式：这次需要领导复核 —— 已把执行者第一遍的结果交给领导',
    fast_unavailable: '快速模式没有启用，改走完整流程',
    decision_autofixed: 'app 自动修正了领导决定里的小格式问题，没有整轮退回',
    quota_wait: '额度用完了 —— 运行会等到额度恢复后，在同一会话里接着发同一条消息（可以随时停止）',
    quota_resumed: '额度已恢复，继续同一条消息',
    quota_wait_held: '不再等额度：运行已暂停，可以稍后继续，或者给这个角色换一个引擎/模型继续',
    hold_failed: '运行没能停在可继续的状态，按原方式结束了',
    quota_low: '额度快用完了：长任务中途可能要等额度恢复，或者换个模型',
    native_session_switched: '终端里换成了另一个 Claude 对话（在 Claude 的提示里选了新对话、/clear 或恢复了别的对话）—— app 改为跟随这个对话，之后的消息都发到这里',
    done_no_checklist: '领导宣布完成，但没有给出逐项核对清单 —— 已让他补上',
    done_without_checklist: '领导第二次宣布完成时仍没有核对清单 —— 运行以“未核验”结束，不算完成',
    dialog_waiting: '终端里有一个对话框在等你处理 —— 下一条消息会等你在终端里处理完再发送，app 不会替你选择',
    dialog_cleared: '终端已空出来，消息正在发送',
    environment_limited: '执行者的沙箱不能用管道启动子进程（启动前实测 spawn EPERM）：你选择了仍然启动，两个智能体都已被告知，遇到这类命令会停下来报告，不会反复重试',
    sandbox_elevated: '执行者运行在 Codex 提升沙箱里（启动前实测）：node / git / 测试命令可以正常启动子进程，写入仍然只限工作目录',
    model_mismatch: '⛔ 智能体实际运行的模型不是你选的 —— app 不接受替换，运行已停止；请换成可用的模型再发送',
    decision_duplicate: '领导重复了一个已经执行过的决定 —— 没有再执行一次，已让他给出新的决定',
    checks_request_refused: '领导要求检查的次数已用完 —— 这次没有再跑',
    state_transition_invalid: 'app 内部状态记录出现了一次不合法的跳转（已记录，运行继续）：',
    done_unmet: '领导宣布完成，但自己的核对清单里还有没满足的项 —— 已退回：',
    done_waived: '按你说的，这些要求不做了（交付报告里会列出）：',
    done_waived_unheard: '领导想放弃一些要求，但你在这次运行里没说过不要 —— 已退回：',
    budget_soft: '本次运行的 token 用量已到上限的 80%',
    budget_hard: '本次运行的 token 用量到了上限 —— 已当场中断正在进行的这一步',
    commit_hooks_skipped: '这个仓库的 git 钩子或强制签名让普通提交失败，app 已跳过它们提交（每轮的提交仍然完整）',
    report_failed: '交付报告没能写出',
    verify_touched: '验收命令改动了工作区里的文件（这些改动不属于任何一轮的交付，报告里会列出）：',
    state_save_failed: '运行进度无法保存：后续派发已暂停，请检查磁盘空间和目录权限 —— ',
    state_save_recovered: '运行进度又能正常保存了',
    log_save_failed: '运行日志无法保存：后续派发已暂停，请检查磁盘空间和目录权限',
    log_save_recovered: '运行日志又能正常保存了，之前缺失的事件未自动重建',
    state_recovered: '最新状态无法读取，已从上一个有效备份恢复；最近一步可能未记录，领导会先核对当前工作区。',
    verify_output_failed: '验收完整输出未能保存，请检查运行目录是否可写',
    ask_pushed_back: '领导想问你一个问题，app 先退回给他自己决定（设置里“领导自己拿主意”）；确实离不开你的话他会再问：',
    ask_over_budget: '领导这次运行能问你的问题已经用完了 —— 已退回让他自己决定：',
    worker_wrap_up: '执行者到了单步时间上限 —— app 让它停下并汇报做到了哪里，领导会拿到这份汇报，而不是一份空报告',
    consult_failed: '领导没能马上看你的留言 —— 它会在下一次收到消息时看到',
    provider_busy: '模型服务暂时满载，领导这一步被中断 —— app 不换模型，等一会儿后在同一会话里重发同一条消息',
    notes_undelivered: '你写给领导的话没有送到：运行在领导下一次收到消息之前就结束了。已放回输入框，可以作为下一条发送：',
    explore_repeat: '领导的假设和之前验证过的重复了 —— 已退回让领导换一个，执行者这一轮不用跑（计为一轮无进展）',
    explore_retry: '上一个实验没有真正跑起来，领导把同一个假设重做一次（只允许一次，计为一轮无进展）',
    explore_no_info: '领导报告上一个实验没有带来新信息（计为一轮无进展，再这样会停止）',
  };
  const NOTICE_DETAIL = {
    native_session_switched: (ev) => `（${ev.role === 'lead' ? '领导' : '执行者'}）`,
    fast_escalated: (ev) => (ev.reasons?.length ? `（原因：${ev.reasons.join('；')}）` : ''),
    fast_unavailable: (ev) => (/no check/.test(ev.message || '') ? '（没有可用的验收测试）' : ''),
    decision_autofixed: (ev) => `（${(ev.fixes || []).join('；')}）`,
    quota_wait: (ev) => `（${ev.role === 'lead' ? '领导' : '执行者'}，预计 ${new Date(ev.until).toLocaleString()} 恢复）`,
    // what the terminal asked (conductor-native dialogFacts): its first line, or the last screen line when no dialog was parsed
    dialog_waiting: (ev) => { const q = String((ev.dialog && ev.dialog.question) || '').split('\n')[0] || String(ev.screen_tail || '').split('\n').pop() || ''; return `（${ev.role === 'lead' ? '领导' : '执行者'}${q ? '：' + q.slice(0, 120) : ''}）`; },
    dialog_cleared: (ev) => (Number.isFinite(ev.waited_ms) ? `（等了 ${Math.max(1, Math.round(ev.waited_ms / 60000))} 分钟）` : ''),
    quota_low: (ev) => `（${ev.role === 'lead' ? '领导' : '执行者'}已用 ${ev.percent}% 的${ev.window === 'weekly' ? '每周' : ev.window === '5-hour' ? ' 5 小时' : ''}额度）`,
    startup_model_process: (ev) => `（${ev.role === 'lead' ? '领导' : '执行者'}：${(ev.processes || []).map((p) => p.model + (p.flags ? ' ' + p.flags : '')).join('；')}）`,
    model_mismatch: (ev) => `（${ev.role === 'lead' ? '领导' : '执行者'}：选的是 ${ev.requested}，实际是 ${ev.observed}）`, provider_busy: (ev) => `（第 ${ev.attempt}/${ev.of} 次，等待 ${Math.round((ev.wait_ms || 0) / 1000)} 秒）`, state_transition_invalid: (ev) => ev.message || '', ask_pushed_back: (ev) => String(ev.question || '').slice(0, 300), ask_over_budget: (ev) => String(ev.question || '').slice(0, 300), notes_undelivered: (ev) => (ev.notes || []).join(' / ').slice(0, 300), invalid_decision: (ev) => explain(ev.message), done_unmet: (ev) => (ev.items || []).join('；'), done_waived: (ev) => (ev.items || []).join('；'), done_waived_unheard: (ev) => (ev.items || []).join('；'), verify_touched: (ev) => (ev.files || []).join('、'), state_save_failed: (ev) => ev.detail || '' };
  const VERDICT_CLASS = { done: 'accepted', info: 'reviewed', warn: 'not_done', bad: 'failed' };
  const fmtTokens = (n) => (n == null ? '未计量' : n >= 1e6 ? (n / 1e6).toFixed(2) + 'M' : n >= 1000 ? (n / 1000).toFixed(1) + 'k' : String(n || 0));
  // USD at API prices, as pricing.formatUsd words it (the page cannot load Node modules)
  const fmtUsd = (n) => (n === null || n === undefined || !Number.isFinite(n) ? '—' : n === 0 ? '$0' : n < 0.01 ? '<$0.01'
    : n < 10 ? '$' + n.toFixed(2) : n < 1000 ? '$' + n.toFixed(1) : '$' + Math.round(n).toLocaleString('en-US'));
  function outcomeText(ev) {
    const raw = String(ev.outcome || '');
    switch (ev.status) {
      case 'done': return conclusionOf(ev).body;
      case 'stopped': return '已按你的要求停止';
      case 'sandbox_error': return 'Windows 沙箱无法执行当前工作区的权限配置，命令没有启动。请重新打开终端；如果仍失败，请查看运行日志中的沙箱错误。';
      case 'max_rounds': return '轮数用完了，目标还没有完成';
      case 'executor_failures': return '执行者连续失败，已自动停止';
      case 'quota': return `${/^lead:/.test(raw) ? '领导' : '执行者'}的账户额度用完了，已停止（${raw.replace(/^(lead|worker):\s*/, '')}）。等额度恢复或换一个引擎/模型后再发送`;
      case 'blocked': return '领导需要人工介入：' + raw.replace(/^blocked:\s*/, '');
      default: return explain(raw);
    }
  }
  // m:ss, and h:mm:ss from an hour on ("251:26" read as a clock time)
  const secondsText = (s) => { const pad = (n) => String(Math.floor(n)).padStart(2, '0'); return s >= 3600 ? `${Math.floor(s / 3600)}:${pad((s % 3600) / 60)}:${pad(s % 60)}` : `${Math.floor(s / 60)}:${pad(s % 60)}`; };

  window.OrchWording = { ROLES, ROLE_LABEL, roleName, ENGINE_LABEL, RESULT, PILL_TONE, BANNER_TONE, DECISION, VERIFY, PHASE, LEVEL, NOTICE, NOTICE_DETAIL, VERDICT_CLASS, fmtTokens, fmtUsd, outcomeText, secondsText };
})();
