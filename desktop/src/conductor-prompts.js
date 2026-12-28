'use strict';
// Extracted Conductor prompts responsibilities. Method bodies are
// byte-identical to the frozen pre-refactor class; the coordinator supplies its
// existing lexical dependencies after preserving their original import order.
module.exports = ({ MODES, ledgerText }) => ({

  // whether the worker may use the network in this run (null: not known, e.g. a role set up without the setting)
  workerNetwork() { const w = this.roles && this.roles.worker; return w && w.network !== undefined ? Boolean(w.network) : null; },


  shownVerify() { return this.hideVerify && this.verify ? '(hidden acceptance suite; you only see its output)' : this.verify || '(none)'; },


  // What the lead is told about the mode and the worker's time (see protocol.modeRules / workerLimits).
  leadContext() {
    const idleMin = Math.max(1, Math.round(this.workerTimeoutMs / 60000));
    return {
      multiWorkerEnabled: this.gateway.phase === 'M2',
      mode: this.mode, modeOptions: { questions: this.questionLimit(), stagnation: this.maxStagnation || 3 },
      limits: { idleMin, hardMin: idleMin * 4 },
      scope: this.scope,
      environment: this.environment,
      // Codex and agy run the lead's shell commands in Windows PowerShell (agy's run_command, measured: Get-ChildItem ...)
      leadShell: process.platform === 'win32' && ['codex', 'agy'].includes(this.roles?.lead?.engine) ? 'windows-powershell' : null,
      checks: this.st.offeredChecks.length ? { offered: this.st.offeredChecks, adopted: this.st.chosenChecks } : null,
    };
  },


  // How many of the lead's questions may reach the person in this run (Infinity: no limit beyond the push-back).
  questionLimit() { return MODES[this.mode].questions; },


  ledgerShown() { return this.mode === 'explore' && (this.st.ledger.length || this.st.charter) ? ledgerText(this.st.charter, this.st.ledger) : ''; },
});
