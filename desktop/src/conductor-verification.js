'use strict';
// Extracted Conductor verification responsibilities. Method bodies are
// byte-identical to the frozen pre-refactor class; the coordinator supplies its
// existing lexical dependencies after preserving their original import order.
module.exports = ({ fs, path, gitops, protocol, fingerprint, publicContent, ContentRedactor, normalizeChecks, describeChecks, runChecks, gate, bound, captureTree, contentHash, unresolvedRequiredWorkers, verifyLeadReads, beginReadRepair, recordVerification, leadReadRepairMessage, MAX_CHECK_REQUESTS, stopped, cancelledError, status }) => ({

  // The check ids the lead may name: the person's verify suite ("verify") and the project's own checks the app offered (c1, c2…).
  checkIds() { return [...(this.personVerify ? ['verify'] : []), ...this.st.offeredChecks.map((c) => c.id)]; },


  // ---- the verify command --------------------------------------------------------------------
  // Its full output is kept as an attachment of the run; the prompts and the window get the end of it.
  // What the command ran on is part of the evidence: `treeClean` says whether the tracked files were exactly the last commit when
  // it started (otherwise what passed is not what is delivered), and files the command itself changed are named.
  // requested: checks the lead asked for (request_checks) instead of the run's own; they do not replace the run's last verification.
  // Every run that measured something becomes evidence ev-check-N, bound to the HEAD it ran on (evidence-gate.js).
  async verifyStep(phase, round, { checks = this.verifyChecks, requested = false } = {}) {
    await this.waitForAutomation();
    this.emitEvent('verify_started', { phase, round });
    this.assertPersistence();
    const configured = requested ? checks.length > 0 : Boolean(this.verify);
    const before = configured ? await gitops.uncommitted(this.workspace) : [];
    const snapshot = configured ? await captureTree(this.workspace, this.declaredArtifacts()) : null;
    const head = snapshot?.head || null;
    const detailed = checks.some((c) => c.id !== 'primary');
    let outputStream = null, outputRedactor = null, streamed = false, outputEvidence = null;
    if (configured) {
      try { outputStream = this.evidence.beginStream({ logicalId: this.runId + ':verify:' + (this.st.verifyCount + 1) + ':output', sourceEvent: 'verify_result', role: 'app', kind: 'verification_output' }); outputRedactor = new ContentRedactor(); }
      catch (err) { this.recordStorageFailure(err, { sourceEvent: 'verify_result' }); this.assertPersistence(); }
    }
    const writeOutput = text => {
      if (!outputStream || this.storageFailure) return;
      try { outputStream.write(outputRedactor.write(text)); streamed = true; }
      catch (err) { this.recordStorageFailure(err, { sourceEvent: 'verify_result' }); }
    };
    const v = await runChecks(this.workspace, checks, {
      signal: this.ac.signal, timeoutMs: this.verifyTimeoutMs,
      onOutput: writeOutput,
      onStart: (check) => { if (detailed) this.emitEvent('verify_check_started', { phase, round, ...check }); this.assertPersistence(); },
      onResult: (check) => { if (detailed) this.emitEvent('verify_check_result', { phase, round, ...check }); },
    });
    try {
      if (outputStream) {
        if (!streamed) writeOutput(v.full);
        outputStream.write(outputRedactor.end()); outputEvidence = outputStream.end();
      }
    } catch (err) { outputStream?.abort(); this.recordStorageFailure(err, { sourceEvent: 'verify_result' }); }
    this.assertPersistence();
    if (v.cancelled || this.stopRequested) throw cancelledError();
    let attachment = null;
    let touched = [];
    if (configured) {
      const k = ++this.st.verifyCount;
      attachment = `verify-${String(k).padStart(2, '0')}-${phase}.txt`;
      try { if (outputEvidence) fs.copyFileSync(path.join(this.runDir, outputEvidence.ref), path.join(this.runDir, attachment)); else fs.writeFileSync(path.join(this.runDir, attachment), publicContent(v.full), 'utf8'); } catch (e) {
        attachment = null;
        this.recordStorageFailure(e, { sourceEvent: 'verify_result' });
        this.emitEvent('notice', { level: 'warn', code: 'verify_output_failed', message: `complete verification output could not be saved: ${e.message}` });
      }
      const seen = new Set(before.map((f) => `${f.code}|${f.path}`));
      touched = (await gitops.uncommitted(this.workspace)).filter((f) => !seen.has(`${f.code}|${f.path}`)).map((f) => f.path);
    }
    let bundleEvidence = null;
    if (configured) {
      const bundle = { format: 'orchestra-evidence-bundle-v1', producer: 'app', runId: this.runId, round, phase, workspace: this.workspace, snapshot, output: outputEvidence,
        checks: (v.checks || []).map(c => ({ ...c, command: checks.find(d => d.id === c.id)?.command || null })), permission: 'user-selected checks executed by App', missing: outputEvidence ? [] : ['full output source unavailable'] };
      bundleEvidence = this.archiveEvidence(JSON.stringify(bundle), { sourceEvent: 'verify_result', role: 'app', kind: 'verification_bundle', logicalId: this.runId + ':verify:' + this.st.verifyCount + ':bundle' });
      if (!bundleEvidence) this.assertPersistence();
    }
    const treeClean = !before.some((f) => f.code !== '??');
    const evidenceId = configured && v.ok !== null
      ? this.facts.check({ phase, round, status: status(v.ok), head, snapshotFingerprint: snapshot.fingerprint, treeClean, attachment, outputEvidence, bundleEvidence, checks: (v.checks || []).map((c) => ({ name: c.name, status: c.status })) }) : null;
    const rec = { phase, round, status: status(v.ok), snapshotFingerprint: snapshot?.fingerprint || null, attachment, outputEvidence, bundleEvidence, timedOut: Boolean(v.timedOut), treeClean, touched: touched.slice(0, 50), checks: v.checks, durationMs: v.durationMs, head, evidenceId };
    this.st.verifyRuns.push(rec);
    if (!requested) this.st.lastVerify = rec;
    if (configured) await this.rememberWorkspace();
    this.emitEvent('verify_result', { phase, round, status: rec.status, output: v.output, attachment, output_evidence: outputEvidence, bundle_evidence: bundleEvidence, timed_out: rec.timedOut, tree_clean: treeClean, touched: rec.touched, checks: v.checks, duration_ms: v.durationMs, ...(evidenceId ? { evidence_id: evidenceId } : {}) });
    if (touched.length) {
      this.emitEvent('notice', { level: 'warn', code: 'verify_touched', files: touched.slice(0, 20), message: `the verify command changed ${touched.length} file(s) in the workspace: ${touched.slice(0, 8).join(', ')}` });
    }
    return { ...v, evidenceId, outputEvidence };
  },


  // request_checks: the app runs the named checks now ("verify": the person's suite; c1…: the project's checks it offered) and the
  // lead gets the measured output with its evidence id. No worker turn; it does not count against the round limit, but a run may
  // ask at most MAX_CHECK_REQUESTS times.
  async requestChecksStep(d) {
    if (!(await this.checkWorkspaceStable('before_checks'))) throw Object.assign(new Error('stopped at external workspace change'), { cancelled: true });
    const st = this.st;
    st.bonusRounds = (st.bonusRounds || 0) + 1;
    if (st.checkRequests >= MAX_CHECK_REQUESTS) {
      this.emitEvent('notice', { level: 'warn', code: 'checks_request_refused', message: `the lead asked for checks again after ${MAX_CHECK_REQUESTS} requests; not run` });
      st.prompt = protocol.leadNext({ marker: '{{MARKER}}', text: protocol.FEEDBACK.checksRefused(MAX_CHECK_REQUESTS) });
      st.round++;
      this.saveState();
      return;
    }
    st.checkRequests++;
    const defs = [];
    for (const id of d.checks) {
      if (id === 'verify') defs.push(...this.verifyChecks.filter(() => this.personVerify));
      else { const c = st.offeredChecks.find((x) => x.id === id); if (c) defs.push({ name: c.name, command: c.command }); }
    }
    this.moveTo('CHECKING', 'checks the lead requested');
    const v = await this.verifyStep('requested', st.round, { checks: normalizeChecks('', defs.map((c) => ({ name: c.name, command: c.command, ...(c.timeoutMs ? { timeoutMs: c.timeoutMs } : {}) }))), requested: true });
    const out = `Result: ${v.ok === true ? 'PASS' : v.ok === false ? 'FAIL' : 'n/a'}${v.evidenceId ? ` (evidence id ${v.evidenceId}, on the current files)` : ''}\n${protocol.untrusted('check-output', v.output)}`;
    st.prompt = protocol.leadNext({ marker: '{{MARKER}}', text: protocol.FEEDBACK.checksRan(out) });
    st.round++;
    await this.rememberWorkspace();
    this.saveState();
  },


  // ---- checks the lead chose ---------------------------------------------------------------------
  // With no verify command of the person's, "done" would rest on the lead's word, and leads had the worker run the tests inside its
  // turn (where a slow suite meets the time limit, and the result is only reported). So the app offers the project's own test
  // commands (workspace-files.suggestChecks) and the lead picks those that fit the goal, by id: it cannot add a command of its own.
  // The app then runs them like a verify command, after every task and on "done".
  applyChecks() {
    const chosen = this.st.offeredChecks.filter((c) => this.st.chosenChecks.includes(c.id));
    this.verifyChecks = normalizeChecks('', chosen.map((c) => ({ name: c.name, command: c.command })));
    this.verify = describeChecks(this.verifyChecks);
  },


  chooseChecks(d) {
    const st = this.st;
    if (!d.checks || this.personVerify || !st.offeredChecks.length) return;
    const ids = st.offeredChecks.map((c) => c.id);
    const unknown = d.checks.filter((id) => !ids.includes(id));
    if (unknown.length) st.leadNote += '\n\n' + protocol.FEEDBACK.checksUnknown(unknown, st.offeredChecks);
    const next = ids.filter((id) => d.checks.includes(id));
    if (next.join() === st.chosenChecks.join()) return;
    // a check dropped again is said in the report, with how it last ended: dropping a failing check is not a way to "done"
    const lastOf = (c) => ((st.lastVerify && st.lastVerify.checks) || []).find((r) => r.name === c.name)?.status || null;
    const dropped = st.offeredChecks.filter((c) => st.chosenChecks.includes(c.id) && !next.includes(c.id)).map((c) => ({ id: c.id, name: c.name, command: c.command, round: st.round, last: lastOf(c) }));
    st.droppedChecks.push(...dropped);
    st.chosenChecks = next;
    this.applyChecks();
    this.emitEvent('checks_chosen', { round: st.round, checks: st.offeredChecks.filter((c) => next.includes(c.id)).map(({ id, name, command }) => ({ id, name, command })), dropped });
  },


  // "done" is accepted only with evidence: the verify command passes now, the lead approved the diff, and every item of its
  // checklist is met. Returns null when accepted, otherwise what to tell the lead.
  async checkDone(d) {
    if (!(await this.checkWorkspaceStable('before_final_check'))) throw Object.assign(new Error('stopped at external workspace change'), { cancelled: true });
    const ver = await require('./verify-reuse').finalVerify(this);
    if (ver.ok === false) {
      this.emitEvent('notice', { level: 'warn', code: 'done_verify_failed', message: 'lead said done but verify fails -> continuing' });
      return protocol.FEEDBACK.doneVerifyFailed(ver.output);
    }
    // on_done commands may themselves change declared output. Compare the same
    // archived native reads with the bytes measured AFTER that command as well.
    if (d.leadReadVerification?.declaredFinalArtifacts?.length) {
      const finalRead = verifyLeadReads(this, d, { phase: 'final_measurement' });
      recordVerification(this, { ...finalRead, phase: 'final_measurement' });
      if (!finalRead.ok) {
        const counted = d.turnStatistics || { repairs: 0, legacy: false }, stats = this.gateway.stats;
        if (beginReadRepair(this, finalRead)) {
          this.st.pendingLeadReadRepairs = counted.repairs + 1;
          stats.turns--; stats[counted.repairs ? 'repaired' : 'firstTry']--;
          stats.repairAttempts -= counted.repairs;
          if (counted.legacy) stats.legacy--;
          this.saveState(); return leadReadRepairMessage(finalRead);
        }
        stats[counted.repairs ? 'repaired' : 'firstTry']--; stats.failed++;
        this.st.gate = { pass: false, settle: 'UNVERIFIED', gaps: finalRead.missing };
        this.gateOutcome = { status: 'unverified', text: 'Final measured artifact bytes were not successfully read after the single allowed repair' };
        this.saveState(); return null;
      }
    }
    if (d.protocolVersion === 2) return this.evidenceGate();
    if (!d.approved) {
      this.emitEvent('notice', { level: 'warn', code: 'done_unapproved', message: 'lead said done without approving the diff -> continuing' });
      return protocol.FEEDBACK.doneUnapproved();
    }
    if (!d.checklist || !d.checklist.length) {
      if (!this.st.doneNudged) {
        this.st.doneNudged = true;
        this.emitEvent('notice', { level: 'warn', code: 'done_no_checklist', message: 'lead said done without a checklist -> asked for one' });
        return protocol.FEEDBACK.doneNoChecklist();
      }
      // PRD §13.3: saying "done" again is not evidence. The run ends unverified (never green) and the report says why.
      this.emitEvent('notice', { level: 'warn', code: 'done_without_checklist', message: 'the lead declared done twice without a checklist; the run ends unverified' });
      this.gateOutcome = { status: 'unverified', text: 'the lead declared done twice without a checklist' };
      return null;
    }
    // Legacy checklists also need the exact person message; a generic personSpoke count never authorizes a waiver.
    const waived = (d.checklist || []).filter((c) => c.waived);
    const unprovenWaivers = waived.filter(c => !c.waiverMessageId || !this.st.messages.some(m => m.id === c.waiverMessageId && m.kind !== 'goal'));
    if (unprovenWaivers.length) {
      this.emitEvent('notice', { level: 'warn', code: 'done_waived_unheard', items: waived.map((u) => u.item), message: 'lead waived requirement(s) although the person said nothing in this run -> continuing' });
      return !this.st.personSpoke ? protocol.FEEDBACK.doneWaivedUnheard(waived.map((u) => u.item)) : 'A message or personSpoke count is not a waiver. Each waived checklist item needs waiverMessageId referencing the exact person message that withdrew it; otherwise complete it or ask the person.';
    }
    const unmet = (d.checklist || []).filter((c) => !c.met && !c.waived);
    if (unmet.length) {
      this.emitEvent('notice', { level: 'warn', code: 'done_unmet', items: unmet.map((u) => u.item), message: `lead said done but its checklist has ${unmet.length} unmet item(s) -> continuing` });
      return protocol.FEEDBACK.doneUnmet(unmet.map((u) => u.item), Boolean(this.st.personSpoke));
    }
    if (waived.length) this.emitEvent('notice', { level: 'info', code: 'done_waived', items: waived.map((u) => u.item), message: `${waived.length} requirement(s) dropped after what the person said` });
    this.st.finalChecklist = d.checklist || null;
    return this.legacyEvidenceGate(d);
  },


  async legacyEvidenceGate(d) {
    const st = this.st, snapshot = await captureTree(this.workspace, this.declaredArtifacts());
    const observed = Object.values(this.facts.state.items).filter(ev => ev.producer !== 'worker');
    const tree = { head: snapshot.head, fingerprint: snapshot.fingerprint, blob: p => contentHash(this.workspace, p) };
    const evidenceRefs = observed.filter(ev => bound(ev, tree)).map(ev => ev.id);
    const allWaived = d.checklist.length > 0 && d.checklist.every(c => c.waived && !c.met);
    const gaps = evidenceRefs.length || allWaived ? [] : [{ requirementId: null, problem: 'legacy done cites no current fact measured by the App; approval or prose alone is not verification' }];
    st.gate = { legacy: true, pass: !gaps.length, settle: gaps.length ? 'UNVERIFIED' : 'SUCCEEDED', gaps, head: snapshot.head, snapshotFingerprint: snapshot.fingerprint, evidenceRefs };
    this.emitEvent('evidence_gate', { round: st.round, ...st.gate });
    if (!gaps.length) return null;
    if (!st.gateRefused) { st.gateRefused = 1; return protocol.FEEDBACK.gateRefused(gaps); }
    this.gateOutcome = { status: 'unverified', text: gaps[0].problem }; return null;
  },


  // The evidence gate (§13.3) for a protocol-2 "finish: succeeded": every active required requirement met with app evidence that still
  // matches the delivered files, or waived by the person; the person's checks passed on this tree. The first refusal goes back to the
  // lead with the gaps; a second ends the run UNVERIFIED (all claimed, not all shown) or PARTIAL (something required not met).
  async evidenceGate() {
    const st = this.st;
    const snapshot = await captureTree(this.workspace, this.declaredArtifacts());
    const head = snapshot.head;
    const required = this.ledger.required();
    const cited = new Set();
    for (const r of required) for (const id of ((st.reviewResults[r.requirementId] || {}).evidenceRefs || [])) { const ev = this.facts.get(id); if (ev && ['diff', 'artifact'].includes(ev.kind)) for (const p of Object.keys(ev.files || {})) cited.add(p); }
    const blobs = Object.fromEntries([...cited].map(p => [p, contentHash(this.workspace, p)]));
    const tree = { head, fingerprint: snapshot.fingerprint, blob: (p) => (p in blobs ? blobs[p] : null) };
    const personChecks = this.personVerify ? { last: st.lastVerify ? { status: st.lastVerify.status, head: st.lastVerify.head, snapshotFingerprint: st.lastVerify.snapshotFingerprint } : null } : null;
    const g = gate({ ledger: this.ledger, results: st.reviewResults, index: this.facts, tree, personChecks });
    const workerGaps = unresolvedRequiredWorkers(this);
    if (workerGaps.length) {
      g.pass = false;
      g.settle = 'PARTIAL';
      g.gaps.push(...workerGaps);
    }
    const unresolved = require('./workspace-coordinator').unresolvedLanes(this, tree);
    if (unresolved.length) { g.pass = false; g.settle = 'PARTIAL'; g.gaps.push({ requirementId: null, problem: 'write-lane results remain unintegrated or unreconciled: ' + JSON.stringify(unresolved) }); }
    st.gate = {
      ...g, head, snapshotFingerprint: snapshot.fingerprint, at: new Date().toISOString(), refusals: st.gateRefused,
      boundEvidenceIds: Object.values(this.facts.state.items).filter(fact => bound(fact, tree)).map(fact => fact.id),
    };
    this.emitEvent('evidence_gate', { round: st.round, pass: g.pass, settle: g.settle, gaps: g.gaps, head });
    // judged met, but its cited evidence no longer describes the files: the lead may review it again (review-batches.js)
    const revisable = g.gaps.filter((x) => x.requirementId && st.reviewResults[x.requirementId]?.status === 'met').map((x) => x.requirementId);
    if (revisable.length) st.gateRevisable = revisable; else delete st.gateRevisable;
    if (g.pass) { st.finalChecklist = this.reviewChecklist(); return null; }
    if (!st.gateRefused) {
      st.gateRefused = 1;
      const fresh = st.gate.boundEvidenceIds.filter((id) => { const f = this.facts.get(id); return f && (f.kind !== 'check' || f.status === 'pass'); });
      return protocol.FEEDBACK.gateRefused(g.gaps, { fresh, revisionBatchId: require('./review-batches').reviewRevisionBatch(this)?.batchId || null });
    }
    st.finalChecklist = this.reviewChecklist();
    this.gateOutcome = { status: g.settle === 'PARTIAL' ? 'partial' : 'unverified', text: `the evidence gate could not verify the result: ${g.gaps.map((x) => `${x.requirementId ? `${x.requirementId} ` : ''}${x.problem}`).join('; ').slice(0, 600)}` };
    return null;
  },
});
