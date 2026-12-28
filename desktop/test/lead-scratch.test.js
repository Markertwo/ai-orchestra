'use strict';
require('../scripts/test-sandbox').root();
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const os = require('node:os');
const { operate } = require('../src/lead-scratch');

test('Lead notes stay run-local, are attributed to Lead, and cannot escape into delivery or controller files', () => {
  const base = fs.mkdtempSync(path.join(os.tmpdir(), 'orch-scratch-'));
  const runDir = path.join(base, 'run-1');
  const leadScratchRoot = path.join(runDir, 'lead-scratch');
  fs.mkdirSync(leadScratchRoot, { recursive: true });
  const cfg = { role: 'lead', runDir, runId: 'run-1', leadScratchRoot };
  try {
    const result = operate(cfg, 'write_note', { runId: 'run-1', path: '分析/check.js', content: 'console.log(2 + 3)' });
    assert.equal(result.producer, 'lead');
    assert.equal(result.deliveryArtifact, false);
    assert.match(result.sha256, /^[a-f0-9]{64}$/);
    assert.equal(operate(cfg, 'read_note', { runId: 'run-1', path: '分析/check.js' }).content, 'console.log(2 + 3)');
    for (const name of ['../state.json', '../../delivery.txt', 'a/../../../escape', path.join(base, 'outside'), 'C:\\Windows\\x', '//server/share/a']) assert.throws(() => operate(cfg, 'write_note', { runId: 'run-1', path: name, content: 'bad' }), undefined, name);
    assert.throws(() => operate({ ...cfg, role: 'worker' }, 'write_note', { runId: 'run-1', path: 'x', content: 'bad' }), /not bound/);
    assert.throws(() => operate({ ...cfg, runId: 'other-run' }, 'read_note', { runId: 'other-run', path: '分析/check.js' }), /not bound/);
    const outside = path.join(base, 'outside'); fs.mkdirSync(outside);
    fs.symlinkSync(outside, path.join(leadScratchRoot, 'link'), process.platform === 'win32' ? 'junction' : 'dir');
    assert.throws(() => operate(cfg, 'write_note', { runId: 'run-1', path: 'link/a.txt', content: 'bad' }));
    assert.throws(() => operate(cfg, 'write_note', { runId: 'old-run', path: 'stale.txt', content: 'bad' }));
    assert.deepEqual(fs.readdirSync(outside), []);
  } finally { fs.rmSync(base, { recursive: true, force: true }); }
});
