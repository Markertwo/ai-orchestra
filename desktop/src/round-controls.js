'use strict';
function extendRounds(conductor, extra) {
  if (conductor.stopRequested || !Number.isInteger(extra) || extra < 1 || extra > 30) {
    throw new Error('增加轮数必须为 1–30 的整数，且运行尚未停止');
  }
  const previous = conductor.maxRounds;
  const next = previous + extra;
  if (next > 60) throw new Error('运行总上限最多 60');
  const modern = ['pending', 'worker_batches'].includes(conductor.st.roundAccounting);
  const accounting = modern ? 'Worker batch' : 'legacy decision turn';
  const receipt = { previous, next, extra, accounting, at: new Date().toISOString(), actor: 'person' };
  receipt.messageId = conductor.personMessage('round_limit_change', JSON.stringify(receipt));
  receipt.evidence = conductor.archiveEvidence(JSON.stringify(receipt), {
    sourceEvent: 'round_limit_changed', role: 'user', kind: 'round_limit_change',
    logicalId: `${conductor.runId}:round-limit:${receipt.messageId}`,
  });
  if (!receipt.evidence) conductor.assertPersistence();
  conductor.maxRounds = next;
  conductor.st.config.maxRounds = next;
  conductor.st.closingTurns = 0;
  (conductor.st.roundLimitHistory ||= []).push(receipt);
  conductor.st.leadNote += `\nThe person explicitly increased the ${accounting} limit from ${previous} to ${next}.`;
  conductor.saveState();
  conductor.emitEvent('round_limit_changed', receipt);
  return receipt;
}
module.exports = { extendRounds };
