'use strict';
// App-verified, directly usable review paths. Worker prose never supplies these paths.
const fs = require('node:fs'), path = require('node:path'), crypto = require('node:crypto');
const { validArtifactPath } = require('./delivery-evidence');
const sha = bytes => crypto.createHash('sha256').update(bytes).digest('hex');
const regular = file => { try { const s = fs.lstatSync(file); return s.isFile() && !s.isSymbolicLink(); } catch (error) { if (error.code === 'ENOENT') return false; throw error; } };

function patchAlias(c, assignment, patchEvidence) {
  if (!/^evidence\/sha256\/[a-f0-9]{64}\.utf8$/.test(patchEvidence.ref)) throw new Error('Invalid App patch evidence reference');
  const root = fs.realpathSync.native(c.runDir), original = path.join(root, patchEvidence.ref);
  if (!regular(original)) throw new Error('App patch file is missing or not a regular file');
  const bytes = fs.readFileSync(original);
  if (sha(bytes) !== patchEvidence.sha256 || bytes.length !== patchEvidence.bytes) throw new Error('App patch bytes differ from their evidence');
  const parts = ['review', assignment.batchId, assignment.assignmentId];
  if (!parts.every(p => /^[a-zA-Z0-9_-]{1,64}$/.test(p))) throw new Error('Invalid review package identity');
  let directory = root;
  for (const part of parts) {
    directory = path.join(directory, part);
    if (!fs.existsSync(directory)) fs.mkdirSync(directory);
    const s = fs.lstatSync(directory);
    if (s.isSymbolicLink() || !s.isDirectory()) throw new Error('Review package directory must not be an alias');
  }
  const aliasRef = parts.join('/') + '/patch.diff', absolutePath = path.join(directory, 'patch.diff');
  if (fs.existsSync(absolutePath)) {
    if (!regular(absolutePath) || !fs.readFileSync(absolutePath).equals(bytes)) throw new Error('Existing review patch alias differs from App evidence');
  } else fs.writeFileSync(absolutePath, bytes, { flag: 'wx' });
  const evidence = c.archiveEvidence(bytes.toString('utf8'), { role: 'app', sourceEvent: 'batch_review', kind: 'review_patch_alias',
    // The index binds this stable Run-relative alias to the ORIGINAL content hash
    // and source. Both the alias and content-addressed blob survive archival.
    logicalId: `${c.runId}:${aliasRef}`, relatedRefs: [patchEvidence] });
  if (!evidence || evidence.sha256 !== patchEvidence.sha256 || sha(fs.readFileSync(absolutePath)) !== evidence.sha256) throw new Error('Review patch alias hash mismatch');
  return { absolutePath, originalAbsolutePath: original, aliasRef,
    leadWorkingDirectory: c.workspace, leadRelativePath: path.relative(c.workspace, absolutePath).replaceAll(path.sep, '/'),
    sha256: evidence.sha256, bytes: bytes.length, sourceId: evidence.sourceId, existsVerified: true };
}

function candidateReviewPaths(c, assignment, result) {
  const candidateDirectory = assignment.candidateDirectory || result.candidateDirectory || assignment.workspace || result.workspace;
  const patchEvidence = assignment.patchEvidence || result.patchEvidence;
  return {
    assignmentId: assignment.assignmentId, diffEvidenceId: assignment.diffEvidenceId || result.diffEvidenceId || null,
    patch: patchEvidence ? patchAlias(c, assignment, patchEvidence) : null,
    artifacts: (assignment.expectedArtifacts || []).map(name => {
      if (!validArtifactPath(name)) throw new Error('Invalid expected artifact in review package');
      const candidateAbsolutePath = path.resolve(candidateDirectory, name), primaryAbsolutePath = path.resolve(c.workspace, name);
      return { expectedArtifact: name, candidateAbsolutePath, candidateExists: regular(candidateAbsolutePath), primaryAbsolutePath, primaryExists: regular(primaryAbsolutePath) };
    }),
  };
}

function candidateReviewText(paths) {
  const patch = paths.patch;
  return `App review package for ${paths.assignmentId}; candidate diff evidence ${paths.diffEvidenceId || '(none)'}.\n` +
    (patch ? `Read the full App candidate diff: ${patch.absolutePath}\nApp verified patch exists; SHA-256 ${patch.sha256}; evidence source ${patch.sourceId}.\n` +
      `App patch alias ${patch.aliasRef}; native path from Lead cwd ${JSON.stringify(patch.leadWorkingDirectory)}: ${JSON.stringify(patch.leadRelativePath)}\n` : '') +
    paths.artifacts.map(a => `${a.expectedArtifact}:\n  candidate: ${JSON.stringify(a.candidateAbsolutePath)} (${a.candidateExists ? 'exists' : 'missing'})\n` +
      `  W1 primary: ${JSON.stringify(a.primaryAbsolutePath)} (${a.primaryExists ? 'exists' : 'not present before integration'})`).join('\n');
}

module.exports = { candidateReviewPaths, candidateReviewText };
