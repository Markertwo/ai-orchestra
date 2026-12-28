(() => {
  'use strict';
  // One owner for terminal widgets, redraw suppression and Worker tab wiring.
  window.createTerminalController = ({ termState, sendTerminalInput }) => {
  const terms = {};
  // While a terminal is redrawn from its saved output (after a reload), the widget would answer the terminal queries in it once more
  // (ESC[c, ESC[6n ...), and those answers would reach the agent as if typed into its input box. They are dropped.
  const redrawing = { lead: false, worker: false };
  const personKey = {};
  function markPersonKey(role) {
    const token = {}; personKey[role] = token;
    queueMicrotask(() => { if (personKey[role] === token) delete personKey[role]; });
  }

  function redraw(role, data) {
    if (!data) return;
    redrawing[role] = true;
    terms[role].term.write(data, () => { redrawing[role] = false; });
  }

  const terminalViews = window.createTerminalViews({
    terms, state: termState, redrawing, personKey, markKey: markPersonKey, send: sendTerminalInput,
  });
  const makeTerm = terminalViews.make;
  const fitAll = terminalViews.fitAll;

  function termText(role) {
    const b = terms[role].term.buffer.active;
    const lines = [];
    for (let i = 0; i < b.length; i++) { const l = b.getLine(i); if (l) lines.push(l.translateToString(true)); }
    return lines.join('\n');
  }

    function createWorkerTabs(options) { return window.createWorkerTabs(options); }
    function bindWorkers(tabs, { mine, onTermState }) {
  window.orch.onWorkerSlots?.(p => { if (mine(p)) tabs.registry(p.workers, { live: true }); });
  window.orch.onTermData(p => {
    if (!mine(p)) return;
    if (p.role !== 'lead') tabs.output(p.role);
    if (terms[p.role]) terms[p.role].term.write(p.data);
  });
  window.orch.onTermState((s) => { if (mine(s)) onTermState(s); });
    }
    return { terms, redrawing, personKey, markPersonKey, redraw, terminalViews, makeTerm, fitAll, termText, createWorkerTabs, bindWorkers };
  };
})();
