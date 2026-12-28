'use strict';
// Shared sequential PTY harness for the split Conductor integration regressions.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { setup, delegate, done, worker, fence } = require('./helpers');
const { Conductor } = require('../src/conductor');

const T = { timeout: 120000 };
const ok = (name, opts, fn) => test(name, T, async () => {
  const h = await setup(opts);
  try { await fn(h, await h.conductor.run()); } finally { h.cleanup(); }
});
// Control-flow ordering excludes audit records; T30 checks their contents and ordering separately.
const types = (h) => h.events.map((e) => e.type).filter((t) => !['boundary_check', 'message_sent', 'native_turn', 'public_events', 'lead_read_verification', 'progress_evidence', 'dispatch_receipt', 'usage', 'usage_live'].includes(t));
const writeOk = { tool: 'Write', path: 'ok.txt', content: 'x' };
const simple = (extra = {}) => ({
  lead: [delegate('Create ok.txt containing "x".', { summary: 'no ok.txt yet', title: 'Add flag' }), done()],
  worker: [worker('Created ok.txt.', [writeOk])],
  ...extra,
});
const askReply = (question, options = []) => ({ reply: fence({ decision: 'ask', summary: 'cannot go on', question, options, task: '', title: '', approved: false }) });

module.exports = { test, assert, fs, path, T, ok, types, writeOk, simple, setup, delegate, done, worker, fence, askReply, Conductor };
