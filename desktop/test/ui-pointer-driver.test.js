'use strict';
const test = require('node:test'), assert = require('node:assert/strict');
const fs = require('node:fs'), path = require('node:path'), vm = require('node:vm');
const harness = path.join(__dirname, 'ui/harness.cjs');

function driver(options = {}) {
  const source = fs.readFileSync(harness, 'utf8');
  const body = source.slice(source.indexOf('async function pointerClick(selector)'), source.indexOf('const called = '));
  const events = [], accepted = [];
  let visible = false, focused = false, ticks = 0, measurements = 0;
  const bounds = { x: 100, y: 50, width: 986, height: 675 }, zoom = 1.5;
  const measure = () => {
    measurements++;
    const stale = options.stale && (options.neverReady || ticks < 2);
    return { x: stale ? 1396 : 627, y: 23, viewportWidth: stale ? 1426 : 657,
      viewportHeight: stale ? 835 : 450, documentFocused: focused, hit: !options.occluded };
  };
  const win = {
    isDestroyed: () => false, isVisible: () => visible, show: () => { visible = true; },
    isFocused: () => focused, focus: () => { if (!options.refuseFocus) focused = true; },
    getContentBounds: () => ({ ...bounds }),
    webContents: {
      focus() {}, getZoomFactor: () => zoom, executeJavaScript: async () => measure(),
      sendInputEvent(event) {
        events.push({ ...event, focused, visible });
        if (focused && visible && event.x >= 0 && event.x < bounds.width && event.y >= 0 && event.y < bounds.height) accepted.push(event);
      },
    },
  };
  const helper = path.join(__dirname, 'ui/pointer-driver.cjs');
  const nativePointerClick = fs.existsSync(helper) ? require(helper).pointerClick : undefined;
  const pointer = vm.runInNewContext(body + '\npointerClick;', {
    win, js: async () => measure(), assert, process: { env: {} },
    sleep: async () => { ticks++; }, nativePointerClick,
  }, { filename: harness });
  return { events, accepted, run: () => pointer('#progress-close'), measurements: () => measurements };
}

test('L2-F08 native pointer input satisfies the documented visible, focused window precondition', async () => {
  const d = driver(); await d.run();
  assert.equal(d.accepted.filter(e => e.type === 'mouseUp').length, 1, 'exactly one real gesture must reach the focused window');
  assert.ok(d.events.every(e => e.focused && e.visible));
  assert.equal(d.events.length, 3, 'no click retries');
});

test('L2-F08 resize/zoom must agree with the native viewport before a single pointer gesture', async () => {
  const d = driver({ stale: true }); await d.run();
  assert.equal(d.accepted.filter(e => e.type === 'mouseUp').length, 1);
  assert.ok(d.measurements() >= 3, 'the initial stale viewport cannot authorize native input');
  assert.equal(d.events.length, 3);
  assert.ok(d.events.every(e => e.x === 941 && e.y === 35));
});

test('L2-F08 permanently inconsistent native coordinates fail without dispatching any pointer input', async () => {
  const d = driver({ stale: true, neverReady: true });
  await assert.rejects(d.run(), /pointer.*ready|viewport|coordinates/i);
  assert.equal(d.events.length, 0);
});

test('L2-F08 an unfocusable window fails without dispatching any pointer input', async () => {
  const d = driver({ refuseFocus: true });
  await assert.rejects(d.run(), /pointer.*ready|focus/i);
  assert.equal(d.events.length, 0);
});

test('L2-F08 an occluded target still fails rather than substituting a DOM click', async () => {
  const d = driver({ occluded: true });
  await assert.rejects(d.run(), /clickable|pointer.*ready/i);
  assert.equal(d.events.length, 0);
});
