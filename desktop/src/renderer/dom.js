(() => {
  'use strict';
  // Everything the agents write is untrusted text: it is only ever set via textContent (or drawn by the terminal widget).
  const $ = (id) => document.getElementById(id);
  const el = (tag, cls, text, ...kids) => {
    const n = document.createElement(tag);
    if (cls) n.className = cls;
    if (text !== undefined && text !== null && text !== '') n.textContent = text;
    for (const k of kids) if (k) n.append(k);
    return n;
  };
  window.OrchDom = { $, el };
})();
