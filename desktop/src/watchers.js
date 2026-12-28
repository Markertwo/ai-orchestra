'use strict';
// Side channels: how the app learns what an interactive agent is doing WITHOUT reading its screen.
//   Claude Code -> hook events appended to a file (SessionStart, UserPromptSubmit, Stop with the last reply)
//   Codex CLI   -> its own session log (rollout-*.jsonl): task_started / task_complete with the last agent message
// Both are poll-tailed files, so they work the same for real CLIs and for the test fakes.
const { EventEmitter } = require('node:events');
const fs = require('node:fs');
const path = require('node:path');
const { claudeMessageParts, codexCostParts, agyCostParts } = require('./pricing');
const { emptyUsage, PARTS } = require('./usage');
const { normalizePlan } = require('./shared/progress');
const { sandboxFailure } = require('./sandbox-errors');

// Only public activity labels and explicit plan tools are surfaced; private reasoning and command arguments stay in the terminal.
function toolProgress(name, input) {
  const tool = String(name || '').split(/[.:]/).pop();
  let args = input;
  if (typeof args === 'string') { try { args = JSON.parse(args); } catch { args = null; } }
  if (/^(update_plan|TodoWrite)$/i.test(tool)) {
    const plan = normalizePlan(args && (args.plan || args.todos));
    return plan.length ? { text: '已更新当前任务的步骤', plan } : null;
  }
  const labels = { Read: '正在读取文件', read_file: '正在读取文件', Grep: '正在搜索代码', Glob: '正在查找文件',
    Bash: '正在运行命令', exec_command: '正在运行命令', shell: '正在运行命令', shell_command: '正在运行命令',
    Edit: '正在修改文件', Write: '正在写入文件', apply_patch: '正在修改文件', write_stdin: '正在等待命令结果',
    // Antigravity CLI (its transcript names: view_file / write_to_file / replace_file_content ...; hooks see read_file / write_file / edit_file)
    run_command: '正在运行命令', view_file: '正在读取文件', write_file: '正在写入文件', write_to_file: '正在写入文件', edit_file: '正在修改文件',
    replace_file_content: '正在修改文件', multi_replace_file_content: '正在修改文件', grep_search: '正在搜索代码', find_by_name: '正在查找文件',
    list_dir: '正在查找文件', send_command_input: '正在等待命令结果', command_status: '正在等待命令结果' };
  if (!labels[tool]) return null;
  // agy's arguments are capitalised (CommandLine, Path, TargetFile, Query, Pattern)
  if (args && typeof args === 'object' && (args.CommandLine !== undefined || args.Path !== undefined || args.TargetFile !== undefined || args.Query !== undefined || args.Pattern !== undefined)) {
    args = { command: args.CommandLine, file_path: args.Path ?? args.TargetFile ?? args.SearchPath ?? args.DirectoryPath, pattern: args.Pattern ?? args.Query };
  }
  // the command or file itself is a step of the turn's trail (what the lead is told when a turn ends without a report)
  const command = args && typeof args === 'object' ? args.command ?? args.cmd : null;
  const file = args && typeof args === 'object' ? args.file_path ?? args.path : null;
  const step = /命令/.test(labels[tool]) && command ? { kind: 'command', command: (Array.isArray(command) ? command.join(' ') : String(command)).slice(0, 300) }
    : /修改|写入/.test(labels[tool]) && typeof file === 'string' ? { kind: 'edit', file: file.slice(0, 300) }
    : /读取/.test(labels[tool]) && typeof file === 'string' ? { kind: 'read', file: file.slice(0, 300) }
    : /搜索|查找/.test(labels[tool]) ? { kind: 'search', query: String(args?.pattern || args?.query || '').slice(0, 300), file: String(file || '').slice(0, 300) } : null;
  return { text: labels[tool], ...(step ? { step } : {}) };
}

// Reads only the lines appended since the last poll; a half-written last line waits for the next poll.
// The unfinished part is kept as BYTES and only complete lines are decoded: a write can end in the middle of a multi-byte
// character (Chinese text in a report), and decoding that half on its own would corrupt it.
const NL = 10;
class FileTail {
  constructor(file) { this.file = file; this.offset = 0; this.rest = Buffer.alloc(0); }

  size() { try { return fs.statSync(this.file).size; } catch { return 0; } }

  // Skip everything that is already there (used when a turn starts, so older turns are never re-read).
  skipToEnd() { this.offset = this.size(); this.rest = Buffer.alloc(0); }

  poll() {
    let size;
    try { size = fs.statSync(this.file).size; } catch { return []; }
    if (size < this.offset) { this.offset = 0; this.rest = Buffer.alloc(0); }
    if (size === this.offset) return [];
    let fd;
    try {
      fd = fs.openSync(this.file, 'r');
      const buf = Buffer.alloc(size - this.offset);
      const read = fs.readSync(fd, buf, 0, buf.length, this.offset);
      this.offset += read;
      const all = this.rest.length ? Buffer.concat([this.rest, buf.subarray(0, read)]) : buf.subarray(0, read);
      const lastNl = all.lastIndexOf(NL);
      if (lastNl < 0) { this.rest = Buffer.from(all); return []; }
      this.rest = Buffer.from(all.subarray(lastNl + 1));
      return all.subarray(0, lastNl).toString('utf8').split('\n').filter((l) => l.trim());
    } catch { return []; } finally { if (fd !== undefined) try { fs.closeSync(fd); } catch { /* closed */ } }
  }
}

const parse = (line) => { try { return JSON.parse(line); } catch { return null; } };
const BACKGROUND_NOTICE = /^\s*<task-notification>/;

// ---- Claude Code -------------------------------------------------------------------------------
// Events: 'ready' | 'prompt' {prompt} | 'turn' {text, payload} | 'observed' {...} | 'audit' {...}
class ClaudeWatcher extends EventEmitter {
  constructor({ events, audit, sessionId = null }) {
    super();
    this.events = new FileTail(events);
    this.audit = new FileTail(audit);
    this.sessionId = sessionId;
    this.canSwitch = () => !this.expected;           // the session replaces this with "no message of the App is pending"
    this.timer = setInterval(() => this.tick(), 150);
  }

  expect(marker) {
    this.expected = { marker, seen: false, id: null, ids: new Set() };
    if (this.stats) { this.stats.expectedMarker = marker; this.stats.publicOwned = false; }
    this.events.skipToEnd(); // late events already on disk cannot complete a new submission
  }

  owns(e) {
    const t = this.expected;
    return !t || (t.seen && (!t.id || !e.turn_id || t.ids.has(e.turn_id)));
  }

  tick() {
    for (const line of this.events.poll()) {
      const e = parse(line);
      if (!e) continue;
      if (e.agent_id || e.parent_turn_id) continue;
      if (this.sessionId && e.session_id && e.session_id !== this.sessionId) {
        // Another conversation started in THIS terminal (only its own Claude writes this file): the person chose a new one at
        // Claude's "Resume this conversation?" question, typed /clear, or resumed another. Measured 2026-10-28 (run
        // 20261028-230615-127000): the Worker's message then ran in the new conversation, was not recognised, and the turn was
        // interrupted after 45 s. Followed only while no message of the App waits for this terminal; during a turn it is ignored.
        if (e.hook_event_name !== 'SessionStart' || !this.canSwitch()) continue;
        const from = this.sessionId;
        this.sessionId = e.session_id;
        this.emit('session_switch', { from, to: e.session_id, source: String(e.source || '') });
      }
      const kind = e.hook_event_name;
      if (e.transcript_path) this.transcriptPath = e.transcript_path;
      if (kind === 'SessionStart') { this.emit('ready', e); if (e.source === 'compact') this.emit('activity', { phase: 'running' }); }
      else if (kind === 'UserPromptSubmit') {
        const prompt = String(e.prompt || '');
        const t = this.expected;
        // A background command finishing during the App's turn: Claude hands its result to the model as a <task-notification>
        // prompt and the same piece of work goes on (run 20261122-064312-353000: clearing ownership here ignored the Worker's
        // report and the turn ran into the 20-minute idle limit). Any other prompt still decides ownership as before.
        if (t && t.seen && BACKGROUND_NOTICE.test(prompt)) { if (e.turn_id) t.ids.add(e.turn_id); }
        else if (t) { t.seen = prompt.includes(t.marker); t.id = e.turn_id || null; t.ids = new Set(t.id ? [t.id] : []); }
        this.emit('attention', { on: false }); this.emit('prompt', { prompt, payload: e });
        this.emit('activity', { phase: 'running' });
      }
      else if (kind === 'PreCompact' || kind === 'PostCompact') {
        this.emit('activity', { phase: kind === 'PreCompact' ? 'compacting' : 'running' });
        if (this.owns(e)) this.emit('public_event', { kind: 'compaction', phase: kind });
        if (this.owns(e)) this.emit('progress', { text: kind === 'PreCompact' ? '正在压缩会话上下文' : '上下文压缩完成，继续执行' });
      }
      else if (kind === 'Notification') {
        // Claude says it is waiting for a person (a permission prompt, a question...). Field names are read tolerantly.
        const type = String(e.notification_type || e.type || '');
        const text = `${type} ${e.message || ''}`;
        if (/permission|elicitation|needs_input|approve|allow/i.test(text) && !/completed|success|auto_resume/i.test(type)) this.emit('attention', { on: true, type, message: String(e.message || '') });
      } else if (kind === 'PostToolUse') this.emit('attention', { on: false });
      else if (kind === 'StopFailure') {
        // the turn died (rate limit, login expired, billing...): no Stop will follow, so say so now instead of timing out
        if (this.owns(e)) this.emit('failure', { error: String(e.error_type || e.error || e.matcher || 'unknown'), message: String(e.error_details || e.message || e.error_message || e.last_assistant_message || ''), payload: e });
      } else if (kind === 'Stop') {
        if (!this.owns(e)) continue;
        this.emit('attention', { on: false });
        const stats = this.statsFor(e.transcript_path);
        this.emit('observed', {
          permissionMode: e.permission_mode || null,
          effort: e.effort && e.effort.level ? e.effort.level : null,
          model: stats ? stats.model : null,
        });
        if (stats) this.emit('usage', stats.totals());
        this.emit('turn', { text: String(e.last_assistant_message || ''), payload: e });
        this.expected = null;
      }
    }
    for (const line of this.audit.poll()) {
      const a = parse(line);
      if (a) this.emit('audit', a);
    }
    // A person pressing Esc in the terminal ends the turn WITHOUT a Stop hook; only the transcript shows it.
    if (this.transcriptPath) {
      const stats = this.statsFor(this.transcriptPath);
      for (const progress of stats.progress.splice(0)) this.emit('progress', progress);
      if (stats.interrupts > this.seenInterrupts) { this.seenInterrupts = stats.interrupts; this.emit('aborted', { reason: 'interrupted by user' }); }
      // usage as it grows DURING a turn, so a token budget can stop a long turn instead of finding out after it
      // (priced again only when a message with usage arrived, not on every tick)
      if (stats !== this.pricedStats || stats.version !== this.pricedVersion) {
        this.pricedStats = stats; this.pricedVersion = stats.version;
        const totals = stats.totals();
        if (totals.fresh !== this.lastFresh) { this.lastFresh = totals.fresh; this.emit('usage', totals); }
      }
    }
  }

  statsFor(file) {
    if (!file) return null;
    if (!this.stats || this.stats.file !== file) {
      this.stats = new TranscriptStats(file); this.stats.expectedMarker = this.expected?.marker || null;
      this.stats.onPublic = e => { if (this.expected?.seen) this.emit('public_event', e); };
      this.stats.update(); this.stats.progress = []; this.seenInterrupts = this.stats.interrupts;
    }
    this.stats.onPublic = e => { if (this.expected?.seen) this.emit('public_event', e); };
    this.stats.update();
    return this.stats;
  }

  stop() { clearInterval(this.timer); }
}

// What a Claude session really ran on and used, read incrementally from its transcript (the model and the token usage are
// only recorded there). One assistant message can span several lines, so usage is kept per message id.
class TranscriptStats {
  constructor(file) { this.file = file; this.tail = new FileTail(file); this.usage = new Map(); this.version = 0; this.model = null; this.interrupts = 0; this.progress = []; }

  update() {
    for (const line of this.tail.poll()) {
      const e = parse(line);
      if (e && e.type === 'user' && e.message && JSON.stringify(e.message.content || '').includes('[Request interrupted by user')) this.interrupts++;
      if (e?.isSidechain || e?.agentId || e?.agent_id) continue;
      if (this.expectedMarker && e?.type === 'user' && JSON.stringify(e.message?.content || '').includes(this.expectedMarker)) this.publicOwned = true;
      const publish = event => { if (!this.expectedMarker || this.publicOwned) this.onPublic?.(event); };
      if (e?.type === 'user' && Array.isArray(e.message?.content)) for (const c of e.message.content) {
        if (c.type !== 'tool_result') continue;
        const text = typeof c.content === 'string' ? c.content : (c.content || []).filter(x => x.type === 'text').map(x => x.text || '').join('\n');
        publish({ kind: 'tool_result', phase: 'completed', itemId: c.tool_use_id, text, isError: Boolean(c.is_error) });
      }
      if (!e || e.type !== 'assistant' || !e.message) continue;
      for (const c of Array.isArray(e.message.content) ? e.message.content : []) {
        if (c.type === 'text') publish({ kind: 'message', itemId: e.message.id || e.uuid, text: c.text || '' });
        else if (c.type === 'tool_use') publish({ kind: 'tool_call', phase: 'started', itemId: c.id, name: c.name, input: c.input });
      }
      for (const c of Array.isArray(e.message.content) ? e.message.content : []) {
        if (c.type !== 'tool_use') continue;
        const progress = toolProgress(c.name, c.input);
        if (progress) this.progress.push(progress);
      }
      // TranscriptStats is also used for accounting without a live watcher; retain a bounded latest batch only.
      if (this.progress.length > 80) this.progress.splice(0, this.progress.length - 80);
      if (e.message.model && e.message.model !== '<synthetic>') this.model = e.message.model;
      // (each message keeps the model it ran on: a session can change model, and so does the price)
      if (e.message.usage) { this.usage.set(e.message.id || e.uuid || line.length + ':' + this.usage.size, { u: e.message.usage, model: e.message.model || this.model }); this.version++; }
    }
  }

  // Cumulative for the session. `fresh` = what is billed as new work (cache reads are re-used context and not counted).
  // `cost` = the same messages at the API's prices (USD, cache reads and writes at their own rates); `unpriced` = some of them ran on a
  // model without a known price, so `cost` is missing that part. `detail` = the same split the way it is billed (see usage.js).
  totals() {
    const d = emptyUsage();
    let cost = 0; let unpriced = false;
    for (const { u, model } of this.usage.values()) {
      d.input += u.input_tokens || 0; d.output += u.output_tokens || 0;
      d.cacheWrite += u.cache_creation_input_tokens || 0; d.cacheRead += u.cache_read_input_tokens || 0;
      if (model === '<synthetic>') continue;      // made by Claude Code itself, not by the API: nothing is billed
      const parts = claudeMessageParts(model, u);
      if (parts === null) { unpriced = unpriced || Boolean((u.input_tokens || 0) + (u.output_tokens || 0)); continue; }
      for (const k of PARTS) { d.usd[k] += parts[k]; cost += parts[k]; }
    }
    const native = [...this.usage.values()].filter(x => x.model !== '<synthetic>');
    const fields = { input: 'input_tokens', output: 'output_tokens', cacheRead: 'cache_read_input_tokens', cacheWrite: 'cache_creation_input_tokens' };
    return { measured: native.length > 0, observations: native.length, availableFields: Object.entries(fields).filter(([, field]) => native.length && native.every(x => Number.isFinite(x.u[field]))).map(([name]) => name), source: 'claude-transcript', fresh: d.input + d.cacheWrite + d.output, output: d.output, cacheRead: d.cacheRead, cost, unpriced, detail: d };
  }
}

// ---- Codex CLI ---------------------------------------------------------------------------------
// Codex names its log files itself, so the log of OUR session is found by the marker we put in our first message.
// Events: 'bound' {file} | 'prompt' {marker} | 'turn' {text} | 'aborted' {reason} | 'observed' {...}
//
// Every turn is tied to its own message: 'prompt' fires when the log shows the message carrying THIS turn's marker (on every
// turn, not only the first, so a long second turn is never taken for "not accepted"), and the turn's end / interruption only
// counts once that message was seen and, when Codex names turns, only for the turn that message started. A late event of an
// earlier turn (an interrupt that lands after the next message was sent) is not mistaken for the end of the new one.
class CodexWatcher extends EventEmitter {
  // knownFile: the rollout of a conversation that is opened again (it lives in the folder of the day it began, not today's)
  // fast: the session runs in the priority tier (priced at a multiple). baseTotals: the cumulative usage the reopened conversation
  // had already reached ({ input, cached, output }), so only what is used from now on is priced.
  constructor({ sessionsRoot, startedAt = Date.now(), knownFile = null, fast = false, baseTotals = null }) {
    super();
    this.root = sessionsRoot;
    this.knownFile = knownFile;
    this.fast = Boolean(fast);
    this.prevTotals = baseTotals;
    this.cost = 0;
    this.usd = emptyUsage().usd;      // the cost split into billed parts (see usage.js)
    this.unpriced = false;
    this.model = null;
    this.startedAt = startedAt - 5000;
    this.tail = null;
    this.file = null;
    this.marker = null;
    this.turn = null;
    // A resumed terminal already identifies its rollout. Waiting for a new prompt marker would hide pre-turn compaction.
    if (knownFile && fs.existsSync(knownFile)) { this.file = knownFile; this.tail = new FileTail(knownFile); this.tail.skipToEnd(); }
    this.timer = setInterval(() => this.tick(), 200);
  }

  // Called when a message carrying `marker` is about to be sent.
  expect(marker) {
    this.marker = marker;
    this.turn = { marker, seen: false, started: null, id: null, submitted: false, runtimeCalls: new Set() };
    if (this.tail) this.tail.skipToEnd();      // only events after this point belong to the new turn
  }

  submitted() { if (this.turn) this.turn.submitted = true; }

  // Whether an event of turn `id` belongs to the turn we are waiting for.
  ours(id) {
    const t = this.turn;
    if (!t || !t.seen) return false;
    return !t.id || !id || id === t.id;
  }

  // Session logs live in <root>/YYYY/MM/DD/ (local date). Only today's folder and its neighbours are looked at (a run that
  // crosses midnight, or a clock/time-zone difference, still works): years of old logs are never listed, let alone read.
  dayDirs() {
    const out = [];
    for (const delta of [-1, 0, 1]) {
      const d = new Date(Date.now() + delta * 86400000);
      out.push(path.join(this.root, String(d.getFullYear()), String(d.getMonth() + 1).padStart(2, '0'), String(d.getDate()).padStart(2, '0')));
    }
    return out;
  }

  candidates() {
    const out = [];
    for (const dir of this.dayDirs()) {
      let names = [];
      try { names = fs.readdirSync(dir); } catch { continue; }
      for (const name of names) {
        if (!/^rollout-.*\.jsonl$/.test(name)) continue;
        const full = path.join(dir, name);
        try { if (fs.statSync(full).mtimeMs >= this.startedAt) out.push(full); } catch { /* vanished */ }
      }
    }
    if (this.knownFile && !out.includes(this.knownFile) && fs.existsSync(this.knownFile)) out.unshift(this.knownFile);
    return out;
  }

  tick() {
    if (!this.tail) {
      if (!this.marker) return;
      for (const f of this.candidates()) {
        const hit = findMarker(f, this.marker);
        if (hit) {
          this.file = f;
          this.tail = new FileTail(f);
          this.tail.offset = hit.offset;          // start at OUR message: turns the person typed earlier in the same session are not ours
          this.emit('bound', { file: f });
          const ctx = lastTurnContext(hit.before);
          if (ctx) { if (ctx.model) this.model = ctx.model; this.emit('observed', ctx); }
          break;                                    // the message line itself is read below, like on every later turn
        }
      }
      if (!this.tail) return;
    }
    for (const line of this.tail.poll()) {
      const e = parse(line);
      const p = e && e.payload;
      if (!p) continue;
      const t = this.turn;
      if (t && !t.seen && line.includes(t.marker)) {
        t.seen = true;
        t.id = t.started;                           // Codex may log the turn's start just before the message that started it
        this.emit('prompt', { marker: t.marker });
      }
      // a sub-agent's events carry the root turn they belong to; the conversation turn is the root
      const turnId = p.root_turn_id || p.turn_id ? String(p.root_turn_id || p.turn_id) : null;
      if (e.type === 'event_msg' && p.type === 'task_started' && t) {
        if (!t.seen) t.started = turnId;
        else if (!t.id) t.id = turnId;
        // The existing bound rollout plus a root task_started AFTER our Enter is an acknowledgement even if
        // Codex compacts before logging the user message. Other files / late old ids never establish ownership.
        if (!t.seen && t.submitted && !p.parent_turn_id && (!p.root_turn_id || p.root_turn_id === p.turn_id) && turnId && !this.completedIds?.has(turnId)) {
          t.seen = true; t.id = turnId;
          this.emit('prompt', { marker: t.marker, turnId });
          this.emit('activity', { phase: 'running', turnId });
        }
      }
      if (this.ours(turnId) && !p.parent_turn_id && (!p.root_turn_id || p.root_turn_id === p.turn_id)) {
        // Only a runtime call's own error can stop a run; a read tool or an agent quoting an old error cannot.
        if (e.type === 'response_item' && p.call_id) {
          if (['function_call', 'custom_tool_call'].includes(p.type) && /^(?:functions\.)?exec(?:_command)?$/.test(p.name || '')) t.runtimeCalls.add(p.call_id);
          else if (['function_call_output', 'custom_tool_call_output'].includes(p.type) && t.runtimeCalls.delete(p.call_id)) {
            const failure = sandboxFailure(p.output);
            if (failure) { this.turn = null; this.emit('failure', failure); continue; }
          }
        }
        if (e.type === 'response_item' && ['function_call', 'custom_tool_call'].includes(p.type)) this.emit('public_event', { kind: 'tool_call', phase: 'started', itemId: p.call_id, name: p.name, input: p.arguments ?? p.input });
        else if (e.type === 'response_item' && ['function_call_output', 'custom_tool_call_output'].includes(p.type)) this.emit('public_event', { kind: 'tool_result', phase: 'completed', itemId: p.call_id, text: typeof p.output === 'string' ? p.output : JSON.stringify(p.output) });
        else if (e.type === 'response_item' && p.type === 'message' && p.role === 'assistant' && p.phase !== 'analysis') this.emit('public_event', { kind: 'message', itemId: p.id, text: typeof p.content === 'string' ? p.content : (Array.isArray(p.content) ? p.content : []).filter(c => c.type === 'output_text').map(c => c.text || '').join('\n') });
        if (e.type === 'response_item' && p.type === 'function_call') {
          const progress = toolProgress(p.name, p.arguments);
          if (progress) this.emit('progress', progress);
        } else if (e.type === 'response_item' && p.type === 'custom_tool_call') {
          const progress = toolProgress(p.name);
          if (progress) this.emit('progress', progress);
        } else if (e.type === 'response_item' && p.type === 'message' && p.role === 'assistant' && p.phase === 'commentary') {
          const text = (Array.isArray(p.content) ? p.content : []).filter((c) => c.type === 'output_text').map((c) => c.text || '').join('\n').trim().slice(0, 500);
          if (text) this.emit('progress', { text });
        }
      }
      if (e.type === 'turn_context') {
        const o = observedFromContext(p);
        if (o.model) this.model = o.model;
        this.emit('observed', o);
      } else if (e.type === 'event_msg' && p.type === 'token_count' && p.info && p.info.total_token_usage) {
        const u = p.info.total_token_usage;
        this.priceStep(u, p.info.last_token_usage);
        const input = Math.max(0, (u.input_tokens || 0) - (u.cached_input_tokens || 0));
        const detail = { input, cacheRead: u.cached_input_tokens || 0, cacheWrite: 0, output: u.output_tokens || 0, reasoning: u.reasoning_output_tokens || 0, usd: { ...this.usd } };
        this.emit('usage', { measured: true, source: 'codex-rollout', availableFields: Object.entries({ input: 'input_tokens', cacheRead: 'cached_input_tokens', output: 'output_tokens', reasoning: 'reasoning_output_tokens' }).filter(([, field]) => Number.isFinite(u[field])).map(([name]) => name), fresh: input + (u.output_tokens || 0), output: u.output_tokens || 0, cacheRead: u.cached_input_tokens || 0, cost: this.cost, unpriced: this.unpriced, detail });
        const r = p.rate_limits;
        if (r && r.primary) this.emit('quota', { primary: r.primary.used_percent, secondary: r.secondary ? r.secondary.used_percent : null });
      } else if (e.type === 'event_msg') {
        // with sub-agents ("ultra") only the root turn's completion ends the conversation turn
        if (p.type === 'task_complete' && (!p.root_turn_id || p.root_turn_id === p.turn_id)) {
          if (turnId) { if (!this.completedIds) this.completedIds = new Set(); this.completedIds.add(turnId); if (this.completedIds.size > 128) this.completedIds.delete(this.completedIds.values().next().value); }
          if (!this.ours(turnId)) continue;
          this.turn = null;
          // a turn that ended in an error ("usage limit reached", "out of credits"...) did not do the work: say why, as Claude's StopFailure does
          if (p.error) this.emit('failure', { error: String(p.error.codex_error_info || p.error.type || 'error'), message: String(p.error.message || ''), payload: p });
          else this.emit('turn', { text: String(p.last_agent_message || ''), payload: p });
        } else if (/turn_aborted|task_aborted|interrupted/.test(String(p.type))) {
          if (this.ours(turnId)) { this.turn = null; this.emit('aborted', { reason: String(p.reason || p.type) }); }
        } else if (p.type === 'error') {
          if (this.ours(turnId)) { this.turn = null; this.emit('aborted', { reason: String(p.message || 'error') }); }
        }
      }
    }
  }

  // What the usage grew by since the last count, at the price of the model running now. The request that produced it (`last`) says
  // whether it was a long prompt (priced higher). A count that did not grow (Codex repeats them) costs nothing.
  priceStep(total, last) {
    const now = { input: total.input_tokens || 0, cached: total.cached_input_tokens || 0, output: total.output_tokens || 0 };
    const prev = this.prevTotals || { input: 0, cached: 0, output: 0 };
    this.prevTotals = now;
    const step = { input: Math.max(0, now.input - prev.input), cached: Math.max(0, now.cached - prev.cached), output: Math.max(0, now.output - prev.output) };
    if (!step.input && !step.output) return;
    const parts = codexCostParts(this.model, step, { promptTokens: (last && last.input_tokens) || 0, fast: this.fast });
    if (parts === null) { this.unpriced = true; return; }
    for (const k of PARTS) { this.usd[k] += parts[k]; this.cost += parts[k]; }
  }

  stop() { clearInterval(this.timer); }
}

// Where our message starts in a session log. Only the end of the file is read: our message was written moments ago, and a
// session log can be many megabytes. Returns { offset (byte offset of the start of the message's line), before (the text
// before it that was read) } or null.
const TAIL_WINDOW = 512 * 1024;
function findMarker(file, marker) {
  let fd;
  try {
    fd = fs.openSync(file, 'r');
    const size = fs.fstatSync(fd).size;
    let start = Math.max(0, size - TAIL_WINDOW);
    let buf = Buffer.alloc(size - start);
    fs.readSync(fd, buf, 0, buf.length, start);
    if (start > 0) {                      // the window may begin in the middle of a line (or a multi-byte character): drop that part
      const nl = buf.indexOf(10);
      if (nl < 0) return null;
      buf = buf.subarray(nl + 1);
      start += nl + 1;
    }
    const text = buf.toString('utf8');
    const at = text.indexOf(marker);
    if (at < 0) return null;
    const lineStart = text.lastIndexOf(String.fromCharCode(10), at) + 1;
    const before = text.slice(0, lineStart);
    return { offset: start + Buffer.byteLength(before, 'utf8'), before };
  } catch { return null; } finally { if (fd !== undefined) try { fs.closeSync(fd); } catch { /* closed */ } }
}

function observedFromContext(p) {
  return {
    sandbox: p.sandbox_policy && (p.sandbox_policy.type || p.sandbox_policy), approval: p.approval_policy || null,
    model: p.model || null, effort: p.effort || null,
    network: p.sandbox_policy && typeof p.sandbox_policy.network_access === 'boolean' ? p.sandbox_policy.network_access : null,
  };
}

// The settings Codex wrote for the most recent turn in a chunk of session log.
function lastTurnContext(text) {
  const lines = text.split(/\r?\n/);
  for (let i = lines.length - 1; i >= 0; i--) {
    if (!lines[i].includes('"turn_context"')) continue;
    const e = parse(lines[i]);
    if (e && e.type === 'turn_context' && e.payload) return observedFromContext(e.payload);
  }
  return null;
}

// ---- Antigravity CLI ---------------------------------------------------------------------------
// The app's agy hook (hooks/agy-hook.js) appends one line per lifecycle event: SessionStart (conversation id, transcript path),
// PreInvocation (before each model call, with the person's last input: the message receipt), Pre/PostToolUse, PostInvocation and
// Stop (end of the execution loop, with its reason). Usage, the reply and the tool steps are read from agy's own transcript
// (~/.gemini/antigravity-cli/brain/<conversation>/.system_generated/logs/transcript_full.jsonl, named by every hook).
// Events: 'ready' | 'bound' {conversationId} | 'prompt' {prompt} | 'turn' {text, payload} | 'aborted' | 'failure' | 'usage' | ...
const AGY_DONE = new Set(['NO_TOOL_CALL', 'TERMINAL_STEP_TYPE', 'INJECTED_RESPONSE']);
const AGY_STOP_SETTLE_MS = 300;       // the transcript is written by agy itself; let its last step land before the reply is read
const AGY_STOP_WAIT_MS = 3000;
class AgyWatcher extends EventEmitter {
  constructor({ events, audit, conversationId = null, file = null }) {
    super();
    this.events = new FileTail(events);
    this.audit = new FileTail(audit);
    this.conversationId = conversationId;
    this.transcriptPath = file;
    this.canSwitch = () => !this.expected;
    this.timer = setInterval(() => this.tick(), 150);
  }

  expect(marker) {
    this.expected = { marker, seen: false };
    if (this.stats) { this.stats.expectedMarker = marker; this.stats.publicOwned = false; }
    this.events.skipToEnd();
  }

  owns() { return !this.expected || this.expected.seen; }

  tick() {
    for (const line of this.events.poll()) {
      const e = parse(line);
      if (!e || !e.hook_event_name) continue;
      const kind = e.hook_event_name;
      if (e.conversation_id) {
        if (!this.conversationId) { this.conversationId = e.conversation_id; this.emit('bound', { conversationId: e.conversation_id }); }
        else if (e.conversation_id !== this.conversationId) {
          // Another conversation in THIS terminal: a sub-agent (refused by the hook, so it never gets far) or the person
          // starting a new one (/new, /resume). Followed only at its start and while no message of the App is pending.
          if (kind !== 'SessionStart' || !this.canSwitch()) continue;
          const from = this.conversationId;
          this.conversationId = e.conversation_id;
          this.emit('session_switch', { from, to: e.conversation_id, source: 'agy' });
        }
      }
      if (e.transcript_path) this.transcriptPath = path.normalize(e.transcript_path);
      // every line here was written by the app's own hook from inside this conversation: its guard is attached
      const tier = /-(low|medium|high|xhigh|max)$/.exec(String(e.model || ''));
      if (e.model) this.model = e.model;
      this.emit('observed', { guardHook: 'active', ...(e.model ? { model: e.model } : {}), ...(tier ? { effort: tier[1] } : {}) });
      if (kind === 'SessionStart' || kind === 'PreInvocation') {
        if (kind === 'SessionStart') this.emit('ready', e);
        const prompt = String(e.last_user_input || '');
        if (this.expected && !this.expected.seen && prompt.includes(this.expected.marker)) this.expected.seen = true;
        this.emit('attention', { on: false });
        this.emit('prompt', { prompt, payload: e });
        this.emit('activity', { phase: 'running' });
      } else if (kind === 'PreToolUse' || kind === 'PostInvocation') {
        this.emit('activity', { phase: 'running' });
      } else if (kind === 'PostToolUse') {
        this.emit('attention', { on: false });
        this.emit('activity', { phase: 'running' });
      } else if (kind === 'Stop') {
        if (!this.owns()) continue;
        // background commands still running: agy wakes the model itself when they finish (see agy-hook.js), so this is not the
        // turn's end; a turn that then stays silent is ended by the app's idle limit like any other
        if (e.fully_idle === false && e.termination_reason === 'NO_TOOL_CALL') { this.emit('activity', { phase: 'waiting' }); continue; }
        this.stopSeen = { e, at: Date.now(), size: -1, since: Date.now() };
      }
    }
    for (const line of this.audit.poll()) {
      const a = parse(line);
      if (a) this.emit('audit', a);
    }
    if (this.transcriptPath) {
      const stats = this.statsFor(this.transcriptPath);
      for (const progress of stats.progress.splice(0)) this.emit('progress', progress);
      if (stats.version !== this.pricedVersion) {
        this.pricedVersion = stats.version;
        const totals = stats.totals();
        if (totals.fresh !== this.lastFresh) { this.lastFresh = totals.fresh; this.emit('usage', totals); }
      }
    }
    if (this.stopSeen) this.settleStop();
  }

  // The end of a turn is reported once agy's transcript has stopped growing (its last reply is written there).
  settleStop() {
    const s = this.stopSeen;
    const size = this.stats ? this.stats.tail.size() : 0;
    if (size !== s.size) { s.size = size; s.since = Date.now(); }
    const waited = Date.now() - s.at;
    if (waited < AGY_STOP_WAIT_MS && (waited < AGY_STOP_SETTLE_MS || Date.now() - s.since < AGY_STOP_SETTLE_MS)) return;
    this.stopSeen = null;
    const e = s.e;
    const reason = String(e.termination_reason || '');
    if (this.stats) { this.stats.update(); this.emit('usage', this.stats.totals()); }
    this.emit('attention', { on: false });
    if (reason === 'USER_CANCELED') { this.expected = null; this.emit('aborted', { reason: 'interrupted by user' }); return; }
    if (reason && !AGY_DONE.has(reason)) {
      this.expected = null;
      this.emit('failure', { error: reason.toLowerCase(), message: String(e.error || ''), payload: e });
      return;
    }
    this.emit('turn', { text: this.stats ? this.stats.lastReply() : '', payload: e });
    this.expected = null;
  }

  statsFor(file) {
    if (!this.stats || this.stats.file !== file) {
      this.stats = new AgyTranscriptStats(file, () => this.model);
      this.stats.expectedMarker = this.expected?.marker || null;
      this.stats.update(); this.stats.progress = [];
    }
    this.stats.onPublic = (ev) => { if (this.expected?.seen) this.emit('public_event', ev); };
    this.stats.update();
    return this.stats;
  }

  stop() { clearInterval(this.timer); }
}

// What an agy conversation used and did, read incrementally from transcript_full.jsonl (one line per step: USER_INPUT,
// PLANNER_RESPONSE with token counts and tool_calls, GENERIC tool results ...). The model is not recorded per step; the hooks
// name it (`modelOf`).
class AgyTranscriptStats {
  constructor(file, modelOf = () => null) {
    this.file = file; this.tail = new FileTail(file); this.modelOf = modelOf;
    this.calls = []; this.version = 0; this.progress = []; this.reply = ''; this.replyAfterMarker = '';
    // A tool's result is a step of its own after the model's step, in the order of its tool_calls (measured): each result is
    // published under its call's id, so the App's read proof (native-read-proof.completedCalls) can pair them.
    this.openCalls = [];
  }

  update() {
    for (const line of this.tail.poll()) {
      const e = parse(line);
      if (!e || typeof e !== 'object') continue;
      if (e.type === 'USER_INPUT') {
        if (this.expectedMarker && String(e.content || '').includes(this.expectedMarker)) { this.publicOwned = true; this.replyAfterMarker = ''; }
        continue;
      }
      const publish = (ev) => { if (!this.expectedMarker || this.publicOwned) this.onPublic?.(ev); };
      if (e.type === 'PLANNER_RESPONSE') {
        const u = { input: e.input_tokens || 0, cacheRead: e.cache_read_tokens || 0, output: e.output_tokens || 0, thinking: e.thinking_tokens || 0 };
        if (u.input || u.output) { this.calls.push({ u, model: this.modelOf() }); this.version++; }
        const text = typeof e.content === 'string' ? e.content : '';
        if (text.trim()) { this.reply = text; if (this.publicOwned) this.replyAfterMarker = text; publish({ kind: 'message', itemId: `step-${e.step_index}`, text }); }
        this.openCalls = [];          // a new model step: results of earlier calls that never came will not come now
        for (const [i, c] of (Array.isArray(e.tool_calls) ? e.tool_calls : []).entries()) {
          const itemId = `step-${e.step_index}-${i}`;
          this.openCalls.push(itemId);
          publish({ kind: 'tool_call', phase: 'started', itemId, name: c.name, input: c.args });
          const progress = toolProgress(c.name, c.args);
          if (progress) this.progress.push(progress);
        }
        if (this.progress.length > 80) this.progress.splice(0, this.progress.length - 80);
      } else if (e.type === 'GENERIC' && e.source === 'MODEL') {
        const itemId = this.openCalls.shift();
        // a command moved to the background ("RUNNING") has no result yet: never a completion, so never a read
        if (!itemId || (e.status !== 'DONE' && e.status !== 'ERROR')) continue;
        publish({ kind: 'tool_result', phase: 'completed', itemId, text: String(e.error || e.content || ''), isError: e.status === 'ERROR' });
      }
    }
  }

  lastReply() { return this.expectedMarker ? (this.replyAfterMarker || '') : this.reply; }

  totals() {
    const d = emptyUsage();
    let cost = 0; let unpriced = false;
    for (const { u, model } of this.calls) {
      const fresh = u.cacheRead > u.input ? u.input : Math.max(0, u.input - u.cacheRead);
      d.input += fresh; d.cacheRead += u.cacheRead; d.output += u.output + u.thinking; d.reasoning = (d.reasoning || 0) + u.thinking;
      const parts = agyCostParts(model, u);
      if (parts === null) { unpriced = unpriced || Boolean(u.input + u.output); continue; }
      for (const k of PARTS) { d.usd[k] += parts[k] || 0; cost += parts[k] || 0; }
    }
    return { measured: this.calls.length > 0, observations: this.calls.length, availableFields: this.calls.length ? ['input', 'cacheRead', 'output', 'reasoning'] : [], source: 'agy-transcript', fresh: d.input + d.output, output: d.output, cacheRead: d.cacheRead, cost, unpriced, detail: d };
  }
}

module.exports = { FileTail, ClaudeWatcher, CodexWatcher, AgyWatcher, TranscriptStats, AgyTranscriptStats, toolProgress };
