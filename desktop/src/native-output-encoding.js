'use strict';
// Native Unicode loss cannot be recovered by guessing an encoding after U+FFFD.
function encodingObservation(event, { role, sourceId, publicEventId }) {
  if (event.kind !== 'output_delta' || !String(event.text || '').includes('\uFFFD')) return null;
  return { level: 'warn', code: 'native_output_encoding_loss', role, sourceId, publicEventId,
    message: `Native tool text already contains U+FFFD before App archival (sourceId ${sourceId}, event ${publicEventId}). The original string is retained; lost bytes cannot be reconstructed. A Windows PowerShell cp936/native tool-host mismatch is a known limitation; do not treat garbled output as proof of different source bytes.`,
    reproduction: 'Capture raw stderr bytes from Windows PowerShell Get-Content plus a failing .NET file read; compare cp936 and UTF-8 decoding, native-owned tool output, and the App evidence source. Direct command/exec may use a different, correct decoding path.',
    boundary: 'replacement present in native public event before App archive' };
}
module.exports = { encodingObservation };
