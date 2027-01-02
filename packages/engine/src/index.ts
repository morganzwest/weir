// @weir/engine: the durable run advancer (BUILD_PLAN §3.4), run admission with per-flow
// concurrency, run timeouts, the step handler contract and the pg-boss workers (SPEC §7.3).

// FR-64 / FR-34 validation lives in @weir/schemas so core and the builder can use it without
// depending on the engine (D-145); the engine re-exports it as its public validation entry point.
export {
  type FlowIssue,
  type FlowValidation,
  type FlowValidationContext,
  validateFlow,
} from '@weir/schemas';
export { type AdmissionResult, startQueuedRuns } from './admission';
export {
  type AdvanceResult,
  advance,
  DEFAULT_LEASE_GRACE_MS,
  DEFAULT_STEP_TIMEOUT_MS,
  type ResumeInput,
  resumeWaitingStep,
  type WaitTimeoutResult,
  waitTimeoutDue,
} from './advance';
export {
  type AgentTestRunDeps,
  type AgentTestRunOutcome,
  type AgentTestTurnInput,
  type AgentTestTurnResult,
  type AgentTestWorkerOptions,
  type AgentTurnDeps,
  type AgentTurnWorkerOptions,
  agentTestRunHandler,
  agentTurnHandler,
  agentTurnWorkerFromEnv,
  buildTurnPrompt,
  cancelUnfinishedTurns,
  createPiiMasker,
  type PiiMasker,
  registerAgentTestWorker,
  registerAgentTurnWorker,
  registerShadowWorker,
  runAgentTestRun,
  runAgentTestTurn,
  runAgentTurn,
  runShadowRun,
  type ShadowRunDeps,
  type ShadowRunOutcome,
  shadowRunHandler,
  type TurnAttempt,
  type TurnOutcome,
  turnSummary,
} from './agent';
export { type ApprovalSlaResult, approvalSlaDue } from './approvals';
export { MAX_RETRY_DELAY_MS, retryDelayMs } from './backoff';
export {
  CAPABILITY_SECRET_MIN_LENGTH,
  type CapabilityClaims,
  type CapabilityKeys,
  createCapabilityKeys,
} from './capability';
export {
  type AttemptCheck,
  CAPABILITY_CALLBACK_PATH,
  type CapabilityServerOptions,
  createCapabilityServer,
  liveAttempt,
} from './capability-server';
export {
  CHANNEL_LABELS,
  type ChannelAdapter,
  type ChannelDelivery,
  ChannelError,
  type ChannelMessage,
  type ChannelRegistry,
  createChannelRegistry,
  createWebchatAdapter,
  type DeliveryChannel,
} from './channels';
export { systemClock, systemRandom } from './clock';
export { storedConnectionFetcher } from './connection-fetch';
export {
  type ConnectionCall,
  ConnectionCallError,
  type ConnectionCallFailure,
  type ConnectionFetcher,
  noConnections,
} from './connection-fetcher';
export {
  CONNECTION_COPY,
  ConnectionError,
  type ConnectionResolver,
  connectionsFromEnv,
  engineVaultFromEnv,
  type ResolvedConnection,
  storedConnections,
} from './connection-store';
export {
  type Connector,
  ConnectorError,
  type ConnectorRegistry,
  type ConnectorRequest,
  type ConnectorResult,
  createConnectorRegistry,
} from './connectors';
export { createHandlerRegistry, type HandlerRegistryOptions } from './handlers';
export { type CodeHandlerOptions, createCodeHandler } from './handlers/code';
export { HANDOFF_STEP_COPY, handoffHandler } from './handlers/handoff';
export { createHttpHandler, HTTP_COPY, type HttpHandlerDeps } from './handlers/http';
export { createJevHandler, JEV_STEP_COPY, jevRoute } from './handlers/jev';
export {
  createKnowledgeHandler,
  KNOWLEDGE_STEP_COPY,
  type KnowledgeHandlerDeps,
} from './handlers/knowledge';
export { createMessageHandler, MESSAGE_COPY } from './handlers/message';
export { createRecordHandler, RECORD_COPY } from './handlers/record';
export {
  applyHandoffStep,
  handOffFailedRun,
  handOffFailedTurn,
  handoffStepRequestOf,
  turnFailureOf,
} from './handoff';
export {
  type DeliveryAttempt,
  deliverHandoff,
  type HandoffDeliveryDeps,
  type HandoffDeliveryOutcome,
  HandoffDeliveryRetry,
  handoffDeliveryHandler,
  registerHandoffWorker,
  skipPendingDeliveries,
} from './handoff-delivery';
export {
  EgressConfigError,
  extraEgressCaFromEnv,
  isPrivateNetworkAddress,
  parsePrivateEgressHosts,
  privateEgressHostsFromEnv,
} from './http/egress';
export {
  createHttpsTransport,
  type HttpRequest,
  type HttpResponse,
  type HttpTransport,
  HttpTransportError,
} from './http/transport';
export {
  JEV_ENGINE_COPY,
  type JevDeps,
  type JevKeyResolver,
  jevDepsFromEnv,
  type ResolvedJevKey,
  storedJevKeys,
} from './jev';
export {
  createKnowledgeRetriever,
  engineQueryEmbedder,
  type KnowledgeRetriever,
  knowledgeRetrieverFromEnv,
  parseEmbeddingModelKey,
  type QueryEmbedderDeps,
} from './knowledge-retrieval';
export { knowledgeWorkerFromEnv, registerKnowledgeWorker } from './knowledge-worker';
export {
  PROVIDER_KEY_COPY,
  ProviderKeyError,
  type ProviderKeyResolver,
  type ResolvedProviderKey,
  storedProviderKeys,
} from './provider-keys';
export { type TimeoutResult, timeoutRun } from './timeout';
export type {
  ApprovalHooks,
  ApprovalNotice,
  Clock,
  EngineDeps,
  HandlerRegistry,
  ParkHook,
  Random,
  RunContext,
  RunInfo,
  RunPublisher,
  StepDeps,
  StepHandler,
  StepHandlerEntry,
  StepLogInput,
  StepOutcome,
} from './types';
export { type RunWorkerOptions, registerRunWorkers, type WorkerBoss } from './workers';
