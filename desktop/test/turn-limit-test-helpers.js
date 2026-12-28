'use strict';
// Shared helpers for the sequential fake-PTY turn-limit integration groups.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { setup, delegate, done: unreviewedDone, worker, fence } = require('./helpers');
// Positive lifecycle fixtures finish with an observed Lead read, as the real evidence contract requires.
// The separate AT19 fixture deliberately has no read/check/artifact and must stay UNVERIFIED.
const REVIEW = { tool: 'Read', path: 'README.md' };
const done = (extra = {}) => { const step = unreviewedDone(extra); return { ...step, trace: true, actions: [...(step.actions || []), REVIEW] }; };

const T = { timeout: 120000 };
const ok = (name, opts, fn, before) => test(name, T, async () => {
  const h = await setup(opts);
  try {
    if (before) before(h); const result = await h.conductor.run(); await fn(h, result);
    if (result.status === 'done') {
      const accesses = Object.values(h.conductor.st.facts.items).filter(e => e.kind === 'lead' && e.producer === 'app_observed_lead');
      assert.ok(accesses.some(e => e.steps.some(s => s.kind === 'read' && /README\.md$/i.test(s.file))), 'completion includes an observed Lead access');
      assert.equal(h.conductor.st.gate.pass, true, 'legacy completion also passed the evidence gate');
    }
  } finally { h.cleanup(); }
});
const leadPrompts = (h) => h.prompts().filter((p) => p.role === 'lead' && p.prompt).map((p) => p.prompt);
const workerPrompts = (h) => h.prompts().filter((p) => p.role === 'worker' && p.prompt).map((p) => p.prompt);
const decision = (fields) => ({ reply: fence({ summary: 's', task: '', title: 't', approved: false, ...fields }), ...(fields.decision === 'done' ? { trace: true, actions: [REVIEW] } : {}) });

const noteDuringRound1 = (text, after = 1200) => (h) => h.conductor.on('event', (e) => {
  if (e.type === 'executor_started' && e.round === 1) setTimeout(() => h.conductor.addNote(text), after);
});

module.exports = { test, assert, fs, path, ok, leadPrompts, workerPrompts, decision, noteDuringRound1, setup, delegate, done, worker, fence };
