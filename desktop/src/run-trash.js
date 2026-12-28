'use strict';
// Deleting a conversation from the list moves its run folders into <runsDir>/.trash/ (the person can take them back by hand);
// nothing is erased. ".trash" is not a run id, so the history, the forensics and the lessons never read it.
const fs = require('node:fs');
const path = require('node:path');
const { ID_PATTERN } = require('./run-store');

const TRASH = '.trash';

function trashDir(runsDir) { return path.join(runsDir, TRASH); }

// Moves each run folder to .trash/<id> (".trash/<id>~2" when a folder of that name is already there). Returns
// { moved: [ids], failed: [{ id, error }] }; a run that cannot be moved (a file still open) stays where it is and is reported.
function trashRuns(runsDir, ids) {
  const moved = [], failed = [];
  const dir = trashDir(runsDir);
  for (const id of ids) {
    if (typeof id !== 'string' || !ID_PATTERN.test(id)) { failed.push({ id: String(id), error: 'invalid run id' }); continue; }
    const from = path.join(runsDir, id);
    if (!fs.existsSync(from)) continue;
    try {
      fs.mkdirSync(dir, { recursive: true });
      let to = path.join(dir, id);
      for (let n = 2; fs.existsSync(to); n++) to = path.join(dir, `${id}~${n}`);
      fs.renameSync(from, to);
      moved.push(id);
    } catch (e) { failed.push({ id, error: e.code || e.message }); }
  }
  return { moved, failed };
}

module.exports = { trashRuns, trashDir, TRASH };
