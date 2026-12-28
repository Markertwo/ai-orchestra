'use strict';
const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const { ID_PATTERN } = require('./run-store');
const { publicContent } = require('./public-content');
const sha = value => crypto.createHash('sha256').update(value).digest('hex');
const FILES = ['report.json', 'report.md', 'delivery_report.json', 'delivery_report.md',
  'app_observation_report.json', 'app_observation_report.md'];
function bytes(file, limit = 32 * 1024 * 1024) {
  const stat = fs.lstatSync(file);
  if (!stat.isFile() || stat.isSymbolicLink() || stat.size > limit) throw new Error('来源文件不可用或超过大小限制');
  return fs.readFileSync(file);
}
function eventRows(text) {
  const rows = text.split(/\r?\n/).filter(Boolean).map(raw => ({ raw, event: JSON.parse(raw) }));
  const ids = rows.map(row => row.event.seq).filter(Number.isInteger);
  if (new Set(ids).size !== ids.length) throw new Error('来源事件序号重复');
  return rows;
}
function observedEvent(record, rows) {
  for (const source of record.sources || []) {
    const matches = rows.filter(row => {
      if (Number.isInteger(source.seq) && row.event.seq !== source.seq) return false;
      if (row.event.type !== source.eventType) return false;
      if (row.event.type === 'notice') return sha('notice:' + row.event.code) === record.fingerprint &&
        publicContent(row.event.message) === record.observation;
      if (row.event.type === 'leader_decision' && source.field === 'review.notes') {
        return row.event.review?.notes === record.observation && sha('lead-note:' + record.observation) === record.fingerprint;
      }
      return false;
    });
    if (matches.length) return matches.at(-1);
  }
  return null;
}
function recordsOf(observation, rows, runId, manifestHash) {
  const records = new Map();
  for (const record of observation.records || []) {
    if (!/^[a-f0-9]{64}$/.test(record.fingerprint || '') || typeof record.observation !== 'string') continue;
    const row = observedEvent(record, rows);
    if (!row) continue;
    records.set(record.fingerprint, publicContent({
      fingerprint: record.fingerprint, observation: record.observation, impact: record.impact || '',
      attribution: { hypothesis: 'unknown', confidence: 'unknown' }, reproduction: record.reproduction || '',
      suggestion: record.suggestion || '',
      source: { runId, manifestHash, eventSeq: row.event.seq, eventType: row.event.type,
        eventHash: sha(row.raw), code: row.event.code || 'lead_note' },
    }));
  }
  return [...records.values()];
}
function inspectObservationRun(runsDir, runId, pin) {
  try {
    if (!ID_PATTERN.test(runId) || runId === '_observations') throw new Error('无效的来源运行');
    const directory = path.join(runsDir, runId);
    if (!fs.lstatSync(directory).isDirectory() || fs.lstatSync(directory).isSymbolicLink()) throw new Error('来源目录不可用');
    const manifestBytes = bytes(path.join(directory, 'reports-manifest.json'), 1024 * 1024);
    const manifestHash = sha(manifestBytes);
    if (pin && pin.manifestHash !== manifestHash) return { status: 'changed', runId, reason: '报告清单已变化' };
    const manifest = JSON.parse(manifestBytes);
    const contents = {};
    for (const file of FILES) {
      const data = bytes(path.join(directory, file));
      if (sha(data) !== manifest.files?.[file]) throw new Error('双报告内容与清单不一致');
      contents[file] = data;
    }
    const delivery = JSON.parse(contents['delivery_report.json']);
    const observation = JSON.parse(contents['app_observation_report.json']);
    if (delivery.runId !== runId || observation.runId !== runId || delivery.reportSet !== manifest.reportSet) {
      throw new Error('报告的运行或版本不一致');
    }
    const journal = bytes(path.join(directory, 'log.jsonl'), 64 * 1024 * 1024);
    const logHash = sha(journal);
    if (pin && pin.logHash !== logHash) return { status: 'changed', runId, reason: '公开来源日志已变化' };
    const rows = eventRows(journal.toString('utf8'));
    if (!rows.some(row => row.event.type === 'run_finished') && !delivery.recoverySnapshot) {
      throw new Error('运行尚无最终回执或恢复事实快照');
    }
    return { status: 'valid', runId, manifestHash, logHash, reportHash: sha(contents['app_observation_report.json']),
      records: recordsOf(observation, rows, runId, manifestHash) };
  } catch (error) {
    return { status: error.code === 'ENOENT' ? 'missing' : 'invalid', runId, reason: error.message };
  }
}
module.exports = { inspectObservationRun, sha };

