'use strict';
require('../scripts/test-sandbox').root();
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { JobService } = require('../src/jobs');
const { TerminalManager } = require('../src/terminal-manager');
const { writeLaunchReceipt } = require('../src/launch-receipt');
function fixture() {
  const base = require('../scripts/test-sandbox').root(); fs.mkdirSync(base, { recursive: true });
  const root = fs.mkdtempSync(path.join(base, 'dispatch-recovery-'));
  const runsDir = path.join(root, 'runs'), workspace = path.join(root, 'workspace');
  fs.mkdirSync(runsDir); fs.mkdirSync(workspace);
  return { root, runsDir, workspace, clean: () => fs.rmSync(root, { recursive: true, force: true }) };
}
const config = (f, goal = 'fixture task') => ({ workspace: f.workspace, goal, lead: { engine: 'claude' }, worker: { engine: 'codex' } });
const jobRef = (job) => ({ jobId: job.jobId, requestId: job.requestId, attempt: job.attempt, launchKey: job.launchKey });

test('AT15: mapped terminal-start failure yields a durable not-dispatched receipt and the queue continues', async () => {
  const f = fixture();
  const manager = new TerminalManager({ runsDir: f.runsDir, sessionsDir: path.join(f.root, 'sessions') });
  let starts = 0;
  manager.startTerminals = async () => { starts++; throw new Error('fixture CLI unavailable before launch'); };
  try {
    const service = new JobService({ runsDir: f.runsDir, dispatch: (job, beforeRunMapping) => manager.startRun(job.config, { ...jobRef(job), beforeRunMapping }) });
    const first = service.enqueue(config(f), 'start-failure-1'); await service.pumping;
    const j = service.get(first.jobId);
    assert.equal(j.status, 'failed'); assert.equal(j.result.status, 'not_dispatched'); assert.equal(j.result.producer, 'app');
    assert.equal(j.tokensUsed, 0); assert.match(j.waitReason, /启动器确认任务未派发/);
    const recovered = new JobService({ runsDir: f.runsDir, dispatch: () => assert.fail('recovery does not replay') });
    assert.equal(recovered.get(first.jobId).status, 'failed');
    const second = service.enqueue(config(f, 'next queued request'), 'start-failure-2'); await service.pumping;
    assert.equal(service.get(second.jobId).status, 'failed'); assert.equal(starts, 2, 'a failed pre-launch request does not permanently block the queue');
  } finally { manager.kill(); f.clean(); }
});

test('AT15/16: restart accepts only an exact durable launcher non-delivery acknowledgement', async () => {
  const f = fixture();
  try {
    const s = new JobService({ runsDir: f.runsDir, dispatch: async (job, mapRun) => { await mapRun({ runId: 'mapped' }); return { runId: 'mapped' }; } });
    const saved = s.enqueue(config(f), 'durable-receipt'); await s.pumping;
    const j = s.get(saved.jobId);
    writeLaunchReceipt(f.runsDir, 'mapped', jobRef(j), 'prepared');
    writeLaunchReceipt(f.runsDir, 'mapped', jobRef(j), 'not_dispatched', 'launcher confirmed no submit');
    const recovered = new JobService({ runsDir: f.runsDir, dispatch: () => assert.fail('must not replay') });
    assert.equal(recovered.get(j.jobId).status, 'failed');
    assert.equal(recovered.get(j.jobId).result.status, 'not_dispatched');
    assert.equal((await recovered.reconcile(j.jobId)).status, 'failed');
  } finally { f.clean(); }
});

test('AT16: missing, starting, mismatched and corrupt receipts remain UNKNOWN even when no PID or state exists', async () => {
  for (const kind of ['missing', 'starting', 'mismatch', 'corrupt', 'contradicted']) {
    const f = fixture();
    try {
      let sends = 0;
      const s = new JobService({ runsDir: f.runsDir, dispatch: async (_job, mapRun) => { sends++; await mapRun({ runId: 'uncertain' }); throw new Error('acknowledgement lost'); } });
      const saved = s.enqueue(config(f), 'unknown'); await s.pumping;
      const j = s.get(saved.jobId), ref = jobRef(j);
      if (kind !== 'missing') {
        const identity = kind === 'mismatch' ? { ...ref, launchKey: 'other-attempt' } : ref;
        writeLaunchReceipt(f.runsDir, 'uncertain', identity, 'prepared');
        writeLaunchReceipt(f.runsDir, 'uncertain', identity, kind === 'starting' ? 'starting' : 'not_dispatched', 'test receipt');
        const dir = path.join(f.runsDir, 'uncertain');
        if (kind === 'corrupt') { const file = path.join(dir, 'launch-receipt.json'); const r = JSON.parse(fs.readFileSync(file)); r.detail = 'tampered'; fs.writeFileSync(file, JSON.stringify(r)); }
        if (kind === 'contradicted') fs.writeFileSync(path.join(dir, 'log.jsonl'), JSON.stringify({ type: 'run_started', job: ref }) + '\n');
      }
      const recovered = new JobService({ runsDir: f.runsDir, dispatch: () => assert.fail('UNKNOWN is not retryable') });
      assert.equal((await recovered.reconcile(j.jobId)).status, 'reconciling', kind);
      await recovered.pump(); assert.equal(sends, 1);
      assert.throws(() => recovered.retry(j.jobId), /not in a retryable/);
    } finally { f.clean(); }
  }
});

test('a launcher cannot turn a possible submission into non-delivery after marking starting', () => {
  const f = fixture();
  try {
    const ref = { jobId: 'job', requestId: 'req', attempt: 1, launchKey: 'key' };
    writeLaunchReceipt(f.runsDir, 'run', ref, 'prepared'); writeLaunchReceipt(f.runsDir, 'run', ref, 'starting');
    assert.throws(() => writeLaunchReceipt(f.runsDir, 'run', ref, 'not_dispatched'), /before the conductor starts/);
  } finally { f.clean(); }
});
