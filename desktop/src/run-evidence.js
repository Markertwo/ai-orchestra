'use strict';
const fs = require('node:fs');
const path = require('node:path');
const { publicContent } = require('./public-content');
function publicEvidenceFacts(items) {
  const fields = ['id', 'kind', 'producer', 'round', 'at', 'assignmentId', 'attemptId', 'delivery',
    'files', 'steps', 'outputEvidence', 'bundleEvidence', 'evidence', 'checks', 'status', 'attachment'];
  return Object.values(items || {}).map(item => publicContent(Object.fromEntries(
    fields.filter(key => Object.hasOwn(item, key)).map(key => [key, item[key]]))));
}
function publicEvidenceSources(runDir) {
  if (!runDir) return [];
  const file = path.join(runDir, 'evidence', 'index.json');
  if (!fs.existsSync(file)) return [];
  if (!fs.lstatSync(file).isFile() || fs.lstatSync(file).isSymbolicLink()) throw new Error('公开证据索引不可用');
  const index = JSON.parse(fs.readFileSync(file, 'utf8'));
  return (index.sources || []).filter(source => source.kind === 'public_events_stream' && source.role === 'lead').map(source => ({
    sourceId: source.sourceId, sha256: source.sha256, bytes: source.bytes, role: source.role, at: source.at, kind: source.kind,
  }));
}
module.exports = { publicEvidenceFacts, publicEvidenceSources };
