'use strict';
// Read-only CLI wrapper around the same deterministic analysis used by the
// registered in-app orchestra.run-analysis capability.
const path = require('node:path');
const { analyse, report, summary, listRuns } = require('../src/run-forensics');
const args = process.argv.slice(2);
const opt = (name) => { const i = args.indexOf(name); return i >= 0 ? args.splice(i, 2)[1] : undefined; };
const runsDir = path.resolve(opt('--runs') || path.join(__dirname, '..', '..', 'runs'));
const recent = Number(opt('--recent')) || 0;
function main() {
  const ids = listRuns(runsDir);
  if (!ids.length) { console.error(`no runs with a log in ${runsDir}`); process.exitCode = 1; return; }
  if (recent) { console.log(summary(runsDir, ids.slice(-recent))); return; }
  const id = args[0] && args[0] !== 'latest' ? args[0] : ids[ids.length - 1];
  if (!ids.includes(id)) { console.error(`no run ${id} in ${runsDir}`); process.exitCode = 1; return; }
  console.log(report(analyse(runsDir, id)));
}
if (require.main === module) main();
module.exports = { analyse: (id, runs = runsDir) => analyse(runs, id), report, summary: (ids, runs = runsDir) => summary(runs, ids), listRuns: (runs = runsDir) => listRuns(runs) };
