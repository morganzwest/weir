// @weir/gateway: publish() and the ordered FR-22 checks (CLAUDE.md golden rule 2: every event,
// from any source, enters through publish()).

export {
  checkAgentChain,
  checkAuthentication,
  checkBudget,
  checkHopLimit,
  checkIdempotency,
  checkPermission,
  checkRateLimit,
  checkSchema,
  GATEWAY_CHECKS,
} from './checks';
export {
  CONTRACT_VALIDATOR_CACHE_SIZE,
  ContractSchemaIntegrityError,
  type ContractValidation,
  contractSchemaHash,
  contractValidator,
  validateContractData,
} from './contracts/validator';
export {
  type HandoffActor,
  openHandoffOf,
  type RaiseHandoffDeps,
  type RaiseHandoffInput,
  type RaiseHandoffResult,
  raiseHandoff,
  readWorkspaceHandoffSettings,
} from './handoffs';
export { type KeyInput, resolveIdempotencyKey } from './idempotency-key';
export { checkSummary, eventLedgerEntry } from './ledger-entry';
export { assertAccepted, blockedError, noRouting, publish } from './publish';
export {
  returnToken as returnRateBucketToken,
  secondsUntilToken,
  takeToken as takeRateBucketToken,
} from './rate-bucket';
export {
  type RunTemplateFields,
  runIdempotencyKey,
  type TriggerRow,
  triggerMatches,
} from './routing/match';
export { createFlowRouter, type FlowRouterDeps } from './routing/router';
export { runChecks, type Verdict } from './run-checks';
export { getPolicy, insertDefaultPolicy, lockWorkspace, MissingPolicyError } from './store';
export {
  type AgentBudgetFacts,
  type ApiKeyFacts,
  type CheckContext,
  type CheckList,
  type CheckOutcome,
  type Clock,
  type ContractFacts,
  type GatewayCheck,
  type GatewayDeps,
  type GatewayFacts,
  type IdempotencyBasis,
  type PendingEvent,
  type PreparedPublish,
  type Principal,
  type PublishInput,
  type PublishResult,
  type RateBucketSpec,
  type RateBucketState,
  type RateLimitStatus,
  type RouteResult,
  type Router,
  systemClock,
} from './types';
