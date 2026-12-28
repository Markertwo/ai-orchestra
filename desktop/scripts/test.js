'use strict';
require('./test-sandbox').root();
// New test files default to integration: adding a file never silently removes it from the full gate.
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawnSync, execFileSync } = require('node:child_process');
const crypto = require('node:crypto');
const root = path.resolve(__dirname, '..');
const repository = path.resolve(root, '..');
// Test fixture Git must stop before the source repository, even if a fixture forgot to create its own .git.
const ceilings = [...new Set([...(process.env.GIT_CEILING_DIRECTORIES || '').split(path.delimiter).filter(Boolean), repository])];
const testEnvironment = { ...process.env, ORCH_TEST_PRELOAD: '1', GIT_CEILING_DIRECTORIES: ceilings.join(path.delimiter) };
function sourceRepositoryState() {
  if (!fs.existsSync(path.join(repository, '.git'))) return null;
  const query = args => execFileSync('git', args, { cwd: repository, windowsHide: true, encoding: 'utf8' });
  return { head: query(['rev-parse', 'HEAD']).trim(), stagedRawSha256: crypto.createHash('sha256').update(query(['diff', '--cached', '--raw', '-z'])).digest('hex') };
}
const sourceBefore = sourceRepositoryState();
const unit = new Set(['bridge-contracts.test.js', 'diagnostics.test.js', 'run-store.test.js', 'verification.test.js', 'progress.test.js', 'guard-rules.test.js', 'history.test.js', 'history-index.test.js', 'lessons.test.js', 'runtime-host.test.js', 'turn-findings.test.js', 'explore.test.js', 'scope-rules.test.js', 'evidence-archive.test.js', 'conductor-evidence.test.js', 'execution-boundaries.test.js', 'jobs.test.js', 'capabilities.test.js', 'baseline-metrics.test.js', 'run-trash.test.js', 'run-model.test.js', 'protocol-v2.test.js', 'reprice.test.js', 'efficiency.test.js', 'owned-process.test.js', 'ipc-contract.test.js', 'runs-location.test.js', 'renderer-namespace.test.js', 'suggest-checks.test.js']);
const mode = process.argv[2] || 'all';
if (!['unit', 'integration', 'all'].includes(mode)) { console.error('Usage: node scripts/test.js [unit|integration|all]'); process.exit(2); }
const files = fs.readdirSync(path.join(root, 'test')).filter((f) => f.endsWith('.test.js') && (mode === 'all' || unit.has(f) === (mode === 'unit'))).sort();
if (!files.length) { console.error('No tests selected'); process.exit(2); }
const cpuCount = typeof os.availableParallelism === 'function' ? os.availableParallelism() : os.cpus().length;
const defaultConcurrency = mode === 'unit' ? 1 : Math.max(1, Math.min(4, cpuCount || 1));
const requested = process.env.ORCH_TEST_CONCURRENCY === undefined ? defaultConcurrency : Number(process.env.ORCH_TEST_CONCURRENCY);
if (!Number.isInteger(requested) || requested < 1 || requested > 4) { console.error('ORCH_TEST_CONCURRENCY must be 1..4'); process.exit(2); }
// Seed the worker queue with known expensive integrations first. These are ordering estimates only:
// every discovered file still runs, and a miss simply falls back to file size as a rough proxy.
const durationHints = {
  'conductor-boundaries.test.js': 150000,
  'terminal-manager.test.js': 130000,
  'conductor-loop.test.js': 115000,
  'resume.test.js': 105000,
  'turn-limits-notes.test.js': 95000,
  'multiwindow.test.js': 90000,
  'conductor-decisions.test.js': 80000,
  'turn-limits-explore.test.js': 75000,
  'conductor-controls.test.js': 70000,
  'turn-limits-timeouts.test.js': 60000,
  'runtime-lifecycle-smoke.test.js': 50000,
  'turn-limits-rpc.test.js': 12000,
};
const estimate = (file) => durationHints[file] || fs.statSync(path.join(root, 'test', file)).size;
files.sort((a, b) => estimate(b) - estimate(a) || a.localeCompare(b));
console.log(`Testing ${mode}: ${files.length} files, concurrency ${requested} (longest estimated first)`);
const guiFiles = files.filter(file => file === 'runtime-lifecycle-smoke.test.js');
const parallelFiles = files.filter(file => !guiFiles.includes(file));
const argumentsForTests = [
  '--require', path.join(__dirname, 'test-sandbox.js'), '--test', '--test-reporter=tap',
  `--test-concurrency=${requested}`, ...parallelFiles.map(file => path.join(root, 'test', file)),
];
let result = parallelFiles.length ? spawnSync(process.execPath, argumentsForTests, {
  cwd: root, env: testEnvironment, stdio: 'inherit', windowsHide: true,
}) : { status: 0 };
if (result.status === 0 && guiFiles.length) {
  console.log('GUI lifecycle phase: isolated after the other test processes have exited; assertions unchanged');
  result = spawnSync(process.execPath, [
    '--require', path.join(__dirname, 'test-sandbox.js'), '--test', '--test-reporter=tap', '--test-concurrency=1',
    ...guiFiles.map(file => path.join(root, 'test', file)),
  ], { cwd: root, env: testEnvironment, stdio: 'inherit', windowsHide: true });
}
if (result.error) console.error(result.error.message);
let guardOk = true;
try { const sourceAfter = sourceRepositoryState(); guardOk = JSON.stringify(sourceAfter) === JSON.stringify(sourceBefore); console.log(JSON.stringify({ testSourceRepositoryGuard: guardOk ? 'PASS' : 'FAIL', before: sourceBefore, after: sourceAfter, parentDiscoveryCeiling: repository })); }
catch (error) { guardOk = false; console.error('source repository guard failed: ' + error.message); }
process.exit(guardOk ? result.status ?? 1 : 1);
