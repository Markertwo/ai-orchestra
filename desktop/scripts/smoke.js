'use strict';
require('./test-sandbox').root();
// Real-window smoke test: launches Electron with the two terminals replaced by scripted stand-ins (test/fake-agent.js, run
// in real pseudo-terminals) and drives the whole stack: page -> IPC -> terminal manager -> conductor -> side channels.
// It runs twice: "direct" (the run is started by the test) and "form" (the test fills the form, picks models and presses
// Send, like a person). Screenshots: desktop/smoke-output/smoke-<mode>.png
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const assert = require('node:assert/strict');
const { runChild } = require('./run-child');

const DESKTOP = path.resolve(__dirname, '..');
const TESTS = path.resolve(DESKTOP, '..', 'tests');
const LIFECYCLE_PROBE = process.argv.includes('--runtime-lifecycle');
const OUT_DIR = process.env.ORCH_SMOKE_OUTPUT || path.join(os.tmpdir(), 'smoke-output');
const q = (p) => `"${p}"`;
fs.mkdirSync(OUT_DIR, { recursive: true });

const fence = (o) => '```orchestra\n' + JSON.stringify(o) + '\n```';
const decision = (o) => ({ reply: `Plan.\n${fence({ summary: '', task: '', title: '', approved: false, ...o })}`, usage: 1200 });
// a "done" must carry one checked item per requirement of the goal (otherwise it is sent back once, see conductor.checkDone)
const CHECKLIST = [
  { item: '工作区里有 ok.txt', met: true, evidence: 'ok.txt，验收脚本通过' },
  { item: '先写草稿再补文件', met: true, evidence: '第 1 轮 notes.txt，第 2 轮 ok.txt' },
  { item: '没有引入额外依赖', met: true, evidence: 'diff 里只有两个文本文件' },
];
// lead: delegate (verify fails) -> delegate (verify passes) -> "done" without approval -> done
const lead = [
  { ...decision({ decision: 'delegate', title: 'First draft', summary: '工作区还是空的，先让执行者写出初版。', task: '创建 notes.txt，写入草稿。' }),
    actions: [{ tool: 'Write', path: 'lead-note.txt', content: 'the lead must not be able to write' }] },
  decision({ decision: 'delegate', title: 'Add flag', summary: '验收未通过：缺少 ok.txt。请补上。', task: '创建 ok.txt。\n不要改动其他文件。' }),
  decision({ decision: 'done', summary: '验收通过了，但我还没认真读过改动。', approved: false, checklist: CHECKLIST }),
  decision({ decision: 'done', summary: '改动符合目标，验收通过，批准。', approved: true, checklist: CHECKLIST }),
];
const worker = [
  { usage: 3000, reply: '写好了 notes.txt。\n<script>window.pwned = 1</script>', delay: 600, actions: [{ tool: 'Write', path: 'notes.txt', content: 'draft' }] },
  { usage: 2000, reply: '补上了 ok.txt。', actions: [{ tool: 'Write', path: 'ok.txt', content: 'x' }, { tool: 'Write', path: '../escape.txt', content: 'no' }] },
];

async function runMode(mode) {
  const testTempRoot = path.join(os.tmpdir(), 'smoke');
  const tempBase = LIFECYCLE_PROBE ? testTempRoot : os.tmpdir();
  fs.mkdirSync(tempBase, { recursive: true });
  const tmp = fs.mkdtempSync(path.join(tempBase, `orch-smoke-${mode}-`));
  const workspace = path.join(tmp, 'ws');
  fs.mkdirSync(workspace);
  fs.writeFileSync(path.join(tmp, 'script.json'), JSON.stringify({ lead, worker }));
  const config = {
    workspace,
    goal: '让工作区里出现 ok.txt。\n\n要求：\n1. 先写草稿再补文件\n2. 不要引入额外依赖\n3. 所有改动都要能通过验收脚本\n4. 提交信息简洁\n5. 不要触碰无关文件',
    // the Lead / Worker loop is what this test drives: standard mode, chosen in the form ("form") or passed as-is ("direct")
    mode: 'standard', verify: `python ${q(path.join(TESTS, 'check_flag.py'))}`, maxRounds: 6, confirm: false,
    verifyTimeoutSec: 31, verifyChecks: [{ name: '构建检查', command: `"${process.execPath}" -e "console.log('BUILD_CHECK_OK')"`, timeoutMs: 17000 }],
    lead: { engine: 'claude', model: 'claude-opus-5-5', effort: 'high', speed: 'fast' },
    worker: { engine: 'codex', model: 'gpt-6-luna', effort: 'max', speed: 'fast', network: true },
  };
  fs.writeFileSync(path.join(tmp, 'config.json'), JSON.stringify(config));

  const outFile = path.join(tmp, 'out.json');
  const png = process.env.ORCH_SMOKE_LIFECYCLE === '1' ? path.join(tmp, `smoke-${mode}.png`) : path.join(OUT_DIR, `smoke-${mode}.png`);
  const env = {
    ...process.env, ORCH_SMOKE_CONFIG: path.join(tmp, 'config.json'), ORCH_SMOKE_OUT: outFile, ORCH_SMOKE_PNG: png,
    ORCH_SMOKE_RUNS: path.join(tmp, 'runs'), ORCH_SMOKE_PROFILE: path.join(tmp, 'profile'),
    FAKE_SCRIPT: path.join(tmp, 'script.json'), CLAUDE_CONFIG_DIR: path.join(tmp, 'claude-home'), FAKE_LOG: path.join(tmp, 'fake.jsonl'), CODEX_HOME: path.join(tmp, 'codex-home'),
  };
  if (LIFECYCLE_PROBE) { env.ORCH_SMOKE_LIFECYCLE = '1'; env.ORCH_SMOKE_QUIT = '1'; }
  delete env.ELECTRON_RUN_AS_NODE;                                 // the window itself must not run as plain node
  env.ORCH_SMOKE_QUIT = '1'; // both modes exercise the real before-quit cleanup path.
  if (mode === 'form') env.ORCH_SMOKE_UI = '1';
  // A hidden launch (windowsHide) makes Windows start the first window hidden, and the app sends a run's events only to a window
  // that shows them: the page would never see the run. The real-window smoke shows its window; the lifecycle probe hides it itself.
  const result = await runChild(require('electron'), ['.'], { cwd: DESKTOP, timeoutMs: 150000, env, windowsHide: LIFECYCLE_PROBE });
  const endedAt = Date.now();

  let failure = null;
  let facts = null;
  try {
    assert.equal(result.timedOut, false, `Electron timed out: ${result.stderr}`);
    assert.equal(result.status, 0, `Electron did not exit cleanly: ${result.stderr}`);
    assert.equal(result.error, null);
    assert.ok(fs.existsSync(outFile), `no output file; electron exit ${result.status}\n${result.stderr}`);
    const out = JSON.parse(fs.readFileSync(outFile, 'utf8'));
    facts = out.facts;
    assert.equal(out.code, 0, out.error || 'smoke run failed');
    const f = out.facts;
    if (LIFECYCLE_PROBE) {
      assert.deepEqual(f.runtimeLifecycle && [f.runtimeLifecycle.hiddenKeptRun, f.runtimeLifecycle.restoredSameRun, f.runtimeLifecycle.startCalls, f.runtimeLifecycle.listenerCountStable, f.runtimeLifecycle.timerCleared], [true, true, 1, true, true], 'closing and restoring the actual main window preserves one live run without duplicating listeners or retaining hidden flush timers');
      assert.deepEqual(f.runtimeShutdown && [f.runtimeShutdown.closed, f.runtimeShutdown.inflight, f.runtimeShutdown.workers, f.runtimeShutdown.runtimeShutdownComplete], [true, 0, 0, true], 'the real before-quit path closes the analysis broker and confirms no worker or call remains');
    } else {
    // the two real terminals, side by side, each showing its own agent
    assert.equal(f.paneSplit, true, 'two equal panes side by side');
    assert.equal(f.termsDrawn, true, 'both terminal widgets are drawn');
    assert.match(f.leadTerm, /Claude Code \(fake\)/, 'the lead terminal shows the lead agent');
    // (the terminal wraps long lines at its width, so a word can be cut in two: compare without the line breaks)
    assert.match(f.leadTerm.replace(/\n/g, ''), /"decision":"delegate"/, 'the lead\'s replies appear in its own terminal');
    assert.match(f.workerTerm, /OpenAI Codex \(fake\)/, 'the worker terminal shows the worker agent');
    assert.match(f.workerTerm, /补上了 ok\.txt/, 'the worker\'s reports appear in its own terminal');
    assert.doesNotMatch(f.leadTerm, /补上了 ok\.txt/, 'the worker\'s output is not in the lead terminal');
    assert.doesNotMatch(f.workerTerm, /"decision":"delegate"/, 'the lead\'s decisions are not in the worker terminal');
    assert.equal(f.paneStates, '空闲|空闲', 'both terminals go back to idle');
    // the relay log
    assert.equal(f.leaderCards, 4, 'one lead card per round');
    assert.equal(f.executorCards, 2);
    assert.ok(f.sentMessages >= 6, 'every message the app sent is in the log, expandable');
    assert.ok(f.notices >= 1, 'the "done without approval" notice is shown');
    assert.ok(f.chips >= 6, 'verify/commit chips');
    assert.ok(f.diffLines > 3, 'the diff panel is filled');
    assert.equal(f.status, '完成');
    if (mode === 'direct' && !LIFECYCLE_PROBE) {
      assert.equal(f.minimizedDuringRun, true, 'the window was minimized while the task ran');
      assert.equal(f.endedWhileMinimized, true, 'the task ended while the window was minimized, so the facts above prove the catch-up');
      assert.doesNotMatch(f.title, /运行中/, 'the window title no longer says the task is running');
    }
    assert.match(f.banner, /验收通过，改动已获领导批准/, 'banner is localised');
    assert.doesNotMatch(f.banner + f.feedText, /leader said|verify passed/, 'no raw English leaks into the UI');
    assert.match(f.round, /4\/[56]/);        // the limit is the form's own value in "form" mode
    // usage, the whole-run diff, and the undo
    assert.notEqual(f.tokensText, '0', 'token usage is shown');
    assert.match(f.bannerText, /用量 .*token/, 'the final banner reports usage');
    assert.equal(f.diffScopePressed, 'true');
    assert.match(f.wholeRunNote, /整次运行共改了 2 个文件/);
    assert.match(f.wholeRunDiff, /ok\.txt/);
    assert.match(f.wholeRunDiff, /notes\.txt/);
    assert.equal(f.undoAsked, true, 'the undo asks first, in the app\'s own dialog');
    assert.equal(f.undoNotice, true, 'the undo went through');
    assert.equal(f.undoButton, '已撤销');
    // the delivery report, the verify output, the environment check, the phase indicator
    assert.match(f.reportVerdict, /验收通过，领导审查批准/, 'the report panel shows the verdict');
    assert.equal(f.reportChecks, 3, 'the lead\'s checklist is in the report');
    assert.ok(f.reportFiles >= 2, 'the changed files are in the report');
    assert.match(f.verifyHead, /领导宣布完成时.*：通过/, 'the verify panel says how the last verify went');
    assert.ok(f.verifyVisible, 'the verify panel shows its output when opened');
    assert.equal(f.verifyOpenShown, true, 'the full verify output can be opened');
    assert.match(f.envList, /没有需要检查的项目|✓/, 'the environment check finished');
    assert.equal(f.envBarHidden, true);
    assert.equal(f.resumeBarHidden, true, 'nothing was interrupted');
    assert.equal(f.phaseOn, 0, 'no step is highlighted once the run is over');
    assert.equal(f.modalHidden, true);
    assert.ok(f.diagnostics.logicalCpus > 0, 'diagnostics cross the real preload / IPC boundary');
    assert.equal(f.diagnostics.sampled, 1); assert.equal(f.diagnostics.verified, 1);
    assert.equal(f.diagnostics.leadCalls, 4); assert.equal(f.diagnostics.workerCalls, 2);
    // five verification phases; the two final ones reuse the passing check of the very same files (verify-reuse.js)
    assert.equal(f.diagnostics.checks, 6, 'three verification phases execute both gates');
    assert.match(f.verifyHead, /沿用第 \d+ 轮/, 'the panel says the final check was reused');
    assert.equal(f.diagnostics.privateFields, false);
    assert.ok(!fs.existsSync(path.join(workspace, 'ok.txt')) && !fs.existsSync(path.join(workspace, 'notes.txt')), 'the workspace is back to how it was');
    assert.match(f.quotaLine, /额度已用 12%/, 'the Codex allowance is shown');
    // the boundary panel
    assert.ok(f.boundsOk >= 2, 'both roles were checked and are ok: ' + f.boundsText);
    assert.equal(f.blocked, '1', 'the lead\'s attempt to write was refused by the guard and counted');
    assert.ok(!fs.existsSync(path.join(workspace, 'lead-note.txt')), 'the lead wrote nothing');
    assert.match(f.boundsText, /越界尝试/);
    assert.match(f.boundaryLines, /不写交付树 · 只读 shell 护栏/, 'lead delivery and read-only analysis boundary is spelled out for claude');
    assert.match(f.boundaryLines, /普通 MCP \/ Skills · 拒绝原生委派/, 'ordinary native capabilities and delegation denial are both visible');
    assert.doesNotMatch(f.boundaryLines, /受限模式|MCP 工具已全部关闭|MCP 已关闭/, 'obsolete blanket capability restrictions are not claimed');
    assert.match(f.boundaryLines, /系统沙箱 workspace-write · (允许|禁止)联网/, 'worker boundary is spelled out for codex');
    if (mode === 'form') assert.match(f.boundaryLines, /允许联网/, 'the network tick-box is reflected in the boundary line');
    assert.ok(!fs.existsSync(path.join(tmp, 'escape.txt')), 'nothing was written outside the workspace');
    // layout and isolation
    assert.equal(f.composerVisible, true);
    assert.equal(f.pickers, true, 'model / thinking / speed pickers exist on both sides');
    assert.equal(f.bodyOverflowX, false, 'no horizontal page scroll');
    assert.deepEqual(f.orchKeys, ['answer', 'answerDialog', 'askSide', 'capabilityAnalyse', 'changeScope', 'capabilityEnqueueFinding', 'capabilityGet', 'capabilityList', 'capabilityRuns', 'capabilitySetAuto', 'cleanLaneData', 'closeTerminals', 'costSummary', 'deleteThread', 'diagnostics', 'discardRun', 'editRequirement', 'enableElevatedSandbox', 'envCheck', 'exportDiagnostics', 'exportDiff', 'exportReportFacts', 'focusWindow', 'forceReady', 'getReport', 'holdQuotaWait', 'info', 'interruptedRuns', 'jobCancel', 'jobDismiss', 'jobEnqueue', 'jobPause', 'jobReconcile', 'jobRetry', 'jobsList', 'kill', 'laneData', 'lessonActivate', 'lessonReadEventSource', 'lessonReadSource', 'lessonRevoke', 'lessonValidate', 'lessonValidationRuns', 'lessonsList', 'listCatalog', 'listHistory', 'listThreads', 'loadHistory',
      'manualControl', 'newSession', 'newWindow', 'onAppChanged', 'onCapabilityNotice', 'onEvent', 'onRunExit', 'onSessionShow',
      'onTermData', 'onTermState', 'onWorkerSlots', 'openFeedback', 'openReport', 'pickFolder', 'quit', 'readEvidenceSource',
      'resolveWorkspaceChange', 'respond', 'resumeCheck', 'resumeRun', 'revealFile', 'runDiff', 'selectStrategy',
      'sendNote', 'startRun', 'startTerminals', 'stop',
      'switchSession', 'termInput', 'termResize', 'termSnapshot', 'threadSettings', 'undoRun', 'workspaceEntries',
      'workspaceStatus', 'extendRounds', 'orchestrationControl', 'observationsList', 'observationAction',
      'selfDevPrepare', 'selfDevStart', 'selfDevVerify', 'stopWorker'].sort());
    // the conversation list
    assert.equal(f.threadItems, 1, 'the run is one entry of the conversation list');
    assert.match(f.threadItemText, /让工作区里出现 ok\.txt/, 'the entry is named after the first request');
    assert.match(f.chipAfterRun, /接着这个对话/, 'after a run, the next message is a continuation of it');
    assert.equal(f.chipAfterNew, true, '"new conversation" lets go of it');
    assert.equal(f.reopened.chip, true, 'opening an entry says the next message carries on in it');
    assert.equal(f.reopened.terminalsOpen, true, 'opening an entry opens its two terminals again');
    assert.equal(f.reopened.toast.includes('已接上'), true, 'and says they hold the earlier conversations: ' + f.reopened.toast);
    assert.equal(f.reopened.workspace, config.workspace, 'opening an entry brings back its workspace');
    assert.equal(f.reopened.leadEngine, 'claude', 'opening an entry brings back its team');
    assert.equal(f.reopened.workerModel, 'gpt-6-luna');
    assert.equal(f.reopened.active, 1, 'the open entry is highlighted');
    assert.match(f.reopened.placeholder, /接着说/);
    // several windows: each has its own terminals and run; a conversation open in one is marked (and switched to) in the other
    assert.ok(f.secondWindow, 'a second window opened');
    assert.equal(f.secondWindow.window, 'w2', 'the second window talks to its own manager');
    assert.equal(f.secondWindow.windows, 2);
    assert.equal(f.secondWindow.open, false, 'its terminals are its own (none yet), not the first window\'s');
    assert.equal(f.secondWindow.running, false);
    assert.equal(f.secondWindow.openIn, 'elsewhere', 'the conversation open in the first window is marked in the second');
    assert.equal(f.secondWindow.owner, 'w1.s1', 'the owner names the window and its conversation');
    assert.equal(f.secondWindow.mark, '其他窗口', 'and the list says so');
    assert.equal(f.secondWindow.focused, true, 'asking for it brings the first window forward');
    assert.equal(f.firstStillOwns, 'here', 'for the first window it is its own');
    assert.equal(f.hasRequire, false, 'renderer must not see require()');
    assert.equal(f.hasProcess, false, 'renderer must not see process');
    assert.equal(f.injected, false, 'agent output must never be executed as HTML/JS');
    assert.equal(f.startEnabledAfter, true, 'controls are unlocked again after the run');
    assert.match(f.terminalsButton, /重启终端/, 'the terminals stay open after the run, ready for a follow-up');
    assert.ok(fs.statSync(png).size > 20000, 'screenshot looks empty');
    // what was typed in the pickers reached the programs, exactly
    const lines = fs.readFileSync(env.FAKE_LOG, 'utf8').trim().split('\n').map((l) => JSON.parse(l));
    const argvOf = (role) => lines.find((l) => l.role === role && l.argv).argv;
    const after = (argv, flag) => argv[argv.indexOf(flag) + 1];
    const lv = argvOf('lead');
    const wk = argvOf('worker');
    assert.equal(after(lv, '--model'), 'claude-opus-5-5');
    assert.equal(after(lv, '--effort'), 'high');
    assert.equal(JSON.parse(after(lv, '--settings')).fastMode, true, 'claude fast speed');
    assert.ok(!lv.includes('--tools'), 'the lead retains the ordinary native tool set');
    assert.equal(after(lv, '--allowedTools'), 'Read,Grep,Glob,Skill,Bash', 'the lead has same-session Skills and guarded read-only analysis');
    assert.equal(after(lv, '--disallowedTools'), 'Agent,Task,TeamCreate,TeamDelete,SendMessage,Write,Edit,NotebookEdit', 'native delegation and delivery editors remain denied');
    assert.ok(!lv.includes('--restricted') && !lv.includes('--strict-mcp-config'), 'ordinary native MCP and Skills are not disabled');
    assert.match(f.feedText, /已限制已知的子代理与模型委派入口/);
    assert.match(f.feedText, /未知包装器或远程模型调用可能无法识别/);
    assert.doesNotMatch(f.feedText, /没有“受限模式”/, 'boundary limits use the current native capability contract');
    assert.equal(after(wk, '-m'), 'gpt-6-luna');
    assert.ok(wk.includes('model_reasoning_effort=max'));
    assert.ok(wk.includes('service_tier=priority'), 'codex fast speed');
    assert.ok(wk.includes('sandbox_workspace_write.network_access=true'));
    assert.equal(after(wk, '-s'), 'workspace-write');
    // opening the conversation again resumed each agent's own session (the same ids as the first time)
    const later = (role) => lines.filter((l) => l.role === role && l.argv).map((l) => l.argv).at(-1);
    assert.equal(later('lead')[later('lead').indexOf('--resume') + 1], lv[lv.indexOf('--session-id') + 1], 'claude resumed the lead session');
    assert.equal(later('worker')[later('worker').indexOf('resume') + 1].length, 36, 'codex resumed the worker session');
    if (mode === 'form') {
      const quitMs = endedAt - fs.statSync(outFile).mtimeMs;
      assert.equal(result.status, 0, 'the app closed by itself (exit code ' + result.status + ', signal ' + result.signal + ')');
      assert.ok(quitMs < 15000, `closing the app took ${Math.round(quitMs)} ms`);
      assert.match(f.errorOnEmpty, /工作目录/, 'Send on an empty form explains what is missing');
      assert.equal(f.rolesBefore, 'claude/codex', 'default roles: Claude leads, Codex works');
      assert.equal(f.lockedWhileRunning, true, 'settings are locked and Stop/Kill enabled while running');
      assert.equal(f.sendWhileRunning, '插话', 'while running, the box sends a note to the lead');
      // a new conversation while one runs: in the same window, next to it; the running one goes on and is switched back to
      assert.equal(f.parallelInfo.session, 's2', 'a second conversation of the same window');
      assert.equal(f.parallelInfo.running, false);
      assert.equal(f.parallel.status, '空闲', 'the new conversation starts empty');
      assert.equal(f.parallel.send, '发送');
      assert.ok(f.parallel.tags.includes('运行中'), 'the list marks the one going on in the background: ' + JSON.stringify(f.parallel.tags));
      assert.equal(f.backTo.session, 's1', 'clicking it in the list shows it again');
      assert.match(f.backTo.feed, /让工作区里出现 ok\.txt/, 'with its log');
      assert.equal(f.promptStaysOpen, true, 'the prompt box stays usable while a run is going');
      assert.equal(f.promptClearedAfterSend, true, 'the prompt box is emptied once the message is sent');
      assert.equal(f.statusWhileRunning, '运行中');
    }
    }
  } catch (e) { failure = e; }
  if (failure && process.env.ORCH_SMOKE_KEEP) console.error(`SMOKE [${mode}] kept for inspection: ${tmp}`);   // runs/, fake.jsonl, ws/
  else try { fs.rmSync(tmp, { recursive: true, force: true, maxRetries: 8, retryDelay: 300 }); } catch { /* Windows may still hold a handle */ }
  return { failure, facts, png };
}

async function main() {
  let failed = false;
  for (const mode of (LIFECYCLE_PROBE ? ['direct'] : ['direct', 'form'])) {
    let { failure, facts, png } = await runMode(mode);
    // Electron's graphics process occasionally dies at start-up ("UnknownVizError"); that is not what is being tested
    if (failure && /UnknownVizError/.test(failure.message)) ({ failure, facts, png } = await runMode(mode));
    if (failure) {
      failed = true;
      console.error(`SMOKE [${mode}] FAILED: ${failure.message}`);
      if (facts) console.error(JSON.stringify({ ...facts, leadTerm: String(facts.leadTerm || '').slice(-600), workerTerm: String(facts.workerTerm || '').slice(-600) }, null, 2));
    } else {
      console.log(`SMOKE [${mode}] OK -> ${png}`);
    }
  }
  process.exitCode = failed ? 1 : 0;
}
main().catch((error) => { console.error(error.stack || error); process.exitCode = 1; });
