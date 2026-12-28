'use strict';
const cancelled = () => Object.assign(new Error('the run was stopped'), { cancelled: true });
function waitForControl(c, key) {
  return new Promise((resolve, reject) => {
    c[key] ||= new Set();
    const done = () => {
      c[key].delete(done);
      c.ac.signal.removeEventListener('abort', abort);
      resolve();
    };
    const abort = () => {
      c[key].delete(done);
      reject(cancelled());
    };
    c[key].add(done);
    c.ac.signal.addEventListener('abort', abort, { once: true });
    if (c.ac.signal.aborted) abort();
  });
}
module.exports = { waitForControl, cancelled };
