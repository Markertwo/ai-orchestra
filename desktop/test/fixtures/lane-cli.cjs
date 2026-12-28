'use strict';
// Deterministic subprocess CLI. It reads/writes actual fixture bytes and speaks public tool events.
const fs = require('node:fs'), path = require('node:path'), readline = require('node:readline');
let patches = [];
const send = value => process.stdout.write(JSON.stringify(value) + '\n');
const read = file => { try { return { text: fs.readFileSync(file, 'utf8'), ok: true }; } catch (e) { return { text: e.message, ok: false }; } };
readline.createInterface({ input: process.stdin }).on('line', line => {
  try {
    const { body, step, marker, id, turn } = JSON.parse(line), events = [];
    const native = (itemId, name, input, text, ok = true) => events.push(
      { kind: 'tool_call', phase: 'started', itemId, name, input },
      { kind: 'tool_result', phase: 'completed', itemId, text, isError: !ok });
    const found = [...body.matchAll(/Read the full App candidate diff: (.+)/g)].map(m => m[1].trim());
    if (found.length) patches = found;
    if (step.patches) {
      const values = patches.map(read), whole = values.map(v => v.text).join('');
      const text = step.dropFirst ? values.slice(1).map(v => v.text).join('') : whole;
      native('patch-' + turn, 'Bash', { command: patches.map(f => `Get-Content -Raw '${f}'`).join('; ') }, text, values.every(v => v.ok));
    }
    for (const name of step.read || []) { const file = path.resolve(name), value = read(file); native('read-' + turn + '-' + name, 'Read', { file_path: file }, value.text, value.ok); }
    for (const [name, content] of Object.entries(step.write || {})) { const file = path.resolve(name); fs.writeFileSync(file, content); native('write-' + turn + '-' + name, 'Write', { file_path: file, content }, 'written'); }
    const context = /runId "([^"]+)", runEpoch (\d+), roundIndex (\d+)/.exec(body) || [];
    const review = /REVIEW REQUIRED: judge batch "([^"]+)"/.exec(body) || /REVIEW REVISION AVAILABLE: batch "([^"]+)"/.exec(body) || [];
    const last = kind => [...body.matchAll(new RegExp('ev-' + kind + '-\\d+', 'g'))].at(-1)?.[0] || '';
    const values = { runId: context[1], runEpoch: context[2], roundIndex: context[3], reviewBatch: review[1], lastCheck: last('check'), lastDiff: last('diff') };
    const text = (step.reply || 'actual fixture work completed').replace(/\{\{(\w+)\}\}/g, (m, key) => values[key] ?? m);
    send({ events, result: { text, payload: { session_id: id, id: marker } } });
  } catch (error) { send({ error: error.stack }); }
});
