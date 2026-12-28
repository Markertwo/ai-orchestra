'use strict';
require('../scripts/test-sandbox').root();
const test=require('node:test'),assert=require('node:assert/strict'),fs=require('node:fs'),path=require('node:path'),cp=require('node:child_process');
const {testChildEnvironment}=require('./test-child-environment');
test('M-F06-H1 an independent Node test child actually executes and reports its assertion despite inherited runner context',()=>{
 const directory=fs.mkdtempSync(path.join(require('../scripts/test-sandbox').fixturePath('fixtures'),'child-runner-')),file=path.join(directory,'one.test.cjs');
 fs.writeFileSync(file,"require('node:test').test('independent assertion',()=>require('node:assert/strict').equal(2+2,4));\n");
 const run=cp.spawnSync(process.execPath,['--test','--test-reporter=tap',file],{windowsHide:true,encoding:'utf8',env:testChildEnvironment({NODE_TEST_CONTEXT:process.env.NODE_TEST_CONTEXT||'child-v8'})});
 fs.writeFileSync(path.join(directory,'child.tap'),(run.stdout||'')+(run.stderr||''),{flag:'wx'});assert.equal(run.status,0);assert.match(run.stdout,/ok 1 - independent assertion/);assert.match(run.stdout,/# pass 1\b/);assert.match(run.stdout,/# fail 0\b/);
});
