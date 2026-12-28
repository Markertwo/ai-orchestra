'use strict';
// The page's files share one object, O (window.OrchApp): a file registers what others use from it (Object.assign(O, { … }) or
// O.name = …) and uses what others registered as O.name. A use with no registration anywhere is undefined only when that code
// runs; this finds it at check time instead (see docs/ENGINEERING.md, the page row of the module table).
const fs = require('node:fs');
const path = require('node:path');

const NAME = /[A-Za-z_$][\w$]*/;
// sources: [{ file, text }]
function inspectSources(sources) {
  const defined = new Set(), used = new Map();
  for (const { file, text } of sources) {
    if (!/\bwindow\.OrchApp\b/.test(text)) continue;
    for (const m of text.matchAll(/Object\.assign\(\s*O\s*,\s*\{([^}]*)\}\s*\)/g)) for (const n of m[1].split(',')) { const k = n.trim().split(':')[0].trim(); if (NAME.test(k)) defined.add(k); }
    for (const m of text.matchAll(/\bO\.([A-Za-z_$][\w$]*)\s*(?:=(?!=)|\+\+|--|[-+*/%|&]=)/g)) defined.add(m[1]);
    for (const m of text.matchAll(/\(\{([^()]*)\}\s*=[^=>]/g)) for (const p of m[1].split(',')) { const t = /:\s*O\.([A-Za-z_$][\w$]*)\s*$/.exec(p.trim()); if (t) defined.add(t[1]); }
    for (const m of text.matchAll(/\bO\.([A-Za-z_$][\w$]*)/g)) { if (!used.has(m[1])) used.set(m[1], new Set()); used.get(m[1]).add(file); }
  }
  const errors = [];
  for (const [name, files] of [...used].sort()) if (!defined.has(name)) errors.push(`O.${name} is used in ${[...files].join(', ')} but no page file sets it`);
  return { ok: !errors.length, defined: defined.size, used: used.size, errors };
}

function inspect(root) {
  const dir = path.join(root, 'src', 'renderer');
  return inspectSources(fs.readdirSync(dir).filter((f) => f.endsWith('.js')).map((f) => ({ file: f, text: fs.readFileSync(path.join(dir, f), 'utf8') })));
}

module.exports = { inspect, inspectSources };
if (require.main === module) {
  const result = inspect(path.resolve(__dirname, '..'));
  console.log(JSON.stringify(result));
  process.exitCode = result.ok ? 0 : 1;
}
