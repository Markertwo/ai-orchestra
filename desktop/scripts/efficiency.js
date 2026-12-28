'use strict';
// node scripts/efficiency.js [--runs <dir>] [--recent N] [--json]
// Per-mode cost / time / outcome over recorded runs, and the waste signals (see src/efficiency.js). Spends nothing.
const path = require('node:path');
const { listRuns, summarise } = require('../src/efficiency');

const args = process.argv.slice(2);
const opt = (name, dflt) => { const i = args.indexOf(name); return i >= 0 ? args[i + 1] : dflt; };
const runsDir = path.resolve(opt('--runs', path.join(__dirname, '..', '..', 'runs')));
const s = summarise(listRuns(runsDir, { recent: Number(opt('--recent', 0)) }));
if (args.includes('--json')) { console.log(JSON.stringify(s, null, 2)); process.exit(0); }
const MODE = { fast: '快速', quick: '日常', standard: '标准', explore: '探索' };
const money = (x) => (x == null ? '—' : `$${x.toFixed(2)}`);
console.log(`# 运行效率（${s.runs} 次运行，数据来自 ${runsDir}）\n`);
console.log('| 模式 | 次数 | 完成 | 启动失败 | 中位用时 | 中位花费 | 完成的中位花费 | 领导占比 | 领导比执行贵 | 快速未生效 |');
console.log('|---|---:|---:|---:|---:|---:|---:|---:|---:|---:|');
for (const [m, v] of Object.entries(s.byMode)) {
  console.log(`| ${MODE[m] || m} | ${v.runs} | ${v.done} | ${v.startupFailures} | ${v.medianWallMin == null ? '—' : v.medianWallMin + ' 分'} | ${money(v.medianCostUsd)} | ${money(v.medianCostDoneUsd)} | ${v.leadShare == null ? '—' : Math.round(v.leadShare * 100) + '%'} | ${v.leadCostlierThanWork} | ${v.fastUnavailable} |`);
}
if (s.findings.length) { console.log('\n## 值得处理的'); for (const f of s.findings) console.log(`- ${f.say}`); }
