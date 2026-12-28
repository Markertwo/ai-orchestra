'use strict';
// Inspect runtime tool failures, never an agent's prose or a file it read. Keep diagnostics bounded.
function sandboxFailure(output) {
  const parts = typeof output === 'string' ? [output] : Array.isArray(output) ? output.filter((p) => p && typeof p.text === 'string').map((p) => p.text) : [];
  if (parts.some((text) => /^Script completed\b/.test(text.trim()))) return null;
  for (const text of parts) {
    const s = text.trim();
    if (!/^(?:Script error:|exec_command failed:|CreateProcess\s*\{|windows sandbox failed:|Error:.*sandbox)/i.test(s)) continue;
    if (/windows unelevated restricted-token sandbox cannot enforce split writable root sets directly/i.test(s)) {
      return { error: 'windows_sandbox', message: s.slice(0, 2000), kind: 'split_writable_roots' };
    }
  }
  return null;
}
module.exports = { sandboxFailure };
