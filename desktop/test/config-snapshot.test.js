'use strict';
require('../scripts/test-sandbox').root();
const test = require('node:test');
const assert = require('node:assert/strict');
const { scopeOfText } = require('../scripts/config-snapshot');
const fs = require('node:fs'), path = require('node:path'), { spawnSync } = require('node:child_process');

test('T31: non-ASCII trust keys round-trip exactly and remain distinct under a GBK parent environment', () => {
  const paths = ['C:\\项目甲\\研究', 'C:\\项目乙\\研究', 'C:\\café\\Δοκιμή'];
  const text = paths.map(p => '[projects.' + JSON.stringify(p) + ']\ntrust_level="trusted"\n').join('');
  const saved = { utf8: process.env.PYTHONUTF8, io: process.env.PYTHONIOENCODING };
  process.env.PYTHONUTF8 = '0'; process.env.PYTHONIOENCODING = 'gbk';
  try {
    const scope = scopeOfText(text), keys = Object.keys(scope).map(k => JSON.parse(k)[0][1]);
    assert.deepEqual(new Set(keys), new Set(paths)); assert.equal(keys.length, 3);
    assert.doesNotMatch(JSON.stringify(scope), /\uFFFD/);
    assert.equal(process.env.PYTHONIOENCODING, 'gbk'); assert.equal(process.env.PYTHONUTF8, '0');
    const home = fs.mkdtempSync(path.join(require('../scripts/test-sandbox').root(), 'unicode-config-'));
    fs.mkdirSync(path.join(home, '.codex')); fs.writeFileSync(path.join(home, '.codex/config.toml'), text);
    const r = spawnSync(process.execPath, ['-e', "const os=require('os');os.homedir=()=>process.argv[1];console.log(JSON.stringify(require('./scripts/config-snapshot').scopedConfigHashes()))", home], { cwd: path.resolve(__dirname, '..'), encoding: 'utf8', env: process.env, windowsHide: true });
    assert.equal(r.status, 0, r.stderr); const measured = Object.values(JSON.parse(r.stdout)).find(v => v && typeof v === 'object');
    assert.deepEqual(measured, scope); assert.doesNotMatch(r.stdout, /\uFFFD/);
  } finally {
    if (saved.utf8 === undefined) delete process.env.PYTHONUTF8; else process.env.PYTHONUTF8 = saved.utf8;
    if (saved.io === undefined) delete process.env.PYTHONIOENCODING; else process.env.PYTHONIOENCODING = saved.io;
  }
});

test('AT09 ignores desktop and plugin tables while measuring parsed model and project trust keys', () => {
  const original = 'model = "model-a"\n[projects."C:\\\\fixture"]\ntrust_level="trusted"\n';
  const unrelated = original + '[desktop]\ncolor="dark"\n[plugins.test]\nenabled=true\n[tui]\nversion=2\n';
  assert.deepEqual(scopeOfText(unrelated), scopeOfText(original));
  assert.notDeepEqual(scopeOfText(original.replace('model-a', 'model-b')), scopeOfText(original));
  assert.notDeepEqual(scopeOfText(original.replace('trusted', 'untrusted')), scopeOfText(original));
});

test('AT09 compares TOML values independently of formatting and key order', () => {
  assert.deepEqual(scopeOfText('model="x"\napproval_policy="never"\n'),
    scopeOfText('approval_policy = "never"\nmodel = "x" # comment\n'));
});

test('AT09 measures profile and sandbox policy changes without recording their values', () => {
  const original = '[profiles.work]\nmodel="model-secret"\n[sandbox_workspace_write]\nnetwork_access=false\n';
  const scope = scopeOfText(original);
  assert.doesNotMatch(JSON.stringify(scope), /model-secret|false/);
  assert.notDeepEqual(scopeOfText(original.replace('model-secret', 'other-model')), scope);
  assert.notDeepEqual(scopeOfText(original.replace('false', 'true')), scope);
});

test('AT09 includes delegation switches and native MCP approval policy set by engines.js', () => {
  const original = [
    '[agents]', 'enabled=false', '[features]', 'multi_agent_v2=false',
    '[mcp_servers.native]', 'default_tools_approval_mode="writes"',
  ].join('\n');
  const scope = scopeOfText(original);
  assert.notDeepEqual(scopeOfText(original.replace('enabled=false', 'enabled=true')), scope);
  assert.notDeepEqual(scopeOfText(original.replace('multi_agent_v2=false', 'multi_agent_v2=true')), scope);
  assert.notDeepEqual(scopeOfText(original.replace('"writes"', '"approve"')), scope);
  assert.deepEqual(scopeOfText(original + '\n[desktop]\ncolor="dark"\n'), scope);
  assert.deepEqual(scopeOfText(original.replace('multi_agent_v2=false', 'multi_agent_v2=false\nunrelated_desktop_feature=true')), scope);
});
