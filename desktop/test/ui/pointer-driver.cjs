'use strict';
const assert = require('node:assert/strict');

// Electron requires a focused BrowserWindow for sendInputEvent. A renderer can also
// retain its old CSS viewport briefly after a native resize or zoom change.
// Wait for those input prerequisites, then send exactly one native gesture.
async function pointerClick(win, selector, { sleep = ms => new Promise(resolve => setTimeout(resolve, ms)) } = {}) {
  if (!win.isVisible()) win.show();
  win.focus(); win.webContents.focus();
  let previous = '', last;
  for (let attempt = 0; attempt < 125; attempt++) {
    const bounds = win.getContentBounds(), zoom = win.webContents.getZoomFactor();
    const point = await win.webContents.executeJavaScript(`(() => {
      const b = document.querySelector(${JSON.stringify(selector)}), r = b?.getBoundingClientRect();
      const x = r ? Math.floor(r.left + r.width / 2) : -1, y = r ? Math.floor(r.top + r.height / 2) : -1;
      return { x, y, viewportWidth: innerWidth, viewportHeight: innerHeight, documentFocused: document.hasFocus(),
        hit: !!r && r.width > 0 && r.height > 0 && x >= 0 && x < innerWidth && y >= 0 && y < innerHeight && b.contains(document.elementFromPoint(x, y)) };
    })()`);
    const afterBounds = win.getContentBounds();
    last = { before: point, zoom, nativeBounds: afterBounds, visible: win.isVisible(), focused: win.isFocused() };
    // On the unattended Windows desktop isVisible() can remain false even after
    // show() gives the native window and document focus. Focus is the Electron
    // input contract; DOM hit testing independently proves target visibility.
    const ready = last.focused && point.documentFocused &&
      zoom === win.webContents.getZoomFactor() && bounds.width === afterBounds.width && bounds.height === afterBounds.height &&
      Math.abs(point.viewportWidth * zoom - bounds.width) <= zoom && Math.abs(point.viewportHeight * zoom - bounds.height) <= zoom;
    const signature = JSON.stringify([point, zoom, bounds.width, bounds.height]);
    if (ready && signature === previous) {
      assert.ok(point.hit, `${selector} is visible and clickable at (${point.x}, ${point.y})`);
      const x = Math.round(point.x * zoom), y = Math.round(point.y * zoom);
      assert.ok(x >= 0 && x < bounds.width && y >= 0 && y < bounds.height, `${selector} native pointer coordinates are in the viewport`);
      win.webContents.sendInputEvent({ type: 'mouseMove', x, y });
      win.webContents.sendInputEvent({ type: 'mouseDown', button: 'left', clickCount: 1, x, y });
      win.webContents.sendInputEvent({ type: 'mouseUp', button: 'left', clickCount: 1, x, y });
      await sleep(100);
      return last;
    }
    previous = ready ? signature : '';
    if (!last.focused) { win.focus(); win.webContents.focus(); }
    await sleep(20);
  }
  throw new Error(`${selector} native pointer not ready: focus/viewport ${JSON.stringify(last)}`);
}

module.exports = { pointerClick };
