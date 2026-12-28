'use strict';
require('../scripts/test-sandbox').root();
const { fixturePath } = require('../scripts/test-sandbox');

const test = require('node:test');
const assert = require('node:assert/strict');
const { EventEmitter } = require('node:events');
const fs = require('node:fs');
const path = require('node:path');
const { Conductor } = require('../src/conductor');
const gitops = require('../src/gitops');

function fixture() {
  const tmp = fixturePath(`conductor-evidence-${process.pid}-${Date.now()}-${Math.random().toString(16).slice(2)}`);
  const workspace = path.join(tmp, 'workspace');
  fs.mkdirSync(workspace, { recursive: true });
  const sessions = Object.fromEntries(['lead', 'worker'].map((role) => {
    const session = new EventEmitter();
    Object.assign(session, { usage: {}, observed: {}, state: 'ready', submits: 0, submit: async function (body) { this.submits++; return { text: `reply ${body.slice(0, 8)}`, seconds: 0 }; } });
    return [role, session];
  }));
  const roles = { lead: { engine: 'codex', expect: {} }, worker: { engine: 'claude', expect: {} } };
  const conductor = new Conductor({ workspace, goal: 'goal', runsDir: path.join(tmp, 'runs'), sessions, roles });
  const events = [];
  conductor.on('event', (event) => events.push(event));
  conductor.initUsage();
  return { tmp, workspace, sessions, conductor, events, cleanup: () => fs.rmSync(tmp, { recursive: true, force: true }) };
}

test('turn body links distinct note sources, source IDs are retry stable, and fingerprints use explicit sequences', async () => {
  const f = fixture();
  try {
    const { conductor: c, sessions, events } = f;
    const repeated = '\u7528\u6237\u63d2\u8bdd\u76f8\u540c\u6587\u672c';
    c.addNote(repeated); c.addNote(repeated);
    const noteRefs = c.st.notes.map((note) => note.evidence);
    assert.notEqual(noteRefs[0].sourceId, noteRefs[1].sourceId, 'identical user inputs remain distinct sources');
    for (const ref of noteRefs) assert.equal(c.evidence.readSource(ref.sourceId).text, repeated);

    const long = `\u4e2d\u6587 \u{1F680} ${'\u957f\u6d88\u606f\u{1F60A}'.repeat(7000)}`;
    let submitted;
    sessions.lead.submit = async (body) => { submitted = body; return { text: '\u516c\u5f00\u56de\u590d \u{1F331}', seconds: 0 }; };
    const result = await c.turn('lead', long, 1000);
    assert.equal(submitted, c.evidence.read(result.requestEvidence.ref).text);
    assert.ok(submitted.length > 20000);
    assert.match(submitted, /\u7528\u6237\u63d2\u8bdd\u76f8\u540c\u6587\u672c/);
    const requestSource = c.evidence.readSource(result.requestEvidence.sourceId);
    assert.equal(requestSource.text, submitted);
    assert.deepEqual(requestSource.source.relatedRefs, noteRefs.map(({ sourceId, ref }) => ({ sourceId, ref })));
    for (const related of requestSource.source.relatedRefs) assert.equal(c.evidence.readSource(related.sourceId).text, repeated);
    assert.equal(c.evidence.read(result.evidence.ref).text, '\u516c\u5f00\u56de\u590d \u{1F331}');
    const sent = events.find((event) => event.type === 'message_sent');
    assert.ok(sent.text.includes('[truncated in the log]'), 'legacy excerpt remains');

    const stable = c.evidence.archive(submitted, { sourceEvent: 'message_sent', role: 'lead', marker: result.marker, kind: 'submitted_message', logicalId: `${c.runId}:turn:lead:${result.marker}:request`, relatedRefs: noteRefs.map(({ sourceId, ref }) => ({ sourceId, ref })) });
    assert.equal(stable.sourceId, result.requestEvidence.sourceId);
    const fp1 = c.runtimeFingerprint('capture'); const fp2 = c.runtimeFingerprint('resume');
    assert.deepEqual([fp1.sequence, fp2.sequence], [1, 2]);
    assert.notEqual(fp1.evidence.sourceId, fp2.evidence.sourceId);
    assert.equal(c.st.fingerprints[1].captureReason, 'resume');
  } finally { f.cleanup(); }
});

test('note, body, index and event journal failures block submit and preserve pending notes', async (t) => {
  for (const kind of ['note', 'body', 'index', 'event']) {
    await t.test(kind, async () => {
      const f = fixture();
      const originalRename = fs.renameSync;
      try {
        const { conductor: c, sessions } = f;
        if (kind === 'note') {
          c.st.notes.push({ text: 'pending note', at: new Date().toISOString(), logicalId: `${c.runId}:user_note:pending` });
          c.saveState();
        } else c.addNote('pending note');
        const originalArchive = c.evidence.archive.bind(c.evidence);
        const originalAppend = c.store.append.bind(c.store);
        if (kind === 'note') c.evidence.archive = (text, meta) => meta.sourceEvent === 'user_note' ? (() => { throw new Error('note archive failed'); })() : originalArchive(text, meta);
        if (kind === 'body') c.evidence.archive = (text, meta) => meta.sourceEvent === 'message_sent' ? (() => { throw new Error('body write failed'); })() : originalArchive(text, meta);
        if (kind === 'index') fs.renameSync = (from, to) => String(to).endsWith(path.join('evidence', 'index.json')) ? (() => { const error = new Error('index write failed'); error.code = 'EIO'; throw error; })() : originalRename(from, to);
        if (kind === 'event') c.store.append = () => { throw new Error('event append failed'); };
        await assert.rejects(c.turn('lead', 'task', 1000), { storage: true });
        assert.equal(sessions.lead.submits, 0);
        assert.equal(c.st.notes[0].text, 'pending note');
        assert.equal(require('../src/run-store').readRunState(c.runsDir, c.runId).notes[0].text, 'pending note', 'pending note remains durable');
        assert.equal(c.stopRequested, false, 'storage failure is not classified as a user stop');
        if (kind === 'event') {
          await c.finish({ status: 'storage_error', text: 'event journal failed' });
          assert.equal(require('../src/run-store').readRunState(c.runsDir, c.runId).notes[0].text, 'pending note', 'finish retains an undelivered note after journal failure');
        }
      } finally { fs.renameSync = originalRename; f.cleanup(); }
    });
  }
});

test('a returned reply that cannot be saved becomes a persistent gap and is never automatically resubmitted', async () => {
  const f = fixture();
  try {
    const { conductor: c, sessions } = f;
    const originalArchive = c.evidence.archive.bind(c.evidence);
    c.evidence.archive = (text, meta) => meta.sourceEvent === 'agent_reply' ? (() => { throw new Error('reply index failed'); })() : originalArchive(text, meta);
    await assert.rejects(c.turn('lead', 'already executed task', 1000), { storage: true });
    assert.equal(sessions.lead.submits, 1, 'the turn returned before persistence failed');
    assert.equal(c.st.evidenceGaps.length, 1);
    assert.equal(c.st.evidenceGaps[0].status, 'missing_public_reply');
    const { readRunState } = require('../src/run-store');
    const persisted = readRunState(c.runsDir, c.runId);
    assert.equal(persisted.evidenceGaps[0].status, 'missing_public_reply', 'the gap survives a process restart');
    c.evidence.archive = originalArchive;
    const resumed = c.runtimeFingerprint('resume');
    assert.equal(resumed.sequence, 1);
    assert.equal(c.st.evidenceGaps.length, 1, 'a small successful fingerprint does not erase the reply gap');
    assert.equal(sessions.lead.submits, 1, 'recovery records the gap instead of replaying the turn');
  } finally { f.cleanup(); }
});

test('audit callback archive failure does not escape emit and prevents dispatch and commit', async () => {
  const f = fixture();
  try {
    const { conductor: c, sessions } = f;
    c.attachAudit();
    const originalArchive = c.evidence.archive.bind(c.evidence);
    c.evidence.archive = (text, meta) => meta.sourceEvent === 'guard_blocked' ? (() => { throw new Error('audit blob failed'); })() : originalArchive(text, meta);
    assert.doesNotThrow(() => sessions.worker.emit('audit', { decision: 'deny', role: 'worker', tool: 'Write', detail: 'blocked' }));
    assert.equal(c.storageFailure, true);
    assert.equal(c.stopRequested, false);
    await assert.rejects(c.turn('lead', 'must not dispatch', 1000), { storage: true });
    await assert.rejects(c.commit(1, 'must not commit', null), { storage: true });
    assert.equal(sessions.lead.submits, 0);
  } finally { f.conductor.detachAll(); f.cleanup(); }
});

test('resume with a missing public reply gap hands control to lead without replaying the worker turn', async () => {
  const f = fixture();
  const original = { ensureRepo: gitops.ensureRepo, snapshot: gitops.snapshot, isClean: gitops.isClean, gitStrict: gitops.gitStrict };
  try {
    const { conductor: c, sessions } = f;
    c.st.status = 'running'; c.st.phase = 'worker'; c.st.round = 1; c.st.pendingTask = { task: 'already executed' }; c.st.checkpointHead = 'head';
    c.st.evidenceGaps.push({ logicalId: 'logical-reply', role: 'worker', marker: 'worker-marker', status: 'missing_public_reply' });
    c.restoreFromLog = () => {}; c.verifyStep = async () => ({ ok: null, output: '' }); c.writeScopeFile = () => {}; c.saveState = () => true;
    gitops.ensureRepo = async () => {}; gitops.snapshot = async () => ({ head: 'head', sig: {}, lines: [] }); gitops.isClean = async () => true; gitops.gitStrict = async () => 'head';
    await c.prepareResume();
    assert.equal(c.st.phase, 'lead');
    assert.equal(c.st.pendingTask, null);
    assert.match(c.st.prompt, /Do not replay that same turn/);
    assert.equal(sessions.worker.submits, 0);
    assert.equal(c.st.fingerprints.at(-1).captureReason, 'resume');
  } finally {
    Object.assign(gitops, original);
    f.cleanup();
  }
});

test('AT17/54: complete public records are durable before preview, secret material stays out of state/log/report', async () => {
  const f = fixture();
  try {
    const c = f.conductor; c.attachAudit();
    const key = 'sk-' + 'private_fixture_0123456789';
    c.st.config.goal = 'Use API_KEY="' + key + '"';
    f.sessions.lead.submit = async () => {
      for (let i = 0; i < 95; i++) f.sessions.lead.emit('public_event', { kind: 'tool_call', itemId: 't-' + i, input: { command: 'PUBLIC_COMMAND_' + i + ' ' + 'X'.repeat(700) } });
      f.sessions.lead.emit('progress', { text: 'visible after durable write', step: { kind: 'command', command: 'preview' } });
      return { text: 'api_key="' + key + '"', seconds: 0 };
    };
    c.on('event', e => {
      if (e.type !== 'agent_progress') return;
      const raw = fs.readFileSync(path.join(c.runDir, 'evidence/pending', e.evidence_source_id + '.part'), 'utf8');
      assert.match(raw, /PUBLIC_COMMAND_0/); assert.match(raw, /PUBLIC_COMMAND_94/); assert.ok(raw.includes(e.public_event_id));
    });
    await c.turn('lead', 'Use api_key="' + key + '"', 1000); c.saveState();
    const e = f.events.find(e => e.type === 'public_events'); assert.equal(e.count, 96);
    assert.match(c.evidence.readSource(e.evidence.sourceId).text, /PUBLIC_COMMAND_0/);
    const state = fs.readFileSync(path.join(c.runDir, 'state.json'), 'utf8');
    const log = fs.readFileSync(path.join(c.runDir, 'log.jsonl'), 'utf8');
    assert.ok(!state.includes(key)); assert.ok(!log.includes(key));
    c.detachAll();
  } finally { f.cleanup(); }
});

test('AT18: a public-event persistence failure prevents preview and every later submission', async () => {
  const f = fixture();
  try {
    const c = f.conductor; c.attachAudit(); const begin = c.evidence.beginStream.bind(c.evidence);
    c.evidence.beginStream = meta => {
      const stream = begin(meta);
      if (meta.kind === 'public_events_stream') stream.write = () => { throw new Error('public stream disk-full fixture'); };
      return stream;
    };
    f.sessions.lead.submit = async () => {
      f.sessions.lead.submits++;
      f.sessions.lead.emit('public_event', { kind: 'tool_call', itemId: 'x', input: { command: 'not durable' } });
      f.sessions.lead.emit('progress', { text: 'must never be previewed' });
      return { text: 'cannot count this as saved', seconds: 0 };
    };
    await assert.rejects(c.turn('lead', 'task', 1000), { storage: true });
    await assert.rejects(c.turn('lead', 'never resend', 1000), { storage: true });
    assert.equal(f.sessions.lead.submits, 1); assert.equal(f.events.filter(e => e.type === 'agent_progress').length, 0);
    c.detachAll();
  } finally { f.cleanup(); }
});

test('AT18: finalizing the public journal must succeed before a completed native reply can be consumed', async () => {
  const f = fixture();
  try {
    const c = f.conductor; c.attachAudit(); const begin = c.evidence.beginStream.bind(c.evidence);
    c.evidence.beginStream = meta => {
      const stream = begin(meta);
      if (meta.kind === 'public_events_stream') stream.end = () => { throw new Error('index write failed fixture'); };
      return stream;
    };
    await assert.rejects(c.turn('lead', 'task', 1000), { storage: true });
    assert.equal(f.events.some(e => e.type === 'public_events'), false);
    assert.equal(c.storageFailure, true);
    await assert.rejects(c.turn('lead', 'never resend', 1000), { storage: true });
    c.detachAll();
  } finally { f.cleanup(); }
});

test('T10: the evidence bundle records the actual check, directory, timestamps, exit and complete output reference', async () => {
  const f = fixture();
  try {
    await gitops.ensureRepo(f.workspace);
    const command = `"${process.execPath}" -e "console.log('APP_MEASURED_OUTPUT')"`;
    const c = f.conductor; c.verifyChecks = [{ id: 'primary', name: 'verification', command }]; c.verify = command;
    const result = await c.verifyStep('initial', 0), rec = c.st.verifyRuns[0];
    assert.equal(result.ok, true); assert.ok(rec.bundleEvidence);
    const bundle = JSON.parse(c.evidence.readSource(rec.bundleEvidence.sourceId).text);
    assert.equal(bundle.producer, 'app'); assert.equal(bundle.workspace, f.workspace);
    assert.equal(bundle.checks[0].command, command); assert.equal(bundle.checks[0].cwd, f.workspace);
    assert.ok(Date.parse(bundle.checks[0].startedAt) <= Date.parse(bundle.checks[0].endedAt));
    assert.equal(bundle.checks[0].code, 0); assert.match(bundle.snapshot.fingerprint, /^[a-f0-9]{64}$/);
    assert.match(c.evidence.readSource(bundle.output.sourceId).text, /APP_MEASURED_OUTPUT/);
  } finally { f.cleanup(); }
});

test('T10: a short Lead read is evidence from the durable public event even when no progress preview is emitted', async () => {
  const f = fixture();
  try {
    const c = f.conductor; c.attachAudit(); c.leadTrail = [];
    f.sessions.lead.submit = async () => {
      f.sessions.lead.emit('public_event', { kind: 'tool_call', phase: 'started', itemId: 'read', name: 'Read', input: { file_path: 'README.md' } });
      return { text: 'read complete', seconds: 0 };
    };
    await c.turn('lead', 'read the actual file', 1000);
    assert.equal(c.leadTrail[0].kind, 'read'); assert.equal(c.leadTrail[0].file, 'README.md');
    const source = c.evidence.readSource(c.leadTrail[0].sourceId);
    assert.equal(source.status, 'ok'); assert.ok(source.text.includes(c.leadTrail[0].publicEventId));
    assert.equal(f.events.some(e => e.type === 'agent_progress'), false);
    c.detachAll();
  } finally { f.cleanup(); }
});
