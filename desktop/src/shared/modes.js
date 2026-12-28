// Shared by the main process and the renderer: how much the team does on its own (自动化程度).
//
//   fast      快速  the goal goes to the Worker as written, the App checks it; the Lead joins only when the checks fail, the change is
//                  large or the Worker reports a problem (fast-mode.js). Needs at least one check.
//   quick     日常  a small, clear request: one or two worker tasks, no side quests, the first question goes back to the lead
//   standard  标准  plan, implement, verify, review until the goal is met (the behaviour before modes existed)
//   explore   探索  a valuable problem nobody knows the answer to yet: success and stop criteria first, then one experiment per round,
//                  with the lead telling the person what it learned as it goes. Its limits are enforced by the app, not left to the
//                  lead: a question budget, a repeated hypothesis or a round that taught nothing counts as no progress, and past
//                  half of the rounds the lead is told to converge.
//
// A mode is a preset plus rules. The preset fills the round / no-progress fields of the settings (still editable); the rules are
// what the app says to the lead and how it counts progress and questions (see protocol.modeRules and conductor).
(function (root, factory) {
  if (typeof module === 'object' && module.exports) module.exports = factory();
  else root.OrchModes = factory();
})(typeof window === 'object' ? window : globalThis, function () {
  'use strict';
  const MODES = {
    fast: {
      label: '快速', title: '快速模式', summary: '执行者按你的原话直接做，App 跑验收；通过且改动不大就完成，失败或改动大时才请领导复核',
      preset: { maxRounds: 6, maxStagnation: 2 }, questions: 1, pushBack: true,
    },
    quick: {
      label: '日常', title: '日常任务', summary: '小而明确的改动：一两步做完，不发散，不反复尝试',
      preset: { maxRounds: 4, maxStagnation: 1 }, questions: 1, pushBack: true,
    },
    standard: {
      label: '标准', title: '标准', summary: '计划、实现、验收、审查，直到目标完成',
      preset: { maxRounds: 10, maxStagnation: 2 }, questions: Infinity, pushBack: true,
    },
    explore: {
      label: '探索', title: '探索未知问题', summary: '先定成功与止损标准，每轮一个实验，边做边向你同步发现；重复假设或学不到新东西会被叫停',
      preset: { maxRounds: 24, maxStagnation: 3 }, questions: 3, pushBack: false,
    },
  };
  const DEFAULT_MODE = 'standard';
  const normalizeMode = (m) => (Object.prototype.hasOwnProperty.call(MODES, m) ? m : DEFAULT_MODE);
  return { MODES, DEFAULT_MODE, normalizeMode };
});
