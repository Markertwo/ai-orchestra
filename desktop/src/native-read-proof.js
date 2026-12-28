'use strict';
// Same completed-call/content rules as the frozen lane v2 auditor. Never infer
// success from a filename, a started call, or a model's description of a read.
// A Codex fileChange is the native apply_patch tool: it counts only when started and completed with status "completed"
// (failed/declined/inProgress or started-only never do). It has no output, so it can never prove a read.
const lf = value => String(value).replace(/\r\n|\r/g, '\n');
const failedOutput = text => /PathNotFound|Cannot find path|Could not find (?:file|a part of the path)|ENOENT|FileNotFoundException|FullyQualifiedErrorId\s*:/i.test(text);
function completedCalls(records) {
  const grouped = new Map(), seen = new Set();
  for (const r of records) {
    if (r.eventId && seen.has(r.eventId)) continue;
    if (r.eventId) seen.add(r.eventId);
    if (!r.itemId) continue;
    const group = grouped.get(r.itemId) || []; group.push(r); grouped.set(r.itemId, group);
  }
  return [...grouped.values()].flatMap(rows => {
    const start = rows.find(r => r.kind === 'tool_call' && r.phase === 'started');
    const claude = rows.findLast(r => r.kind === 'tool_result' && r.phase === 'completed' && r.isError !== undefined);
    const codex = rows.findLast(r => r.kind === 'tool_call' && r.phase === 'completed' && r.item?.type === 'commandExecution');
    const patch = rows.findLast(r => r.kind === 'tool_call' && r.phase === 'completed' && r.item?.type === 'fileChange');
    if (start && !claude && !codex && patch) {
      return [{ itemId: patch.itemId, name: start.name || 'apply_patch', input: patch.item, output: '', outputs: [], ok: patch.item.status === 'completed',
        changes: (patch.item.changes || []).map(c => ({ path: c.path, kind: c.kind?.type || c.kind })), publicEventIds: rows.map(r => r.eventId).filter(Boolean) }];
    }
    if (!start || (!claude && !codex)) return [];
    const end = claude || codex, streamed = rows.filter(r => r.kind === 'output_delta').map(r => r.text || '').join('');
    const aggregated = codex?.item.aggregatedOutput === '[stored in preceding output_delta records]' ? '' : codex?.item.aggregatedOutput || '';
    const outputs = claude ? [{ source: 'aggregated', output: claude.text || '' }] : [{ source: 'streamed', output: streamed }, { source: 'aggregated', output: aggregated }];
    const output = claude ? claude.text || '' : streamed || aggregated;
    const success = claude ? claude.isError === false : codex.item.exitCode === 0;
    return [{ itemId: end.itemId, name: start.name || '', input: start.input || start.item,
      output, outputs, ok: success && outputs.every(o => !failedOutput(o.output)), exitCode: codex?.item.exitCode, isError: claude?.isError,
      publicEventIds: rows.map(r => r.eventId).filter(Boolean) }];
  });
}
function outputBodies(call) {
  const raw = lf(call.output), bodies = [raw];
  if (call.name === 'Read') {
    const numbered = raw.split('\n').map(line => /^\s*(\d+)[\t\u2192](.*)$/.exec(line));
    if (numbered.every(Boolean) && numbered.every((m, i) => !i || Number(m[1]) === Number(numbered[i - 1][1]) + 1)) bodies.push(numbered.map(m => m[2]).join('\n'));
  }
  return bodies;
}
function wholeReadSource(call, content) {
  if (!call.ok || !String(content).length) return null;
  const match = (call.outputs || [{ source: 'streamed', output: call.output }]).find(o => outputBodies({ ...call, output: o.output }).some(body => body.includes(lf(content))));
  return match?.source || null;
}
const containsWhole = (call, content) => wholeReadSource(call, content) !== null;
module.exports = { completedCalls, outputBodies, containsWhole, wholeReadSource, lf };
