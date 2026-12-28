'use strict';
// Where run records live. A pure decision so the packaged case is testable without packaging.
const path = require('node:path');

function runsLocation({ env = {}, packaged = false, repoRoot, userData }) {
  const chosen = env.ORCH_SMOKE_RUNS || env.ORCH_RUNS_DIR;   // test hook first, then the person's explicit folder
  if (chosen) return chosen;
  // From source the records stay beside the code, where the analysis scripts and the headless orchestrator look by default.
  // A packaged app's "repository root" is its own resources folder: never write there.
  return packaged ? path.join(userData, 'runs') : path.join(repoRoot, 'runs');
}

module.exports = { runsLocation };
