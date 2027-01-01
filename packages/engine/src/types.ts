// Engine contracts (CONVENTIONS §7, BUILD_PLAN §3.4, D-104): what a step handler receives and
// returns, and what the advancer needs from the outside world. Handlers are pure functions of
// (node, run context, deps): they never touch the database, take time and randomness from `deps`,
// and pass `idempotencyKey` to every side effect.

import type {
  ApprovalId,
  CorrelationId,
  EventId,
  FlowId,
  JobQueue,
  Notifier,
  OrgId,
  RunId,
  StepId,
  TenantCtx,
  Tx,
  WorkspaceId,
} from '@weir/db';
import type { GatewayDeps, PublishInput, PublishResult } from '@weir/gateway';
import type {
  EdgePort,
  FlowDefinition,
  FlowNodeOf,
  FlowStatus,
  NodeType,
  RunStatus,
  StepAgent,
  StepLogLevel,
  TemplateContext,
  TriggerKind,
  WeirEvent,
} from '@weir/schemas';
import type { Logger } from '@weir/telemetry';

/** Injected time (CONVENTIONS §7): never `Date.now()` in engine code. */
export interface Clock {
  now(): Date;
}

/** Injected randomness in [0, 1) for retry jitter (CONVENTIONS §7). */
export type Random = () => number;

/** A log line a handler adds to its step (D-99: no personal data, at most 2,000 characters). */
export interface StepLogInput {
  level: StepLogLevel;
  msg: string;
}

/** Fields every outcome may carry for the step record (SPEC §6.4). */
interface OutcomeDetails {
  /** The rendered input the handler worked from (templates evaluated), shown on the Run page. */
  input?: unknown;
  logs?: readonly StepLogInput[];
  /**
   * Agent steps (SPEC §6.4 `agent`): usage is added to the run's tokens and cost, on failed
   * attempts too (D-125), and summed into the step's own `agent` across attempts.
   */
  agent?: StepAgent;
  /** Agent steps: the agent's name, for the `agent.decision` and `agent.fallback` actor (D-125). */
  agentName?: string;
  /**
   * D-309: usage of a model that is not an agent (a Jev decision step), added to the run's tokens
   * and cost, on failed attempts too.
   */
  usage?: { tokensIn: number; tokensOut: number; costMicroPence: number };
}

/**
 * What a step handler returns (CONVENTIONS §7). A handler reports failure as an outcome; a thrown
 * error is treated as an unexpected, retryable failure.
 */
export type StepOutcome =
  | (OutcomeDetails & {
      kind: 'completed';
      /** JSON value: the step's checkpoint, readable as `steps["Step name"]` by later steps. */
      output: unknown;
      /**
       * Output port to leave through (FR-61): condition `true|false`; Jev `yes|no|other|choice:x`
       * (D-309); default `out`.
       */
      port?: EdgePort;
    })
  | (OutcomeDetails & {
      kind: 'waiting';
      /** Why the run pauses, for the step log (no personal data). */
      reason: string;
      /**
       * What wakes the run: `children`, a child run of this step finishing (D-246), which runs
       * the step again on the same attempt; otherwise an outside resume.
       */
      until?: 'children';
    })
  | (OutcomeDetails & {
      kind: 'failed';
      /** User-facing message (D-99: at most 2,000 characters, stored on the step and the run). */
      error: string;
      /** False for failures that will not heal on their own (invalid input, refused by policy). */
      retryable: boolean;
      /**
       * True when the attempt's request may have reached the service, so that a later attempt with
       * the same key can find it still in progress (ADR 0007).
       */
      maybeApplied?: boolean;
    });

/** The run as a handler sees it (D-97 `run` root plus tenant and trigger IDs). */
export interface RunInfo {
  id: RunId;
  orgId: OrgId;
  workspaceId: WorkspaceId;
  flowId: FlowId;
  flowName: string;
  flowVersion: number | null;
  draftRevision: number | null;
  eventId: EventId;
  correlationId: CorrelationId;
  hop: number;
  test: boolean;
  startedAt: string | null;
}

/** The flow a Run flow or For each step calls, as it is now (D-244). */
export interface CallTarget {
  flowId: FlowId;
  name: string;
  status: FlowStatus;
  /** True when the flow has a live version. */
  published: boolean;
  /** The live trigger's kind and name (the call event's name), when published. */
  triggerKind: TriggerKind | null;
  triggerName: string | null;
}

/** A child run a Run flow or For each step started (D-244). */
export interface ChildRun {
  runId: RunId;
  /** The step attempt that started it. */
  attempt: number;
  /** For each: the item's index; null for Run flow. */
  item: number | null;
  status: RunStatus;
  error: string | null;
  /** A completed child's output: the output of its last completed step (D-246). */
  output: unknown;
}

/** What a Run flow or For each step reads besides the run (D-244, D-246). */
export interface CallContext {
  /** The called flow, or null when it does not exist in the workspace (or was deleted). */
  target: CallTarget | null;
  /** Every child run of the step, all attempts, oldest first. */
  children: readonly ChildRun[];
  stepId: StepId;
  /** First attempt of the step's current retry series (a manual retry re-runs failed children). */
  firstAttempt: number;
}

/** Everything a handler may read about the run it executes in (SPEC §6.3 template roots). */
export interface RunContext {
  run: RunInfo;
  /** The trigger event (SPEC §6.2). */
  event: WeirEvent;
  /** Outputs of completed steps by step name (step names are checkpoint keys, FR-64). */
  steps: Readonly<Record<string, unknown>>;
  /** Ready-made template context: `event`, `steps` and the D-97 `run` fields. */
  template: TemplateContext;
  /** The organisation's IANA time zone (date-only template values, D-11). */
  timeZone: string;
  /**
   * The run's pinned definition (FR-70). Always set by the advancer; optional so handler unit
   * tests can leave it out. Condition steps use it to find the step they read (T2.7).
   */
  definition?: FlowDefinition;
  /** Set by the advancer for Run flow and For each steps (D-244). */
  call?: CallContext;
}

/**
 * Publishes an event into the run's own workspace through `gateway.publish()` (CLAUDE.md golden
 * rule 2). The workspace is fixed by the advancer, so a handler cannot publish elsewhere.
 */
export type RunPublisher = (input: Omit<PublishInput, 'workspaceId'>) => Promise<PublishResult>;

/** What a handler gets besides the node and the run context. */
export interface StepDeps {
  clock: Clock;
  random: Random;
  /**
   * `runId:nodeId:firstAttempt` (SPEC §7.3, ADR 0007): the same for every automatic retry. Pass it
   * to every connector and side effect.
   */
  idempotencyKey: string;
  attempt: number;
  /** Aborted when the step runs out of time; handlers should stop and return. */
  signal: AbortSignal;
  logger?: Logger;
  /** Emit steps publish through this (T2.7). Always set by the advancer. */
  publish?: RunPublisher;
  /**
   * True when a failure of this attempt fails the step for good (no retries left in the series).
   * Agent steps then try the organisation's fallback model after an outage (FR-48, D-125).
   */
  lastAttempt?: boolean;
  /**
   * True when an earlier attempt with the same key may have reached the service (`maybeApplied`, an
   * attempt that ran out of time, or an interrupted one). An answer of 409 is then worth retrying
   * (ADR 0007). Set by the advancer.
   */
  earlierMaybeApplied?: boolean;
}

/** A step handler for node type `T` (CONVENTIONS §7). */
export type StepHandler<T extends NodeType = NodeType> = (
  node: FlowNodeOf<T>,
  run: RunContext,
  deps: StepDeps,
) => Promise<StepOutcome>;

/** A registered handler and how long one attempt may take. */
export interface StepHandlerEntry<T extends NodeType = NodeType> {
  run: StepHandler<T>;
  /** Longest an attempt of `node` may run before it fails as timed out; default 60 s. */
  timeoutMs?: (node: FlowNodeOf<T>) => number;
}

/**
 * Handlers by node type. `trigger`, `delay`, `approval` and `wait` are handled by the advancer
 * itself: approval and wait park the run, and the park hooks (T4.1, T4.3) give them their behaviour.
 */
export type HandlerRegistry = { readonly [T in NodeType]?: StepHandlerEntry<T> };

/** Called in the transaction that parks a run at an approval or wait step (T4.1, T4.3 hook). */
export type ParkHook = (input: {
  tx: Tx;
  tenant: TenantCtx;
  run: RunInfo;
  node: FlowNodeOf<'approval'> | FlowNodeOf<'wait'>;
  stepId: StepId;
  context: RunContext;
}) => Promise<void>;

/** What the approval hooks (T4.5 notifications) are told. IDs and names only. */
export interface ApprovalNotice {
  tx: Tx;
  tenant: TenantCtx;
  approvalId: ApprovalId;
  runId: RunId;
  workspaceId: WorkspaceId;
  flowName: string;
  stepName: string;
  role: string;
  /** D-32: test runs raise no notifications. */
  test: boolean;
}

/** Called inside the transaction that requested an approval or marked it past SLA (T4.5). */
export interface ApprovalHooks {
  requested?: (notice: ApprovalNotice) => Promise<void>;
  slaBreached?: (notice: ApprovalNotice) => Promise<void>;
}

/** Collaborators of the advancer, admission and timeout jobs. */
export interface EngineDeps {
  clock: Clock;
  random: Random;
  handlers: HandlerRegistry;
  /** Sends follow-up jobs in the same transaction. Defaults to the @weir/db producer. */
  queue?: JobQueue;
  logger?: Logger;
  /** Phase 4: what parking at an approval or wait step also does (create the approval). */
  parkHooks?: Partial<Record<'approval' | 'wait', ParkHook>>;
  /** Told when an approval is requested or passes its SLA, in that transaction (T4.5, D-132). */
  approvalHooks?: ApprovalHooks;
  /**
   * Raises the FR-122 notifications the engine produces (run failed, approval needed, approval
   * past SLA) in the transaction that caused them (D-133). Defaults to @weir/db's
   * `defaultNotifier`; test runs raise nothing (D-32).
   */
  notifier?: Notifier;
  /** Extra time a claimed attempt stays owned after its timeout (D-104); default 30 s. */
  leaseGraceMs?: number;
  /**
   * How emit steps publish (T2.7, D-19). `router` defaults to `createFlowRouter()` with `queue`;
   * `checks` replaces the FR-22 checks in tests only. The clock is always `clock`.
   */
  gateway?: Omit<GatewayDeps, 'clock'>;
}
