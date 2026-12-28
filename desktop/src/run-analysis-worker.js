'use strict';
// Fixed handler entry for orchestra.run-analysis. The broker supplies the exact
// bounded bytes whose digest is in the receipt; this worker never reopens a Run.
const { parentPort, workerData } = require('node:worker_threads');
const { analyseSnapshot, report } = require('./run-forensics');
try { const analysis = analyseSnapshot(Buffer.from(workerData.snapshot), workerData.runId); parentPort.postMessage({ ok: true, value: { analysis, report: report(analysis) } }); }
catch (error) { parentPort.postMessage({ ok: false, error: String(error.message || error) }); }
