'use strict';

// Evidence bound, deliberately narrow lessons. A lesson can record a check's observed failure and later clean pass;
// it does not infer why the check failed or turn the observation into policy.
const crypto = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');
const { atomicWrite } = require('./run-store');
const { EvidenceArchive } = require('./evidence-archive');

const FORMAT = 'orchestra-lessons-v1';
const APP_VERSION = (() => { try { return require('../package.json').version; } catch { return '0.0.0'; } })();
const POLICY_VERSION = 2;
const hash = (s) => crypto.createHash('sha256').update(s).digest('hex');
const safeId = (s) => typeof s === 'string' && /^[A-Za-z0-9_-]{1,100}$/.test(s);
const canonical = (p) => fs.realpathSync.native(path.resolve(p));
function within(root, child) { const rel = path.relative(root, child); return rel === '' || (!path.isAbsolute(rel) && rel !== '..' && !rel.startsWith(`..${path.sep}`)); }
function jsonFile(file) { const st = fs.lstatSync(file); if (!st.isFile() || st.isSymbolicLink()) throw new Error('lesson record is not a regular file'); return JSON.parse(fs.readFileSync(file, 'utf8')); }
function parseLog(runDir) {
  const file = path.join(runDir, 'log.jsonl');
  const text = fs.readFileSync(file, 'utf8');
  const events = [];
  for (const [index, raw] of text.split(/\r?\n/).entries()) {
    if (!raw.trim()) continue;
    try { const event = JSON.parse(raw); if (event && Number.isInteger(event.seq)) events.push({ event, raw: `${raw}\n`, line: index + 1 }); } catch { /* Ignore torn/invalid lines: they cannot be evidence. */ }
  }
  return events;
}
function eventRef(runDir, runId, entry) {
  const ref = { runId, eventSeq: entry.event.seq, eventType: entry.event.type, eventHash: hash(entry.raw) };
  if (typeof entry.event.attachment === 'string' && /^verify-[A-Za-z0-9_-]+\.txt$/.test(entry.event.attachment)) {
    try {
      const file = path.join(runDir, entry.event.attachment), st = fs.lstatSync(file);
      if (st.isFile() && !st.isSymbolicLink()) ref.attachment = { name: entry.event.attachment, sha256: hash(fs.readFileSync(file)) };
    } catch { /* event remains usable, but source view reports missing attachment */ }
  }
  return ref;
}
function appMajor(version) { const n = Number(String(version || '').split('.')[0]); return Number.isFinite(n) ? n : 0; }
function cleanAccepted(run, runId) {
  const report = run && run.report, finish = run && run.finish && run.finish.event, last = report?.verify?.last;
  const commit = finish?.final_head;
  return Boolean(/^[a-f0-9]{40,64}$/i.test(String(commit || '')) && finish.status === 'done' && finish.verdict?.code === 'accepted' &&
    report?.runId === runId && report?.verdict?.code === 'accepted' && report?.verify?.configured && last?.status === 'pass' && last?.treeClean === true &&
    report?.changes?.final === commit && Array.isArray(report.changes.uncommitted) && report.changes.uncommitted.length === 0 && !(report?.evidenceGaps || []).length);
}
function hasDefinition(check) { return typeof check?.checkDefinitionHash === 'string' && /^[a-f0-9]{64}$/i.test(check.checkDefinitionHash); }
function checksMatchReport(event, reportLast) {
  if (!reportLast || event.phase !== 'on_done' || reportLast.phase !== event.phase || reportLast.round !== event.round ||
    reportLast.status !== event.status || reportLast.treeClean !== event.tree_clean || !Array.isArray(event.checks) || !Array.isArray(reportLast.checks) || event.checks.length !== reportLast.checks.length) return false;
  return event.checks.every((check, i) => {
    const saved = reportLast.checks[i];
    return check.id === saved.id && check.name === saved.name && check.status === saved.status &&
      (check.checkDefinitionHash || null) === (saved.checkDefinitionHash || null);
  });
}
function finalOnDoneMatches(run) {
  const latest = [...run.entries].reverse().find((x) => x.event.type === 'verify_result' && x.event.phase === 'on_done');
  return Boolean(latest && checksMatchReport(latest.event, run.report?.verify?.last) && checksMatchReport(latest.event, run.report?.verify?.runs?.at(-1)));
}

class LessonStore {
  constructor({ runsDir }) {
    if (!runsDir) throw new Error('runsDir is required');
    fs.mkdirSync(path.resolve(runsDir), { recursive: true });
    this.runsDir = canonical(runsDir);
    this.root = path.join(this.runsDir, 'lessons', 'v1');
    for (const dir of [path.join(this.runsDir, 'lessons'), this.root]) {
      try { const st = fs.lstatSync(dir); if (st.isSymbolicLink() || !st.isDirectory()) throw new Error('lessons path must contain only real directories'); }
      catch (e) { if (e.code !== 'ENOENT') throw e; }
    }
    fs.mkdirSync(this.root, { recursive: true });
    const real = canonical(this.root);
    if (!within(this.runsDir, real)) throw new Error('lessons directory escapes runsDir');
    this.root = real;
  }
  runDir(runId) {
    if (!safeId(runId)) throw new Error('invalid run id');
    const requested = path.join(this.runsDir, runId);
    const stat = fs.lstatSync(requested);
    if (!stat.isDirectory() || stat.isSymbolicLink()) throw new Error('run id must name a real run directory');
    const real = canonical(requested);
    if (real !== requested || !within(this.runsDir, real) || real === this.root) throw new Error('run path escapes runsDir');
    return real;
  }
  file(id) { if (!safeId(id)) throw new Error('invalid lesson id'); return path.join(this.root, `${id}.json`); }
  read(id) {
    const item = jsonFile(this.file(id));
    if (item.format !== FORMAT || item.id !== id) throw new Error('lesson format or id is invalid');
    return item;
  }
  write(item) { atomicWrite(this.file(item.id), `${JSON.stringify(item, null, 2)}\n`); return item; }
  list({ workspace, statuses } = {}) {
    let scope = null;
    if (workspace) { try { scope = canonical(workspace); } catch { return []; } }
    const wanted = statuses ? new Set(statuses) : null;
    const out = [];
    for (const name of fs.readdirSync(this.root)) {
      if (!/^[a-f0-9]{64}\.json$/.test(name)) continue;
      try {
        const item = this.read(name.slice(0, -5));
        if (scope && item.scope !== scope) continue;
        const compatible = this.compatible(item);
        if (!compatible && item.status === 'active') {
          item.status = 'candidate'; item.invalidatedAt = new Date().toISOString();
          item.invalidReason = !hasDefinition(item.check) || !item.requiredChecks?.length || item.requiredChecks.some((c) => !hasDefinition(c))
            ? '旧格式经验缺少完整检查定义指纹，保留来源供查看，但不能继续注入或声称同一检查已验证。'
            : '经验规则版本已过期，需按当前验证规则重新验证'; item.updatedAt = item.invalidatedAt;
          try { this.write(item); } catch { /* fail closed in this read */ }
        }
        if (item.status === 'active' && !this.sourcesValid(item)) {
          item.status = 'candidate'; item.invalidatedAt = new Date().toISOString(); item.invalidReason = '来源或验证运行已删除或发生变化'; item.updatedAt = item.invalidatedAt;
          try { this.write(item); } catch { /* fail closed in this read */ }
          continue;
        }
        if (wanted && !wanted.has(item.status)) continue;
        item.compatible = compatible;
        out.push(item);
      } catch { /* Corrupt records are not trusted or injected. */ }
    }
    return out.sort((a, b) => b.updatedAt.localeCompare(a.updatedAt));
  }
  compatible(item) { return item.version === 1 && item.policyVersion === POLICY_VERSION && item.appMajor === appMajor(APP_VERSION); }
  verifyEvent(ref) {
    if (!ref || !safeId(ref.runId) || !Number.isInteger(ref.eventSeq) || ref.eventSeq < 1) return null;
    let dir, entries;
    try { dir = this.runDir(ref.runId); entries = parseLog(dir); } catch { return null; }
    const entry = entries.find((x) => x.event.seq === ref.eventSeq);
    if (!entry || entry.event.type !== ref.eventType || hash(entry.raw) !== ref.eventHash) return null;
    if (ref.attachment) {
      if (!/^verify-[A-Za-z0-9_-]+\.txt$/.test(ref.attachment.name)) return null;
      try { const f = path.join(dir, ref.attachment.name), st = fs.lstatSync(f); if (!st.isFile() || st.isSymbolicLink() || hash(fs.readFileSync(f)) !== ref.attachment.sha256) return null; } catch { return null; }
    }
    return { dir, event: entry.event, entry };
  }
  inspectRun(runId) {
    const dir = this.runDir(runId), entries = parseLog(dir);
    const start = entries.find((x) => x.event.type === 'run_started')?.event;
    const finish = entries.findLast((x) => x.event.type === 'run_finished');
    if (!start || !finish) throw new Error('run has no complete application event record');
    let report;
    try { report = jsonFile(path.join(dir, 'report.json')); } catch { report = null; }
    return { dir, entries, start, finish, report };
  }
  sourcesValid(item) {
    const failed = this.verifyEvent(item.source);
    if (!failed || failed.event.type !== 'verify_result' || failed.event.status !== 'fail' || failed.event.tree_clean !== true ||
      !failed.event.checks?.some((c) => c.id === item.check?.id && c.name === item.check?.name && c.status === 'fail' && (c.checkDefinitionHash || null) === (item.check?.checkDefinitionHash || null))) return false;
    try { if (canonical(this.inspectRun(item.source.runId).start.workspace) !== item.scope) return false; } catch { return false; }
    const expectedClaim = `曾在运行 ${item.source.runId} 的清洁工作树上观察到检查“${item.check.name}”失败。此记录只陈述可追溯的检查结果，不推断根因或修复方法。`;
    const required = Array.isArray(item.requiredChecks) ? item.requiredChecks : null;
    if (required && JSON.stringify(required) !== JSON.stringify(failed.event.checks.map((c) => ({ id: c.id, name: c.name, checkDefinitionHash: c.checkDefinitionHash || null })))) return false;
    const expectedId = hash(JSON.stringify([FORMAT, item.scope, item.source.eventHash, item.check.id, item.check.name, required]));
    if (item.claim !== expectedClaim || item.id !== expectedId) return false;
    if (['validated', 'active'].includes(item.status) && !item.validation) return false;
    if (item.validation) {
      if (!required?.length || required.some((c) => !hasDefinition(c)) || !hasDefinition(item.check)) return false;
      if (!required.some((c) => c.id === item.check.id && c.name === item.check.name && c.checkDefinitionHash === item.check.checkDefinitionHash)) return false;
      if (item.validation.source?.runId === item.source.runId) return false;
      const passed = this.verifyEvent(item.validation.source);
      if (!passed || passed.event.type !== 'verify_result' || passed.event.status !== 'pass' || passed.event.tree_clean !== true) return false;
      const checked = passed.event.checks?.find((c) => c.id === item.check.id && c.name === item.check.name && c.status === 'pass' && c.checkDefinitionHash === item.check.checkDefinitionHash);
      if (!checked || required.some((need) => !passed.event.checks?.some((c) => c.id === need.id && c.name === need.name && c.checkDefinitionHash === need.checkDefinitionHash && c.status === 'pass'))) return false;
      const run = this.inspectRun(item.validation.source.runId);
      if (!cleanAccepted(run, item.validation.source.runId) || run.finish.event.final_head !== item.validation.commit ||
        !finalOnDoneMatches(run)) return false;
      const lastOnDone = [...run.entries].reverse().find((x) => x.event.type === 'verify_result' && x.event.phase === 'on_done');
      if (lastOnDone.event.seq !== passed.entry.event.seq) return false;
      try { if (canonical(run.start.workspace) !== item.scope) return false; } catch { return false; }
    }
    return true;
  }
  discover(runId) {
    const run = this.inspectRun(runId), scope = canonical(run.start.workspace);
    const made = [];
    for (const row of run.entries) {
      const e = row.event;
      if (e.type !== 'verify_result' || e.status !== 'fail' || e.tree_clean !== true || !Array.isArray(e.checks)) continue;
      for (const check of e.checks) {
        if (check.status !== 'fail' || typeof check.id !== 'string' || typeof check.name !== 'string') continue;
        const source = eventRef(run.dir, runId, row);
        const requiredChecks = e.checks.map((c) => ({ id: c.id, name: c.name, checkDefinitionHash: c.checkDefinitionHash || null }));
        const id = hash(JSON.stringify([FORMAT, scope, source.eventHash, check.id, check.name, requiredChecks]));
        const file = this.file(id);
        if (fs.existsSync(file)) { made.push(this.read(id)); continue; }
        const missingDefinition = requiredChecks.some((c) => !hasDefinition(c));
        made.push(this.write({ format: FORMAT, version: 1, id, status: 'candidate', scope,
          claim: `曾在运行 ${runId} 的清洁工作树上观察到检查“${check.name}”失败。此记录只陈述可追溯的检查结果，不推断根因或修复方法。`,
          check: { id: check.id, name: check.name, checkDefinitionHash: check.checkDefinitionHash || null }, requiredChecks, source,
          validation: null, validationReason: missingDefinition ? '来源是旧格式验收记录，缺少检查定义指纹；可查看来源，但无法证明后来运行的是同一命令与超时设置。' : '尚无同项目、同定义检查的干净交付通过记录；普通成功或脏树结果不构成验证。',
          counterexamples: ['暂未记录反例；缺少反例不表示主张具有普遍性。'], invalidation: ['来源事件、输出附件或对应运行被删除或篡改', '检查定义或项目工作区发生变化'],
          policyVersion: POLICY_VERSION, appMajor: appMajor(APP_VERSION), createdAt: new Date().toISOString(), updatedAt: new Date().toISOString() }));
      }
    }
    // A later run can provide a candidate validation, but it never activates the lesson.
    const report = run.report, last = report?.verify?.last;
    if (cleanAccepted(run, runId)) {
      const passed = finalOnDoneMatches(run) && [...run.entries].reverse().find((row) => row.event.type === 'verify_result' && row.event.phase === 'on_done' && row.event.phase === last.phase && row.event.round === last.round && row.event.status === 'pass' && row.event.tree_clean === true && row.event.checks?.length && checksMatchReport(row.event, last));
      if (passed) for (const candidate of this.list({ workspace: scope, statuses: ['candidate'] })) {
        const check = passed.event.checks.find((c) => c.id === candidate.check.id && c.name === candidate.check.name && c.status === 'pass' && hasDefinition(c) && c.checkDefinitionHash === candidate.check.checkDefinitionHash);
        if (!check || candidate.source.runId === runId || !candidate.requiredChecks?.length || candidate.requiredChecks.some((need) => !hasDefinition(need) || !passed.event.checks.some((c) => c.id === need.id && c.name === need.name && c.checkDefinitionHash === need.checkDefinitionHash && c.status === 'pass'))) continue;
        candidate.status = 'validated'; candidate.validation = { source: eventRef(run.dir, runId, passed), commit: run.finish.event.final_head,
          verdict: 'accepted', checkedAt: new Date().toISOString() };
        candidate.validationReason = '限定观察已核验：同项目、同定义的必需检查先有失败记录，后在最终 on_done 验收及一致的报告记录中通过，并交付到干净 accepted commit。它不证明失败根因或任意更广泛主张。'; candidate.updatedAt = new Date().toISOString();
        if (this.sourcesValid(candidate)) this.write(candidate);
      }
    }
    return made;
  }
  validateCandidate(id, runId) {
    const item = this.read(id);
    if (item.status !== 'candidate') throw new Error('only a candidate can be validated');
    const run = this.inspectRun(runId);
    const scope = canonical(run.start.workspace);
    if (scope !== item.scope || runId === item.source.runId) throw new Error('validation run must be a different run in the same canonical project');
    const source = this.verifyEvent(item.source);
    const sourceChecks = source?.event.checks;
    const oldDefinition = !hasDefinition(item.check) || !item.requiredChecks?.length || item.requiredChecks.some((c) => !hasDefinition(c));
    if (!source || !sourceChecks?.every(hasDefinition) || oldDefinition) {
      item.validationReason = '来源验收日志缺少完整检查定义指纹；候选可查看，但无法证明后来执行的是同一组命令和有效超时设置。'; item.updatedAt = new Date().toISOString(); this.write(item); throw new Error(item.validationReason);
    }
    const p = finalOnDoneMatches(run) && [...run.entries].reverse().find((x) => x.event.type === 'verify_result' && x.event.phase === 'on_done' && x.event.phase === run.report?.verify?.last?.phase && x.event.round === run.report?.verify?.last?.round && x.event.status === 'pass' && x.event.tree_clean === true && checksMatchReport(x.event, run.report?.verify?.last) && item.requiredChecks.every((need) => x.event.checks?.some((c) => c.id === need.id && c.name === need.name && c.checkDefinitionHash === need.checkDefinitionHash && c.status === 'pass')));
    const report = run.report, finish = run.finish.event, last = report?.verify?.last;
    if (!p || !cleanAccepted(run, runId) || !last?.checks?.some((c) => c.id === item.check.id && c.name === item.check.name && c.checkDefinitionHash === item.check.checkDefinitionHash && c.status === 'pass')) {
      item.validationReason = '缺少一致的最终 on_done 事件、同定义必需检查通过、干净 accepted 交付或匹配报告；不能验证该记录。'; item.updatedAt = new Date().toISOString(); this.write(item); throw new Error(item.validationReason);
    }
    item.status = 'validated'; item.validation = { source: eventRef(run.dir, runId, p), commit: finish.final_head, verdict: 'accepted', checkedAt: new Date().toISOString() };
    item.validationReason = '限定观察已核验：同项目、同定义的必需检查先有失败记录，后在最终 on_done 验收及一致的报告记录中通过，并交付到干净 accepted commit。它不证明失败根因或任意更广泛主张。'; item.updatedAt = new Date().toISOString();
    if (!this.sourcesValid(item)) throw new Error('source chain failed revalidation');
    return this.write(item);
  }
  activate(id) { const item = this.read(id); if (!['validated', 'revoked'].includes(item.status) || !this.compatible(item) || !this.sourcesValid(item)) throw new Error('lesson lacks current valid evidence'); item.status = 'active'; item.updatedAt = new Date().toISOString(); return this.write(item); }
  revoke(id) { const item = this.read(id); if (!['active', 'validated'].includes(item.status)) throw new Error('only validated or active lessons can be revoked'); item.status = 'revoked'; item.updatedAt = new Date().toISOString(); return this.write(item); }
  validationRuns(id) {
    const item = this.read(id);
    if (item.status !== 'candidate') return [];
    const out = [];
    for (const name of fs.readdirSync(this.runsDir)) {
      if (!safeId(name) || name === item.source.runId) continue;
      try {
        const run = this.inspectRun(name);
        const last = run.report?.verify?.last;
        if (canonical(run.start.workspace) !== item.scope || !cleanAccepted(run, name) || !hasDefinition(item.check) || !item.requiredChecks?.length || item.requiredChecks.some((need) => !hasDefinition(need))) continue;
        if (!last.checks?.some((c) => c.id === item.check.id && c.name === item.check.name && c.checkDefinitionHash === item.check.checkDefinitionHash && c.status === 'pass')) continue;
        if (!finalOnDoneMatches(run) || ![...run.entries].reverse().some((x) => x.event.type === 'verify_result' && x.event.phase === 'on_done' && x.event.phase === last.phase && x.event.round === last.round && x.event.status === 'pass' && x.event.tree_clean === true && checksMatchReport(x.event, last) && item.requiredChecks.every((need) => x.event.checks?.some((c) => c.id === need.id && c.name === need.name && c.checkDefinitionHash === need.checkDefinitionHash && c.status === 'pass')))) continue;
        out.push({ runId: name, goal: String(run.start.goal || '').slice(0, 100), commit: run.finish.event.final_head });
      } catch { /* an incomplete/old run is not a validation option */ }
    }
    return out.sort((a, b) => b.runId.localeCompare(a.runId)).slice(0, 100);
  }
  readSource(id, which = 'source', { offset = 0, limit = 20000 } = {}) {
    const item = this.read(id), ref = which === 'validation' ? item.validation?.source : item.source;
    if (!ref) throw new Error('lesson source is unavailable');
    const checked = this.verifyEvent(ref); if (!checked) throw new Error('lesson source is missing or changed');
    let body = JSON.stringify(checked.event, null, 2);
    const sourceId = checked.event.sourceId || checked.event.evidence?.sourceId;
    if (sourceId) {
      const archive = new EvidenceArchive(checked.dir, { create: false });
      const source = archive.readSource(sourceId);
      if (source.status !== 'ok') throw new Error(`B01 source is ${source.status}`);
      const declared = checked.event.evidence || checked.event;
      if (declared.ref && declared.ref !== source.source.ref || declared.sha256 && declared.sha256 !== source.source.sha256) throw new Error('B01 event reference does not match the archive');
      body += `\n\n--- B01 正文 (${source.source.sha256}) ---\n${source.text}`;
    }
    if (ref.attachment) body += `\n\n--- 检查输出 (${ref.attachment.name}) ---\n${fs.readFileSync(path.join(checked.dir, ref.attachment.name), 'utf8')}`;
    return this.sourcePage(body, { lessonId: id, which, runId: ref.runId, eventSeq: ref.eventSeq }, offset, limit);
  }
  sourcePage(body, metadata, offset, limit) {
    const start = Number.isSafeInteger(offset) ? Math.max(0, Math.min(body.length, offset)) : 0;
    const size = Number.isSafeInteger(limit) ? Math.max(1, Math.min(20000, limit)) : 20000;
    let end = Math.min(body.length, start + size);
    if (end < body.length && /[\uD800-\uDBFF]/.test(body[end - 1] || '') && /[\uDC00-\uDFFF]/.test(body[end] || '')) end--;
    const text = body.slice(start, end);
    return { ...metadata, text, offset: start, totalChars: body.length, truncated: end < body.length, nextOffset: end < body.length ? end : null };
  }
  readEventSource(runId, eventSeq, { offset = 0, limit = 20000 } = {}) {
    if (!Number.isInteger(eventSeq) || eventSeq < 1) throw new Error('invalid event sequence');
    const run = this.inspectRun(runId), entry = run.entries.find((x) => x.event.seq === eventSeq);
    if (!entry) throw new Error('event is unavailable');
    let body = JSON.stringify(entry.event, null, 2);
    const sourceId = entry.event.sourceId || entry.event.evidence?.sourceId;
    if (sourceId) {
      const archive = new EvidenceArchive(run.dir, { create: false }), source = archive.readSource(sourceId);
      if (source.status !== 'ok') throw new Error(`B01 source is ${source.status}`);
      const declared = entry.event.evidence || entry.event;
      if (declared.ref && declared.ref !== source.source.ref || declared.sha256 && declared.sha256 !== source.source.sha256) throw new Error('B01 event reference does not match the archive');
      body += `\n\n--- B01 正文 (${source.source.sha256}) ---\n${source.text}`;
    }
    return this.sourcePage(body, { runId, eventSeq }, offset, limit);
  }
}

module.exports = { LessonStore, FORMAT };
