'use strict';
// Test harness: two fake terminals (real PTYs, see fake-agent.js) driven by the real Conductor.
const fs = require('node:fs');
const path = require('node:path');
const { execFileSync } = require('node:child_process');
const { buildLaunch } = require('../src/engines');
const { hookSnapshotFor } = require('./hook-fixtures');
const { AgentSession } = require('../src/pty-session');
const { Conductor } = require('../src/conductor');
const crypto = require('node:crypto');

const FAKE = path.join(__dirname, 'fake-agent.js');
const CHECK_OK = path.resolve(__dirname, '..', '..', 'tests', 'check_flag.py');

const fence = (obj) => '```orchestra\n' + JSON.stringify(obj) + '\n```';
const delegate = (task, extra = {}) => ({
  reply: `Plan.\n${fence({ decision: 'delegate', summary: extra.summary || 'next step', task, title: extra.title || 'step', approved: false })}`,
  ...(extra.step || {}),
});
const CHECKED = [{ item: 'the goal', met: true, evidence: 'ok.txt and the verify output' }];
// a "done" carries its checklist unless the test says otherwise (checklist: null leaves it out)
const done = (extra = {}) => ({
  reply: fence({ decision: 'done', summary: 'looks good', task: '', title: '', approved: extra.approved !== false, ...(extra.checklist === null ? {} : { checklist: extra.checklist || CHECKED }) }),
  ...(extra.step || {}),
});
const worker = (reply, actions = [], extra = {}) => ({ reply, actions, ...extra });

// Protocol 2 (control-gateway.js): a lead_turn whose run values the fake agent copies from the DECISION CONTEXT (see fake-agent.js).
let decisionCounter = 0;
const v2 = (action, extra = {}) => {
  const block = {
    protocolVersion: 2, type: 'lead_turn', decisionId: extra.decisionId || `d-t${++decisionCounter}`, runId: '{{runId}}', runEpoch: '{{runEpoch}}', roundIndex: '{{roundIndex}}',
    summary: extra.summary || 'next step', title: extra.title || 'step',
    ...(extra.requirements ? { requirements: extra.requirements } : {}), ...(extra.review ? { review: extra.review } : {}), ...(extra.top || {}), action,
  };
  const json = JSON.stringify(block).replace(/"\{\{(runEpoch|roundIndex)\}\}"/g, '{{$1}}');
  return { reply: `${extra.text || 'Plan.'}\n\`\`\`orchestra\n${json}\n\`\`\``, ...(extra.step || {}) };
};
const REQ1 = [{ ref: 'r1', text: 'ok.txt exists and the verify command passes', kind: 'required', sourceMessageIds: ['m-001'] }];
// the review of the batch just shown: R-001 met, citing the newest check and diff the app reported
const reviewMet = (extra = {}) => ({ batchId: '{{reviewBatch}}', results: [{ requirementId: 'R-001', status: 'met', evidenceRefs: ['{{lastCheck}}', '{{lastDiff}}'], basis: 'read the diff; the app check passed', ...extra }] });
const v2delegate = (objective, extra = {}) => v2({ kind: 'delegate_batch', assignments: [{ worker: { kind: 'existing', workerId: 'worker-1' }, objective, requirementIds: extra.requirementIds || [extra.first === false ? 'R-001' : 'r1'] }], ...(extra.checks ? { checks: extra.checks } : {}) },
  { ...extra, requirements: extra.first === false ? extra.requirements : (extra.requirements || REQ1) });
const v2finish = (conclusion = 'succeeded', extra = {}) => v2({ kind: 'finish', conclusion, summary: extra.summary || 'all requirements met' }, { review: extra.review === undefined ? reviewMet() : extra.review || undefined, ...extra });
const v2checks = (checks, extra = {}) => v2({ kind: 'request_checks', checks, why: 'fresh fact' }, extra);
const v2ask = (question, extra = {}) => v2({ kind: 'ask_user', question, options: extra.options || ['yes', 'no'] }, extra);

function existingNativeSession(cfg, codexHome, workspace) {
  if (!cfg.existingSession || cfg.engine !== 'codex') return null;
  const id = crypto.randomUUID();
  const now = new Date();
  const directory = path.join(codexHome, 'sessions', ...now.toISOString().slice(0, 10).split('-'));
  fs.mkdirSync(directory, { recursive: true });
  const file = path.join(directory, `rollout-${now.toISOString().replace(/[:.]/g, '-')}-${id}.jsonl`);
  fs.writeFileSync(file, JSON.stringify({ type: 'session_meta', payload: { id, cwd: workspace } }) + '\n');
  return { sessionId: id, file };
}

function createSessions(opts, { tmp, ws, scriptFile, logFile, codexHome }) {
  const saved = { ...process.env };
  Object.assign(process.env, { FAKE_SCRIPT: scriptFile, FAKE_LOG: logFile, CODEX_HOME: codexHome, FAKE_TRANSCRIPT_DIR: tmp });
  const sessions = {};
  const roles = {};
  try {
    for (const role of ['lead', 'worker']) {
      const cfg = opts[role] || { engine: role === 'lead' ? 'claude' : 'codex' };
      const dir = path.join(tmp, 'sessions', role);
      fs.mkdirSync(dir, { recursive: true });
      const hookSnapshot = cfg.engine === 'claude' ? hookSnapshotFor(path.basename(tmp)) : null;
      const hookDataDir = hookSnapshot ? hookSnapshot.sessionDir : dir;
      const launch = buildLaunch({
        engine: cfg.engine, role, workspace: ws, model: cfg.model || '', effort: cfg.effort || '', speed: cfg.speed || 'standard',
        resume: existingNativeSession(cfg, codexHome, ws),
        network: Boolean(cfg.network), paths: { events: path.join(hookDataDir, `${role}-events.jsonl`), audit: path.join(hookDataDir, `${role}-audit.jsonl`), guardConfig: path.join(hookDataDir, `${role}-guard.json`), hooks: hookSnapshot && hookSnapshot.files, hookSnapshot },
        override: { file: process.execPath, prefix: [FAKE, '--fake-engine', cfg.engine] },
      });
      Object.assign(launch.env, (role === 'lead' ? opts.leadEnv : opts.workerEnv) || {});
      roles[role] = { engine: cfg.engine, model: cfg.model || '', effort: cfg.effort || '', speed: cfg.speed || 'standard', expect: launch.expect };
      sessions[role] = new AgentSession({ role, engine: cfg.engine, launch, settleMs: 100, acceptMs: 8000, autoTrust: Boolean(opts.autoTrust) });
    }
  } finally {
    for (const k of Object.keys(process.env)) if (!(k in saved)) delete process.env[k];
    Object.assign(process.env, saved);
  }
  return { sessions, roles };
}

// opts: { script, lead: {engine,...}, worker: {engine,...}, conductor: {...}, leadEnv, workerEnv, verify }
async function setup(opts) {
  const policy = require('../scripts/test-sandbox');
  const fixtureRoot = policy.assertExternal(opts.fixtureRoot || policy.fixturePath('fixtures'));
  fs.mkdirSync(fixtureRoot, { recursive: true });
  const tmp = fs.mkdtempSync(path.join(fixtureRoot, 'orch-term-'));
  const ws = path.join(tmp, 'ws');
  fs.mkdirSync(ws);
  fs.writeFileSync(path.join(ws, 'README.md'), 'seed\n');
  // Legacy scenarios exercise Git commits/recovery. Make that fixture precondition explicit now that App never git-inits folders.
  if (opts.git !== false) execFileSync('git', ['init', '-b', 'main'], { cwd: ws, encoding: 'utf8', windowsHide: true });
  const codexHome = path.join(tmp, 'codex-home');
  const scriptFile = path.join(tmp, 'script.json');
  fs.writeFileSync(scriptFile, JSON.stringify(opts.script));
  const logFile = path.join(tmp, 'fake.jsonl');
  const { sessions, roles } = createSessions(opts, { tmp, ws, scriptFile, logFile, codexHome });
  for (const s of Object.values(sessions)) s.start();
  const conductor = new Conductor({
    workspace: ws, goal: 'Make ok.txt exist.', verify: opts.verify === undefined ? `python "${CHECK_OK}"` : opts.verify, maxRounds: 6,
    runsDir: path.join(tmp, 'runs'), leadTimeoutMs: 15000, workerTimeoutMs: 15000, sessions, roles, ...(opts.conductor || {}),
  });
  const events = [];
  conductor.on('event', (e) => events.push(e));
  const prompts = () => (fs.existsSync(logFile) ? fs.readFileSync(logFile, 'utf8').trim().split('\n').map((l) => JSON.parse(l)) : []);
  const of = (type) => events.filter((e) => e.type === type);
  const cleanup = () => {
    for (const s of Object.values(sessions)) s.kill();
    // The external sandbox removes successful fixtures and retains failed verification bytes.
    // every path of the loop keeps to the run state machine (run-model.js): an illegal step would show as this notice
    const illegal = events.filter((e) => e.code === 'state_transition_invalid').map((e) => e.message);
    if (illegal.length) throw new Error(`illegal run state transitions: ${illegal.join(' | ')}`);
  };
  const git = (...args) => execFileSync('git', args, { cwd: ws, encoding: 'utf8' });
  return { tmp, ws, conductor, sessions, events, of, prompts, cleanup, git };
}

module.exports = { setup, fence, delegate, done, worker, FAKE, CHECK_OK, v2, v2delegate, v2finish, v2checks, v2ask, reviewMet, REQ1 };
