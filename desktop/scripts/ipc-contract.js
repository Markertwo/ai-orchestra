'use strict';
// Static agreement between the three hand-written sides of the bridge: main's handlers and events,
// the sandboxed preload (which cannot require a shared file), and the renderer's calls to window.orch.
// A misspelt channel or method otherwise fails only when a person clicks the control that uses it.
const fs = require('node:fs');
const path = require('node:path');

const all = (text, pattern) => [...text.matchAll(pattern)].map((m) => m[1]);
const missing = (from, into) => [...new Set(from)].filter((x) => !into.has(x)).sort();
const duplicates = (list) => [...new Set(list.filter((x, i) => list.indexOf(x) !== i))].sort();

// sources: { main, preload, senders: [text...], renderer: [{ file, text }...] }
function inspectSources({ main, preload, senders = [], renderer = [] }) {
  const errors = [];
  const handled = all(main, /\bhandle\(\s*'([^']+)'/g);
  const invoked = all(preload, /\binvoke\(\s*'([^']+)'/g);
  const listened = all(preload, /\blisten\(\s*'([^']+)'\)/g);
  const sent = [main, ...senders].flatMap((text) => [
    ...all(text, /\bsend\(\s*[\w.]+\s*,\s*'([a-z-]+:[a-z-]+)'/g), ...all(text, /\bbroadcast\(\s*'([a-z-]+:[a-z-]+)'/g),
  ]);
  const exposed = all(preload, /^ {2}([A-Za-z_$][\w$]*)\s*:/gm);
  for (const c of duplicates(handled)) errors.push(`main registers '${c}' more than once`);
  for (const c of duplicates(exposed)) errors.push(`preload exposes '${c}' more than once`);
  for (const c of missing(invoked, new Set(handled))) errors.push(`preload invokes '${c}' but main has no handler`);
  for (const c of missing(handled, new Set(invoked))) errors.push(`main handles '${c}' but preload never invokes it`);
  for (const c of missing(listened, new Set(sent))) errors.push(`preload listens for '${c}' but nothing sends it`);
  for (const c of missing(sent, new Set(listened))) errors.push(`'${c}' is sent but preload has no listener`);
  const api = new Set(exposed);
  for (const { file, text } of renderer) {
    for (const name of missing(all(text, /\borch\.([A-Za-z_$][\w$]*)\s*\(/g), api)) errors.push(`${file} calls orch.${name}() which preload does not expose`);
  }
  return { ok: !errors.length, handlers: handled.length, events: new Set(listened).size, exposed: exposed.length, errors };
}

function inspect(root) {
  const src = path.join(root, 'src');
  const read = (file) => fs.readFileSync(file, 'utf8');
  const scripts = (dir) => fs.readdirSync(dir, { withFileTypes: true }).filter((e) => e.isFile() && e.name.endsWith('.js')).map((e) => path.join(dir, e.name));
  return inspectSources({
    main: read(path.join(src, 'main.js')), preload: read(path.join(src, 'preload.js')),
    senders: scripts(src).filter((f) => !/[\\/](main|preload)\.js$/.test(f)).map(read),
    renderer: scripts(path.join(src, 'renderer')).map((f) => ({ file: path.relative(root, f).replaceAll(path.sep, '/'), text: read(f) })),
  });
}

module.exports = { inspect, inspectSources };
if (require.main === module) {
  const result = inspect(path.resolve(__dirname, '..'));
  console.log(JSON.stringify(result));
  process.exitCode = result.ok ? 0 : 1;
}
