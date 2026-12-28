'use strict';
// Official CLIs use their own login stores. Parent-process credentials are not capabilities granted to a Worker.
function inheritedEnvironment(source) {
  const result = {};
  for (const [name, value] of Object.entries(source)) {
    if (/(?:TOKEN|SECRET|API_?KEY|PASSWORD|PASSWD|CREDENTIAL|COOKIE|AUTHORIZATION|PRIVATE_KEY|SSH_AUTH)/i.test(name)) continue;
    if (typeof value === 'string' && /^[a-z][a-z0-9+.-]*:\/\//i.test(value)) {
      try { const url = new URL(value); if (url.username || url.password) continue; } catch { /* not a URL */ }
    }
    result[name] = value;
  }
  return result;
}
module.exports = { inheritedEnvironment };
