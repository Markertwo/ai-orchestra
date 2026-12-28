'use strict';
// A launcher's durable acknowledgement. A missing PID/checkpoint is never proof of non-delivery.
const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const { atomicWrite } = require('./run-store');
const ID = /^[A-Za-z0-9_-]{1,100}$/;
const hash = (record) => { const copy = { ...record }; delete copy.sha256; return crypto.createHash('sha256').update(JSON.stringify(copy)).digest('hex'); };
const matches = (a, b) => a && b && ['jobId', 'requestId', 'attempt', 'launchKey'].every((key) => a[key] === b[key]);
function receiptPath(runsDir, runId, create = false) {
  if (!ID.test(runId || '')) throw new Error('invalid launch run id');
  const root = fs.realpathSync.native(runsDir);
  const dir = path.join(root, runId);
  if (create) fs.mkdirSync(dir, { recursive: true });
  if (fs.lstatSync(dir).isSymbolicLink() || fs.realpathSync.native(dir) !== dir) throw new Error('launch receipt path contains an alias');
  const file = path.join(dir, 'launch-receipt.json');
  try { if (!fs.lstatSync(file).isFile() || fs.lstatSync(file).isSymbolicLink()) throw new Error('invalid launch receipt file'); } catch (e) { if (e.code !== 'ENOENT') throw e; }
  return file;
}
function readLaunchReceipt(runsDir, runId, job) {
  try {
    const file = receiptPath(runsDir, runId);
    if (fs.statSync(file).size > 16384) return null;
    const r = JSON.parse(fs.readFileSync(file, 'utf8'));
    return r?.format === 'orchestra-launch-v1' && r.runId === runId && matches(r.job, job) && r.sha256 === hash(r) && ['prepared', 'starting', 'not_dispatched'].includes(r.status) ? r : null;
  } catch { return null; }
}
function writeLaunchReceipt(runsDir, runId, job, status, detail = '') {
  if (!['prepared', 'starting', 'not_dispatched'].includes(status) || !job || !Number.isSafeInteger(job.attempt) || job.attempt < 1 || !['jobId', 'requestId', 'launchKey'].every((key) => typeof job[key] === 'string' && ID.test(job[key]))) throw new Error('invalid launch receipt identity');
  const prior = readLaunchReceipt(runsDir, runId, job);
  if (status === 'not_dispatched' && prior?.status !== 'prepared') throw new Error('non-delivery can only be acknowledged before the conductor starts');
  if (prior?.status === 'not_dispatched' || (status === 'prepared' && prior)) throw new Error('launch already acknowledged');
  const r = { format: 'orchestra-launch-v1', producer: 'app', runId, job: { ...job }, status, detail: String(detail).slice(0, 1000), at: new Date().toISOString() };
  r.sha256 = hash(r);
  atomicWrite(receiptPath(runsDir, runId, true), JSON.stringify(r, null, 2));
  return r;
}
module.exports = { readLaunchReceipt, writeLaunchReceipt };
