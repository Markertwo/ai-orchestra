'use strict';
// Independent Node test runners must produce their own results.
function testChildEnvironment(overrides={}) {
  const environment={...process.env,...overrides};
  delete environment.NODE_TEST_CONTEXT;
  return environment;
}
module.exports={testChildEnvironment};
