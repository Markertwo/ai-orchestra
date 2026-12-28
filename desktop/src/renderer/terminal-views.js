(() => {
  'use strict';
  const theme = {
    background: '#0e1116', foreground: '#e6e9ee', cursor: '#e6e9ee', selectionBackground: '#33466b',
    black: '#1c2128', red: '#ff7b86', green: '#4cc9a0', yellow: '#f0b24a', blue: '#78a9e8',
    magenta: '#c4a1f0', cyan: '#6fd3e0', white: '#d8dde5', brightBlack: '#5d6673', brightRed: '#ff9aa3',
    brightGreen: '#7be0bd', brightYellow: '#f6c777', brightBlue: '#9bc0f0', brightMagenta: '#d5bbf5',
    brightCyan: '#92e0ea', brightWhite: '#ffffff',
  };
  const MIN_ROWS = 16;                 // see fitAll
  const pasteKeys = text => String(text).replace(/\r\n?/g, '\n').replace(/\t/g, '    ')
    .replace(/[\x00-\x08\x0b\x0c\x0e-\x1f\x7f]/g, '').replace(/\n/g, '\x1b\r');

  function wireKeys(term, role, options) {
    const { send, state, markKey } = options;
    const copy = () => {
      navigator.clipboard.writeText(term.getSelection()).catch(() => {});
      term.clearSelection();
    };
    const paste = text => { if (text) send(role, pasteKeys(text)); };
    const clipboard = () => navigator.clipboard.readText().then(paste).catch(() => {});
    term.attachCustomKeyEventHandler(e => {
      markKey(role);
      if (e.type !== 'keydown') return true;
      const key = e.key.toLowerCase();
      if (e.ctrlKey && !e.altKey && !e.shiftKey && ['1', '2', 'k'].includes(key)) return false;
      if (e.ctrlKey && e.shiftKey && !e.altKey && key === 'n') return false;
      if (e.ctrlKey && key === 'c' && (e.shiftKey || term.hasSelection())) {
        if (term.hasSelection()) copy();
        return false;
      }
      if ((e.ctrlKey && key === 'v') || (e.shiftKey && e.key === 'Insert')) {
        clipboard();
        return false;
      }
      if (e.key === 'Enter' && e.shiftKey && !e.ctrlKey && !e.altKey) {
        if (state[role]?.state !== 'closed') send(role, '\x1b\r');
        return false;
      }
      return true;
    });
    const host = document.getElementById('term-' + role);
    host.addEventListener('paste', e => {
      e.preventDefault();
      e.stopPropagation();
      paste(e.clipboardData.getData('text'));
    }, true);
    host.addEventListener('contextmenu', e => {
      e.preventDefault();
      if (term.hasSelection()) copy();
      else clipboard();
      term.focus();
    });
  }

  window.createTerminalViews = options => {
    const { terms, state, redrawing, personKey, send } = options;
    let timer;
    function make(role) {
      if (terms[role]) return terms[role];
      const term = new window.Terminal({
        fontFamily: '"Cascadia Mono", Consolas, "Courier New", monospace', fontSize: 13,
        cursorBlink: true, scrollback: 5000, theme, allowProposedApi: true, macOptionIsMeta: true,
      });
      const fit = new window.FitAddon.FitAddon();
      term.loadAddon(fit);
      term.open(document.getElementById('term-' + role));
      term.onData(data => {
        if (state[role]?.state !== 'closed' && !redrawing[role]) {
          send(role, data, personKey[role] ? 'person' : 'terminal');
        }
      });
      wireKeys(term, role, options);
      terms[role] = { term, fit };
      return terms[role];
    }
    function fitAll() {
      clearTimeout(timer);
      timer = setTimeout(() => {
        for (const [role, view] of Object.entries(terms)) {
          if (!document.getElementById('term-' + role)?.offsetWidth) continue;
          try {
            const buffer = view.term.buffer.active;
            const scroll = buffer.viewportY < buffer.baseY ? buffer.viewportY : null;
            view.fit.fit();
            // A pane squeezed by panels below it must not shrink the terminal itself: a CLI question drawn into a few rows is cut
            // off and cannot be recognised (measured: Claude's folder-trust question at 6 rows or fewer), so the run timed out
            // instead of waiting for the person. The terminal keeps MIN_ROWS and its pane scrolls.
            if (view.term.rows < MIN_ROWS) view.term.resize(view.term.cols, MIN_ROWS);
            if (scroll !== null) view.term.scrollToLine(scroll);
            window.orch.termResize(role, view.term.cols, view.term.rows);
          } catch { /* hidden or not laid out yet */ }
        }
      }, 80);
    }
    function dispose(role) {
      terms[role]?.term.dispose();
      delete terms[role];
      delete state[role];
      delete redrawing[role];
      delete personKey[role];
    }
    return { make, fitAll, dispose };
  };

  window.terminalViewInfo = view => {
    if (!view) return null;
    const b = view.term.buffer.active;
    return { cursorX: b.cursorX, cursorY: b.cursorY, viewportY: b.viewportY, baseY: b.baseY, length: b.length };
  };
})();
