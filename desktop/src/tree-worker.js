'use strict';
// The whole-tree work of multi-Worker lanes (listing and hashing every file for a manifest, copying a tree for an analysis copy or a
// candidate) is synchronous file I/O. Run in the Electron main process it held up terminal output, the Stop button and every window
// message for as long as a large project took. It runs in a background thread instead, one per run (conversations run side by
// side in one window, and one's stop must not cancel another's work); the caller awaits the same result. The run's stop rejects
// what it waits for at once and ends its thread; a thread idle for IDLE_MS ends by itself. When no thread can be started (a
// packaged App that cannot load this file), the work runs in the calling thread as before. The run-admission listing of a
// workspace (looking for aliases into the App) runs here too, in a thread shared by all such checks.
const { Worker, isMainThread, parentPort } = require('node:worker_threads');
const IDLE_MS = 30 * 1000;
// 'folder': a plain folder's snapshot operations (gitops' file API: the status, a commit, the first baseline). Each one lists and
// hashes every file; on a 5,283-file folder one listing took 1.7 s and a run's start about 7 s, during which node-pty's 5 s
// connect timer for the terminals just opened ran out (2026-11-06, run 20261106-194732-396000: the Lead "exited" before it started).
const work = (op, args) => op === 'manifest' ? require('./analysis-lanes').manifest(...args)
  : op === 'folder' ? require('./gitops').folderOperation(args[0], args.slice(1))
  : op === 'baseline' ? require('./workspace-baseline').folderBaseline(...args)
  : op === 'admission' ? require('./run-admission').assertOrdinaryWorkspace(...args) : require('./analysis-lanes').createAnalysisCopy(...args);

if (!isMainThread && parentPort) {
  parentPort.on('message', ({ id, op, args }) => {
    try {
      const value = work(op, args);
      parentPort.postMessage({ id, value });
    } catch (error) { parentPort.postMessage({ id, error: { message: error.message, code: error.code } }); }
  });
} else {
  const threads = new Map();           // owner (a Conductor) -> { worker, waiting, idle }
  let broken = false, next = 0;
  const stopped = () => Object.assign(new Error('stopped'), { cancelled: true });
  const end = (owner, error) => {
    const entry = threads.get(owner); if (!entry) return;
    threads.delete(owner); clearTimeout(entry.idle);
    entry.worker.terminate().catch(() => {});
    for (const call of entry.waiting.values()) call.reject(error);
    entry.waiting.clear();
  };
  const open = owner => {
    if (threads.has(owner)) return threads.get(owner);
    if (broken) return null;
    let worker; try { worker = new Worker(__filename); } catch { broken = true; return null; }
    const entry = { worker, waiting: new Map(), idle: null, answered: false };
    worker.unref();                     // an idle thread never keeps the App (or a test) running
    worker.on('message', ({ id, value, error }) => {
      entry.answered = true;
      const call = entry.waiting.get(id); if (!call) return; entry.waiting.delete(id);
      if (!entry.waiting.size) { worker.unref(); entry.idle = setTimeout(() => end(owner, stopped()), IDLE_MS); entry.idle.unref?.(); }
      if (error) call.reject(Object.assign(new Error(error.message), error.code ? { code: error.code } : {})); else call.resolve(value);
    });
    worker.on('error', error => {
      if (threads.get(owner) !== entry) return;
      // a thread that never answered could not load: from now on the work runs in place, starting with what waits
      if (!entry.answered) { broken = true; const calls = [...entry.waiting.values()]; entry.waiting.clear(); end(owner, error); for (const call of calls) inline(call.op, call.args).then(call.resolve, call.reject); return; }
      end(owner, error);
    });
    worker.on('exit', () => { if (threads.get(owner) === entry) end(owner, new Error('the tree thread ended')); });
    threads.set(owner, entry);
    return entry;
  };
  const inline = (op, args) => Promise.resolve().then(() => work(op, args));
  const run = (c, op, args) => {
    const signal = c?.ac?.signal, owner = c || run;
    if (signal?.aborted) return Promise.reject(stopped());
    const entry = open(owner);
    if (!entry) return inline(op, args);
    return new Promise((resolve, reject) => {
      const id = ++next, stop = () => end(owner, stopped());
      const done = fn => value => { signal?.removeEventListener('abort', stop); fn(value); };
      entry.waiting.set(id, { op, args, resolve: done(resolve), reject: done(reject) });
      signal?.addEventListener('abort', stop, { once: true });
      clearTimeout(entry.idle); entry.worker.ref(); entry.worker.postMessage({ id, op, args });
    });
  };
  module.exports = {
    // c: the run the work is for (its stop signal ends the work); the arguments are those of analysis-lanes.js
    manifest: (c, workspace, artifactPaths = []) => run(c, 'manifest', [workspace, artifactPaths]),
    createAnalysisCopy: (c, workspace, destination, baseline) => run(c, 'copy', [workspace, destination, baseline]),
    // not tied to a run (a snapshot half written is never cut off by a stop): gitops' file API function `name` on `ws`
    folder: (name, ws, args = []) => run(null, 'folder', [name, ws, ...args]),
    // a plain folder's original baseline (workspace-baseline.folderBaseline), not tied to a run either
    baseline: (workspace) => run(null, 'baseline', [workspace]),
    // not tied to a run: the arguments are those of run-admission.assertOrdinaryWorkspace
    admission: (workspace, appRoots, options) => run(null, 'admission', [workspace, appRoots, options]),
    IDLE_MS,
  };
}
