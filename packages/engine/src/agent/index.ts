// Agent turns (T3.8, FR-43, D-123).
export { cancelUnfinishedTurns } from './cancel-unfinished';
export { createPiiMasker, type PiiMasker } from './pii-mask';
export { buildTurnPrompt } from './prompt';
// Agent test suites (D-288 to D-290): the runtime's test entry point and the worker.
// D-320: Shadow mode, a handled ticket replayed against an agent.
export {
  runShadowRun,
  type ShadowRunDeps,
  type ShadowRunOutcome,
} from './shadow-run';
export { registerShadowWorker, shadowRunHandler } from './shadow-worker';
export {
  type AgentTestRunDeps,
  type AgentTestRunOutcome,
  runAgentTestRun,
} from './test-run';
export {
  type AgentTestTurnInput,
  type AgentTestTurnResult,
  runAgentTestTurn,
} from './test-turn';
export {
  type AgentTestWorkerOptions,
  agentTestRunHandler,
  registerAgentTestWorker,
} from './test-worker';
export {
  type AgentTurnDeps,
  runAgentTurn,
  type TurnAttempt,
  type TurnOutcome,
  turnSummary,
} from './turn';
export {
  type AgentTurnWorkerOptions,
  agentTurnHandler,
  agentTurnWorkerFromEnv,
  registerAgentTurnWorker,
} from './worker';
