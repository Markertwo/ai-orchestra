'use strict';
// Only public content reaches the archive. Authentication material is never a stored evidence body.
const SECRET_KEY = /^(?:api[_-]?key|access[_-]?token|refresh[_-]?token|id[_-]?token|password|passwd|client[_-]?secret|authorization|credentials?|secret|token)$/i;
const AUTH_PATH = /(?:\.codex[\\/](?:auth|credentials)\.json|\.claude[\\/]\.credentials\.json|\.aws[\\/]credentials|[\\/](?:id_rsa|id_ed25519)(?:[\s"']|$))/i;
const PREFIX = /\b(?:Bearer\s+|sk-(?=[A-Za-z0-9_-]{12})|eyJ(?=[A-Za-z0-9_-]{12})|(?:api[_-]?key|access[_-]?token|refresh[_-]?token|password|passwd|client[_-]?secret|authorization|secret)\b["']?\s*[:=]\s*["']?)/gi;
const ENV_PREFIX = /\b(?:[A-Z_]*TOKEN|[A-Z_]*SECRET|[A-Z_]*API_KEY)\b["']?\s*[:=]\s*["']?/g;
const QUERY_PREFIX = /[?&](?:api_key|access_token|token|key)=/gi;

class ContentRedactor {
  constructor() { this.pending = ''; this.skip = null; }
  write(text, final = false) {
    this.pending += String(text ?? '');
    let out = '';
    for (;;) {
      if (this.skip) {
        let end = -1;
        for (let i = 0; i < this.pending.length; i++) {
          const c = this.pending[i];
          if (this.skip.quote) {
            if (this.skip.escape) { this.skip.escape = false; continue; }
            if (c === '\\') { this.skip.escape = true; continue; }
            if (c === this.skip.quote || c === '\n' || c === '\r') { end = i; break; }
          } else if (/[\s"',;}&\]\)]/.test(c)) { end = i; break; }
        }
        if (end < 0) { this.pending = ''; break; }
        this.pending = this.pending.slice(end); this.skip = null;
      }
      PREFIX.lastIndex = 0;
      ENV_PREFIX.lastIndex = 0; QUERY_PREFIX.lastIndex = 0;
      const m = [PREFIX.exec(this.pending), ENV_PREFIX.exec(this.pending), QUERY_PREFIX.exec(this.pending)].filter(Boolean).sort((a, b) => a.index - b.index)[0];
      if (!m) {
        let cut = final ? this.pending.length : Math.max(0, this.pending.length - 160);
        if (cut && cut < this.pending.length && /[\uD800-\uDBFF]/.test(this.pending[cut - 1])) cut--;
        out += this.pending.slice(0, cut); this.pending = this.pending.slice(cut); break;
      }
      const prefix = m[0], keyToken = /^(?:sk-|eyJ)/i.test(prefix);
      out += this.pending.slice(0, m.index) + (keyToken ? '' : prefix) + '[REDACTED]';
      this.pending = this.pending.slice(m.index + prefix.length);
      const last = prefix.at(-1);
      this.skip = { quote: !keyToken && (last === '"' || last === "'") ? last : null, escape: false };
    }
    if (final) { out += this.pending; this.pending = ''; this.skip = null; }
    return out;
  }
  end() { return this.write('', true); }
}
function redactText(text) { const r = new ContentRedactor(); return r.write(text, true); }
function publicContent(value, key = '') {
  if (SECRET_KEY.test(key) && value !== null && typeof value !== 'number' && typeof value !== 'boolean') return '[REDACTED]';
  if (typeof value === 'string') return redactText(value);
  if (Array.isArray(value)) return value.map(v => publicContent(v));
  if (value && typeof value === 'object') return Object.fromEntries(Object.entries(value).map(([k, v]) => [k, publicContent(v, k)]));
  return value;
}
module.exports = { ContentRedactor, redactText, publicContent, AUTH_PATH };
