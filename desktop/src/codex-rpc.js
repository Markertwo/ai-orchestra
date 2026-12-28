'use strict';
const { pinProcessAsync: pinProcess, terminateOwned } = require('./owned-process');
// One private app-server per real Codex terminal. The TUI and the conductor attach to the SAME thread.
// Only the conductor's request id / returned turn id acknowledges a submission; screen text is never a receipt.
const { EventEmitter } = require('node:events');
const { spawn } = require('node:child_process');
const crypto = require('node:crypto');
const WebSocket = require('ws');
const { emptyUsage, PARTS } = require('./usage');
const { codexCostParts } = require('./pricing');
const { toolProgress } = require('./watchers');
const { codexTotalsInFile } = require('./agent-sessions');

const transportError = (message, extra = {}) => Object.assign(new Error(message), { code: 'transport', infrastructure: true, ...extra });
// Codex could not open its own state database at start-up (held by another Codex process for a moment). See CodexRpc.start.
const STATE_BUSY = /failed to initiali[sz]e (sqlite )?state runtime|database is locked/i;
const STATE_START_ATTEMPTS = 3;

class RpcClient extends EventEmitter {
  constructor({ requestMs = 30000 } = {}) {
    super();
    this.requestMs = requestMs;
    this.nextId = 0;
    this.requests = new Map();
  }

  async connect(url, token) {
    const ws = this.socket = new WebSocket(url, { headers: { Authorization: `Bearer ${token}` }, handshakeTimeout: 10000, maxPayload: 32 * 1024 * 1024 });
    ws.on('message', (data) => this.receive(data));
    ws.on('error', () => {}); // connect's rejection / close owns the failure, never an uncaught error event
    ws.on('close', () => this.disconnect(transportError('Codex connection closed; the task was not resent')));
    await new Promise((resolve, reject) => { ws.once('open', resolve); ws.once('error', reject); });
    await this.request('initialize', { clientInfo: { name: 'ai_orchestra', title: 'AI Orchestra', version: '0.1.0' }, capabilities: { experimentalApi: true } });
    this.notify('initialized', {});
  }

  receive(data) {
    let msg;
    try { msg = JSON.parse(String(data)); } catch { this.disconnect(transportError('Codex sent an invalid protocol message')); this.socket?.terminate(); return; }
    if (msg.method) {
      if (msg.id !== undefined) this.emit('request', msg);
      else this.emit('notification', msg.method, msg.params || {});
      return;
    }
    const pending = this.requests.get(msg.id);
    if (!pending) return;
    this.requests.delete(msg.id);
    clearTimeout(pending.timer);
    if (msg.error) {
      const notSent = [-32600, -32601, -32602, -32001].includes(msg.error.code);
      pending.reject(Object.assign(new Error(msg.error.message || 'Codex request failed'), { rpcCode: msg.error.code, code: 'rpc_rejected', infrastructure: true, notSent, deliveryUnknown: !notSent }));
    }
    else pending.resolve(msg.result);
  }

  request(method, params, timeoutMs = this.requestMs) {
    if (!this.socket || this.socket.readyState !== WebSocket.OPEN) return Promise.reject(transportError('Codex is not connected', { notSent: true }));
    const id = ++this.nextId;
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.requests.delete(id);
        reject(transportError(`Codex did not acknowledge ${method}; delivery is uncertain and was not retried`, { deliveryUnknown: true }));
      }, timeoutMs);
      this.requests.set(id, { resolve, reject, timer });
      this.socket.send(JSON.stringify({ id, method, params }), (err) => {
        if (!err || !this.requests.delete(id)) return;
        clearTimeout(timer); reject(transportError(err.message, { deliveryUnknown: true }));
      });
    });
  }

  notify(method, params) { if (this.socket?.readyState === WebSocket.OPEN) this.socket.send(JSON.stringify({ method, params })); }
  respond(id, result, error) { if (this.socket?.readyState === WebSocket.OPEN) this.socket.send(JSON.stringify({ id, ...(error ? { error } : { result }) })); }
  disconnect(err) {
    for (const p of this.requests.values()) { clearTimeout(p.timer); p.reject(err); }
    this.requests.clear();
    if (!this.closed) this.emit('disconnect', err);
  }
  close() { this.closed = true; this.disconnect(transportError('Codex connection stopped')); this.socket?.terminate(); }
}

class CodexRpc extends EventEmitter {
  constructor(launch, { client = new RpcClient(), retryDelayMs = 1500 } = {}) {
    super();
    this.launch = launch;
    this.retryDelayMs = retryDelayMs;
    this.client = client;
    this.turn = null;
    this.threadId = null;
    this.activeId = null;
    this.lastCompleteId = null;
    this.accounted = launch.resumed && launch.resumeFile ? codexTotalsInFile(launch.resumeFile) : null;
    this.base = this.accounted;
    this.reasoningBase = this.accounted?.reasoning || 0;
    this.cost = 0;
    this.usd = emptyUsage().usd;
    this.unpriced = false;
    this.client.on('notification', (method, params) => this.onEvent(method, params));
    this.client.on('request', (msg) => this.onRequest(msg));
    this.client.on('disconnect', (err) => { if (!this.stopping) this.emit('transport', err); });
  }

  async start() {
    const l = this.launch;
    this.token = crypto.randomBytes(32).toString('hex');
    const digest = crypto.createHash('sha256').update(this.token).digest('hex');
    const args = [...l.rpc.args, '--listen', 'ws://127.0.0.1:0', '--ws-auth', 'capability-token', '--ws-token-sha256', digest];
    for (let attempt = 1; ; attempt++) {
      try { this.endpoint = await this.spawnServer(l, args); break; }
      catch (err) {
        // Codex opens its shared state database (~/.codex/state_*.sqlite) before it listens. 2026-11-07 (run 20261107-195631-587000):
        // "failed to initialize sqlite state runtime" once, right after other Codex processes of the App had closed; the same start
        // worked seconds later and in every later try. Nothing was sent yet, so starting it again is safe; anything else fails at once.
        if (!err.stateBusy || this.stopping || attempt >= STATE_START_ATTEMPTS) throw err;
        this.emit('start_retry', { attempt, reason: err.message });
        await new Promise((resolve) => setTimeout(resolve, this.retryDelayMs * attempt));
        if (this.stopping) throw transportError('Codex startup cancelled', { notSent: true });
      }
    }
    // Only a backend that became ready can fail a session later; one that ended during start-up is handled above.
    this.server.on('exit', (code) => { if (!this.stopping) this.emit('transport', transportError(`Codex backend exited (code ${code})`)); });
    // Always drain stderr, including after the listener announcement, without exposing credentials or debug payloads.
    this.server.stderr.on('data', () => {});
    if (this.stopping) throw transportError('Codex startup cancelled', { notSent: true });
    await this.client.connect(this.endpoint, this.token);
    const params = { cwd: l.cwd, model: l.rpc.model || undefined, approvalPolicy: 'never', sandbox: l.rpc.sandbox, config: l.rpc.config };
    const result = await this.client.request(l.resumed ? 'thread/resume' : 'thread/start', l.resumed ? { ...params, threadId: l.sessionId, excludeTurns: true } : params);
    this.threadId = result.thread.id;
    if (!l.resumed) {
      // Codex defers creating a rollout until it has an item. Persist a small, useful developer note so the
      // real TUI can resume this thread before the first user task (no dummy model turn / quota needed).
      await this.client.request('thread/inject_items', { threadId: this.threadId, items: [{ type: 'message', role: 'developer', content: [{ type: 'input_text', text: 'AI Orchestra manages this session. Tasks arrive as user messages; keep all work inside the configured role and sandbox.' }] }] });
    }
    this.recordSettings(result);
    this.updateStatus(result.thread.status);
    await this.checkAccountReady();
    return { endpoint: this.endpoint, token: this.token, threadId: this.threadId };
  }

  // Starts one backend process and resolves with its websocket address once it listens.
  spawnServer(l, args) {
    const server = this.server = spawn(l.file, args, { cwd: l.cwd, env: l.env, windowsHide: true, stdio: ['ignore', 'ignore', 'pipe'] });
    pinProcess(server);
    let stderr = '';
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => done(transportError(`Codex backend did not become ready: ${stderr.slice(-600)}`)), 30000);
      const done = (err, endpoint) => { clearTimeout(timer); server.off('error', onError); server.off('exit', onExit); server.stderr.off('data', onData); err ? reject(err) : resolve(endpoint); };
      const onError = (err) => done(transportError(err.message, { notSent: true }));
      const onData = (data) => {
        stderr = (stderr + data).slice(-8192);
        const match = /ws:\/\/127\.0\.0\.1:(\d+)/.exec(stderr);
        if (match && Number(match[1]) > 0) done(null, match[0]);
      };
      const onExit = (code) => done(transportError(`Codex backend could not start (code ${code}): ${stderr.slice(-600)}`, { notSent: true, stateBusy: STATE_BUSY.test(stderr) }));
      server.once('error', onError);
      server.once('exit', onExit);
      server.stderr.on('data', onData);
    });
  }

  // The remote TUI also reads the account during bootstrap. Let routing discovery finish before
  // creating that second client; an explicit failure is known to precede every model submission.
  async checkAccountReady() {
    try { await this.client.request('account/read', { refreshToken: false }); }
    catch (err) { throw transportError('Codex account/read bootstrap failed before terminal attachment: ' + err.message, { notSent: true, deliveryUnknown: false }); }
    // Never retain or publish the account response (email, plan or credentials).
  }

  recordSettings(result) {
    this.model = result.model || this.launch.rpc.model;
    const s = result.sandbox || result.sandboxPolicy;
    this.emit('observed', { model: result.model || null, effort: result.reasoningEffort || null, approval: result.approvalPolicy || null,
      sandbox: typeof s === 'string' ? s : s?.type === 'workspaceWrite' ? 'workspace-write' : s?.type === 'readOnly' ? 'read-only' : s?.type || null,
      network: typeof s?.networkAccess === 'boolean' ? s.networkAccess : null });
  }

  updateStatus(status) {
    if (!status) return;
    this.status = status;
    this.emit('activity', { phase: status.type === 'active' ? 'running' : status.type === 'idle' ? 'idle' : 'starting' });
  }

  expect(marker) { this.turn = { marker, id: null, queued: [], text: '', accepting: true }; }

  onRequest(msg) {
    // a side question's fork (side) never asks the person anything or gets an approval
    if (this.sideThreads?.has(msg.params?.threadId)) {
      this.client.respond(msg.id, msg.method === 'item/tool/requestUserInput' ? { answers: {} } : /requestApproval$/.test(msg.method) ? { decision: 'decline' } : null,
        /requestApproval$|requestUserInput$/.test(msg.method) ? undefined : { code: -32601, message: 'not available in a side question' });
      return;
    }
    if (msg.method === 'item/tool/requestUserInput') {
      this.question = { id: msg.id, questions: [...(msg.params.questions || [])], answers: {} };
      if (!this.question.questions.length) { this.client.respond(msg.id, { answers: {} }); this.question = null; }
      this.showQuestion();
    } else if (/requestApproval$/.test(msg.method)) {
      // Both roles explicitly use approvalPolicy=never. A new protocol request must never silently broaden it.
      this.client.respond(msg.id, { decision: 'decline' });
    } else this.client.respond(msg.id, null, { code: -32601, message: 'AI Orchestra does not support this client tool request' });
  }

  showQuestion() {
    const q = this.question?.questions[0];
    this.emit('dialog', q ? { id: `${this.question.id}:${q.id}`, kind: 'input', question: q.question, options: (q.options || []).map((o, i) => ({ n: i + 1, label: o.label })), selected: null, canEsc: true, canEnter: false, hint: '请选择一个回答' } : null);
  }

  answerQuestion(choice) {
    const pending = this.question;
    const q = pending?.questions[0];
    if (!q) throw new Error('Codex 当前没有等待回答的问题');
    if (choice === 'esc') {
      this.client.respond(pending.id, { answers: {} });
      this.question = null;
      this.showQuestion();
      return { pressed: 'esc' };
    }
    const freeText = choice && typeof choice === 'object' && typeof choice.text === 'string' ? choice.text.trim().slice(0, 4000) : '';
    const answer = (q.options || [])[Number(choice) - 1];
    if (!answer && !freeText) throw new Error('请选择问题中存在的选项或填写回答');
    pending.answers[q.id] = { answers: [freeText || answer.label] };
    pending.questions.shift();
    if (!pending.questions.length) { this.client.respond(pending.id, { answers: pending.answers }); this.question = null; }
    this.showQuestion();
    return { pressed: freeText ? 'text' : Number(choice) };
  }

  async submit(text, { readOnly = false } = {}) {
    const turn = this.turn;
    if (!turn || turn.id || this.activeId) throw transportError('Codex already has an active turn; no second task was sent', { notSent: true });
    const sandboxPolicy = readOnly ? { type: 'readOnly' } : this.launch.rpc.policy ? JSON.parse(JSON.stringify(this.launch.rpc.policy)) : undefined;
    this.startRequest = this.client.request('turn/start', { threadId: this.threadId, input: [{ type: 'text', text }],
      cwd: this.launch.cwd, model: this.launch.rpc.model || undefined, effort: this.launch.rpc.effort || undefined,
      approvalPolicy: 'never', sandboxPolicy });
    const result = await this.startRequest;
    if (this.turn !== turn) return;
    turn.id = result.turn.id;
    turn.accepting = false;
    this.activeId = turn.id;
    this.emit('prompt', { marker: turn.marker, turnId: turn.id });
    // turn/start acknowledges its request, but does not return effective settings. Preserve that distinction.
    this.lastPolicyReceipt = { kind: 'turn_policy_receipt', threadId: this.threadId, turnId: turn.id, marker: turn.marker,
      method: 'turn/start', requestedSandboxPolicy: sandboxPolicy || null, approvalPolicy: 'never', model: this.launch.rpc.model || null,
      effort: this.launch.rpc.effort || null, acknowledged: true, effectivePolicyObserved: false };
    this.emit('turn_policy', this.lastPolicyReceipt); // App control metadata has its own archive, not a fabricated native public event.
    const queued = turn.queued.splice(0);
    for (const [method, params] of queued) this.onEvent(method, params);
    if (result.turn.status && result.turn.status !== 'inProgress') this.onEvent('turn/completed', { threadId: this.threadId, turn: result.turn });
  }

  onEvent(method, params) {
    if (params.threadId && this.threadId && params.threadId !== this.threadId) return;
    if (method === 'thread/status/changed') { this.updateStatus(params.status); return; }
    if (method === 'serverRequest/resolved' && this.question?.id === params.requestId) { this.question = null; this.showQuestion(); return; }
    if (method === 'thread/tokenUsage/updated') { this.onUsage(params.tokenUsage); return; }
    if (method === 'account/rateLimits/updated') {
      const r = params.rateLimits;
      if (r?.primary) this.emit('quota', { primary: r.primary.usedPercent, secondary: r.secondary?.usedPercent ?? null });
      return;
    }
    const id = params.turnId || params.turn?.id;
    const t = this.turn;
    if (t?.accepting && id) {
      t.queuedBytes = (t.queuedBytes || 0) + Buffer.byteLength(JSON.stringify(params));
      if (t.queuedBytes > 64 * 1024 * 1024) { this.emit('transport', transportError('native pre-ack event buffer exceeded 64 MiB; submission remains unknown', { deliveryUnknown: true })); return; }
      t.queued.push([method, params]); return;
    }
    if (t?.id && id && id !== t.id) return; // stale native activity cannot refresh or settle this turn
    if (method === 'turn/started') {
      this.activeId = params.turn.id;
      this.emit('activity', { phase: 'running', turnId: this.activeId });
    }
    if (method === 'turn/completed') {
      if (this.activeId === id) this.activeId = null;
      this.lastCompleteId = id;
    }
    // Manually typed work is visible, but cannot satisfy the conductor's unrelated pending turn.
    if (!t?.id || !id || id !== t.id) return;
    if (method === 'item/commandExecution/outputDelta' || method === 'item/fileChange/outputDelta') this.emit('public_event', { kind: 'output_delta', itemId: params.itemId || 'command', text: params.delta || '' });
    else if (method === 'item/agentMessage/delta') this.emit('public_event', { kind: 'message_delta', itemId: params.itemId || 'message', text: params.delta || '' });
    else if (method === 'turn/plan/updated') this.emit('public_event', { kind: 'plan', plan: params.plan, explanation: params.explanation });
    if (method === 'item/started' || method === 'item/completed') {
      const item = params.item || {};
      if (['agentMessage', 'commandExecution', 'fileChange', 'mcpToolCall', 'dynamicToolCall', 'webSearch', 'contextCompaction'].includes(item.type) && item.phase !== 'analysis') {
        const phase = method === 'item/started' ? 'started' : 'completed';
        this.emit('public_event', { kind: item.type === 'agentMessage' ? 'message' : item.type === 'contextCompaction' ? 'compaction' : 'tool_call', phase, itemId: item.id, item });
      }
      if (item.type === 'contextCompaction') {
        this.emit('activity', { phase: method === 'item/started' ? 'compacting' : 'running', turnId: id });
        this.emit('progress', { text: method === 'item/started' ? '正在压缩会话上下文' : '上下文压缩完成，继续执行' });
      } else if (item.type === 'agentMessage' && method === 'item/completed') {
        if (item.phase === 'commentary') this.emit('progress', { text: String(item.text || '').slice(0, 500) });
        else t.text = String(item.text || t.text);
      } else if (item.type === 'commandExecution' || item.type === 'fileChange') {
        // a finished command is also a step of the turn's trail (what the lead is told when the turn ends without a report)
        const step = item.type === 'commandExecution' && method === 'item/completed' && item.command
          ? { kind: 'command', command: String(item.command).slice(0, 300), exitCode: Number.isInteger(item.exitCode) ? item.exitCode : null } : null;
        this.emit('progress', { text: item.type === 'commandExecution' ? '正在运行命令' : '正在修改文件', ...(step ? { step } : {}) });
      } else if (['mcpToolCall', 'dynamicToolCall'].includes(item.type) && method === 'item/completed') {
        // Full public arguments/results are archived above. The Lead also needs an honest bounded
        // index of the actual call, including failure, rather than assuming a missing shell step means no call.
        const tool = item.type === 'mcpToolCall' ? `mcp__${item.server || 'unknown'}__${item.tool || 'unknown'}` : String(item.tool || 'unknown');
        this.emit('progress', { text: '工具调用已返回', step: { kind: 'tool', tool: tool.slice(0, 300), status: String(item.status || 'unknown').slice(0, 80) } });
      }
    } else if (method === 'item/commandExecution/outputDelta' || method === 'item/fileChange/outputDelta' || method === 'item/agentMessage/delta') {
      this.emit('activity', { phase: 'running', turnId: id });
    } else if (method === 'turn/plan/updated') {
      const progress = toolProgress('update_plan', params);
      if (progress) this.emit('progress', progress);
    } else if (method === 'turn/completed') {
      this.turn = null;
      if (this.question) { this.question = null; this.showQuestion(); }
      this.emit('activity', { phase: 'idle', turnId: id });
      const turn = params.turn;
      if (turn.status === 'completed') this.emit('turn', { text: t.text || (turn.items || []).filter(i => i.type === 'agentMessage' && i.phase !== 'commentary').at(-1)?.text || '', payload: turn });
      else if (turn.status === 'interrupted') this.emit('aborted', { reason: 'interrupted', turnId: id });
      else {
        const info = turn.error?.codexErrorInfo;
        const code = (typeof info === 'string' ? info : info && Object.keys(info)[0] || 'error').replace(/([a-z])([A-Z])/g, '$1_$2').toLowerCase();
        this.emit('failure', { error: code, message: turn.error?.message || 'Codex turn failed', payload: turn });
      }
    }
  }

  onUsage(u) {
    if (!u?.total) return;
    const n = u.total;
    const now = { input: n.inputTokens || 0, cached: n.cachedInputTokens || 0, output: n.outputTokens || 0 };
    // The first event after resume includes historic totals: price only its reported last request, then increments.
    const last = u.last || {};
    const prev = this.accounted || (this.launch.resumed ? { input: now.input - (last.inputTokens || 0), cached: now.cached - (last.cachedInputTokens || 0), output: now.output - (last.outputTokens || 0) } : { input: 0, cached: 0, output: 0 });
    if (!this.base) this.base = prev;
    const step = { input: Math.max(0, now.input - prev.input), cached: Math.max(0, now.cached - prev.cached), output: Math.max(0, now.output - prev.output) };
    if (step.input || step.output) {
      const parts = codexCostParts(this.model || this.launch.rpc.model, step, { promptTokens: last.inputTokens || 0, fast: this.launch.sideChannel.fast });
      if (!parts) this.unpriced = true;
      else for (const key of PARTS) { this.usd[key] += parts[key]; this.cost += parts[key]; }
    }
    this.accounted = now;
    const input = Math.max(0, now.input - this.base.input - (now.cached - this.base.cached));
    const output = Math.max(0, now.output - this.base.output);
    const detail = { ...emptyUsage(), input, cacheRead: Math.max(0, now.cached - this.base.cached), output, reasoning: Math.max(0, (n.reasoningOutputTokens || 0) - this.reasoningBase), usd: { ...this.usd } };
    this.emit('usage', { measured: true, source: 'codex-app-server', availableFields: Object.entries({ input: 'inputTokens', cacheRead: 'cachedInputTokens', output: 'outputTokens', reasoning: 'reasoningOutputTokens' }).filter(([, field]) => Number.isFinite(n[field])).map(([name]) => name), fresh: input + output, output, cacheRead: detail.cacheRead, cost: this.cost, unpriced: this.unpriced, detail });
  }

  // "/btw" (side-question.js): one turn in an ephemeral, read-only fork of this thread, the way Codex's own /side works. Its events
  // never reach this thread's turn (onEvent drops other thread ids) and the fork is let go afterwards. Returns { answer, cost }.
  async side(question, { rules, timeoutMs }) {
    if (!this.threadId) throw new Error('领导的 Codex 会话还没有开始：先发送一条请求，再用 /btw 提问');
    const fork = await this.client.request('thread/fork', { threadId: this.threadId, ephemeral: true, excludeTurns: true,
      approvalPolicy: 'never', sandbox: 'read-only', developerInstructions: rules });
    const id = fork.thread.id;
    (this.sideThreads ||= new Set()).add(id);
    let text = '', base = null, total = null, last = null, finish;
    const done = new Promise((resolve, reject) => { finish = { resolve, reject }; });
    done.catch(() => {});                 // (a timeout may come while turn/start is still being answered)
    const listen = (method, params) => {
      if (params.threadId !== id) return;
      if (method === 'thread/tokenUsage/updated' && params.tokenUsage?.total) {
        const n = params.tokenUsage.total, l = params.tokenUsage.last || {};
        total = { input: n.inputTokens || 0, cached: n.cachedInputTokens || 0, output: n.outputTokens || 0 };
        base ||= { input: total.input - (l.inputTokens || 0), cached: total.cached - (l.cachedInputTokens || 0), output: total.output - (l.outputTokens || 0) };
        last = l;
      } else if (method === 'item/completed' && params.item?.type === 'agentMessage' && params.item.phase !== 'commentary') text = String(params.item.text || text);
      else if (method === 'turn/completed') {
        const turn = params.turn || {};
        if (turn.status === 'completed') finish.resolve();
        else finish.reject(new Error(`Codex 没有答完（${turn.status || 'failed'}）：${turn.error?.message || ''}`.replace(/：$/, '')));
      }
    };
    this.client.on('notification', listen);
    let turnId = null;
    const timer = setTimeout(() => finish.reject(new Error('旁支提问超时（5 分钟），已停止')), timeoutMs);
    try {
      const started = await this.client.request('turn/start', { threadId: id, input: [{ type: 'text', text: question }],
        approvalPolicy: 'never', sandboxPolicy: { type: 'readOnly' } });
      turnId = started.turn?.id || null;
      if (started.turn?.status && started.turn.status !== 'inProgress') listen('turn/completed', { threadId: id, turn: started.turn });
      await done;
      turnId = null;
      let cost = null;
      if (total && base) {
        const step = { input: Math.max(0, total.input - base.input), cached: Math.max(0, total.cached - base.cached), output: Math.max(0, total.output - base.output) };
        const parts = codexCostParts(this.model || this.launch.rpc.model, step, { promptTokens: last?.inputTokens || 0, fast: this.launch.sideChannel?.fast });
        cost = parts ? PARTS.reduce((s, k) => s + parts[k], 0) : null;
      }
      return { answer: text.trim(), cost };
    } finally {
      clearTimeout(timer);
      this.client.off('notification', listen);
      if (turnId) await this.client.request('turn/interrupt', { threadId: id, turnId }).catch(() => {});
      await this.client.request('thread/unsubscribe', { threadId: id }).catch(() => {});
      this.sideThreads.delete(id);
    }
  }

  async interrupt() {
    // Cancellation during an in-flight turn/start must cancel THAT returned turn, never escape into the next one.
    if (this.turn?.accepting && this.startRequest) await this.startRequest;
    const id = this.turn?.id || this.activeId;
    if (id) await this.client.request('turn/interrupt', { threadId: this.threadId, turnId: id });
  }
  stop() {
    if (this.stopping) return;
    this.stopping = true;
    this.client.close();
    const server = this.server;
    this.stopped = new Promise((resolve) => {
      if (!server || server.exitCode !== null) { resolve(); return; }
      const timer = setTimeout(resolve, 5000);
      server.once('exit', () => { clearTimeout(timer); resolve(); });
      if (process.platform === 'win32' && server.pid) {
        // Kill the backend's owned process tree, including Code Mode and any shell still running on cancellation.
        terminateOwned(server).then(result => { this.cleanupResult = result; clearTimeout(timer); resolve(); });
      } else { try { server.kill(); } catch {} }
    });
  }
}

module.exports = { RpcClient, CodexRpc, transportError };
