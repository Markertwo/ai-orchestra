'use strict';
// Claude Code hook (SessionStart / UserPromptSubmit / Stop). Appends the hook's JSON input, plus the receive time,
// as one line to the events file given as argv[2]. The app tails that file: this is how it learns "the terminal is
// ready", "my message arrived" and "the turn is over, and this was the last reply", without reading the screen.
const fs = require('node:fs');

let input = '';
let oversized = false;
process.stdin.setEncoding('utf8');
process.stdin.on('data', (c) => { if (input.length + c.length > 8 * 1024 * 1024) oversized = true; if (!oversized) input += c; });
process.stdin.on('end', () => {
  try {
    if (oversized) return;
    const payload = JSON.parse(input || '{}');
    // PostToolUse contains the whole tool result. Lifecycle monitoring only needs its name, not another copy of
    // megabytes of test output. Keep the prompt / final reply and documented lifecycle fields verbatim.
    const fields = ['session_id', 'transcript_path', 'cwd', 'hook_event_name', 'source', 'trigger', 'turn_id', 'parent_turn_id', 'agent_id', 'prompt', 'last_assistant_message', 'permission_mode', 'effort', 'model', 'notification_type', 'message', 'tool_name', 'error', 'error_type', 'error_details', 'error_message', 'matcher', 'stop_hook_active'];
    const record = { at: Date.now() };
    for (const key of fields) if (payload[key] !== undefined) record[key] = payload[key];
    fs.appendFileSync(process.argv[2], JSON.stringify(record) + '\n');
  } catch { /* a logging problem must never disturb the agent */ }
  process.exit(0);
});
