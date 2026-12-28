(() => {
  'use strict';
  // The existing panels share one explicit observation-to-candidate handoff.
  window.createDevelopmentPanels = ({ root, api, ask, toast, close, readConfig, beforeStart, current, observationCurrent }) => {
    const selfDevPanel = window.createSelfDevelopmentPanel({ api, ask, toast, close, readConfig, beforeStart, current });
    const observationsPanel = window.createObservationsPanel({ root, api, toast, onDraft: value => selfDevPanel.attachObservation(value), current: observationCurrent });
    return { selfDevPanel, observationsPanel };
  };
})();
