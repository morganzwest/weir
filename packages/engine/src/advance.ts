// Run advancement (`run.advance`, SPEC §7.3, BUILD_PLAN §3.4, FR-70..73, FR-77, NFR-02, NFR-04,
// D-10, D-11, D-99, D-104). One call moves a run by one node:
//
//   BEGIN  lock the run (SKIP LOCKED), find the node at the cursor and its step:
//          completed -> memoised, move on; approval -> park; wait -> resume on an event that
//          already arrived, else park (T4.3); delay -> sleep or wake;
//          otherwise claim the attempt with a lease
//   COMMIT
//   execute the handler outside any transaction, in a `step <type>` span, with a time limit
//   BEGIN  re-lock the run; discard the outcome if the run stopped or the attempt is no longer ours;
//          completed -> checkpoint, ledger, move on; failed -> retry with backoff or fail the run
//   COMMIT
//
// Every checkpoint commits before the next step is scheduled (FR-71), and the next `run.advance`
// job is sent in the same transaction (NFR-04). A worker that dies mid-step leaves the attempt
// claimed until its lease runs out; the retried job then executes the same attempt again. The
// idempotency key (`runId:nodeId:firstAttempt`) is the same for that and for every automatic retry,
// so connectors that honour it apply the step once (ADR 0007).

import { newId, type RunId, type StepId, type TenantCtx, type Tx, withTenant } from '@weir/db';
import {
  APPROVAL_COPY,
  DELAY_COPY,
  type EdgePort,
  type FlowDefinition,
  type FlowNode,
  type FlowNodeOf,
  flowDefinitionSchema,
  isPortOf,
  nodeById,
  type ParkedStepResolution,
  parkedStepResolutionSchema,
  parseDelay,
  RUN_COPY,
  resolveDelay,
  STEP_LIMITS,
  type StepAgent,
  stepIdempotencyKey,
  WAIT_COPY,
  type WaitingForEvent,
  waitStepOutput,
} from '@weir/schemas';
import { getMeter, span } from '@weir/telemetry';
import { mergeStepAgent } from './agent-usage';
import { requestApproval } from './approvals';
import { retryDelayMs } from './backoff';
import { CALL_NODE_TYPES, childrenChangedSince, loadCallContext } from './calls';
import { notBefore } from './clock';
import { AGENT_STEP_COPY } from './handlers/agent';
import { applyHandoffStep } from './handoff';
import { finishRun, moveOn, scheduleAdvance, stopRun } from './lifecycle';
import { runPublisher } from './publisher';
import {
  ledgerAgentDecision,
  ledgerAgentFallback,
  ledgerStepCompleted,
  ledgerStepFailed,
  ledgerStepRetry,
  outputHash,
} from './run-ledger';
import {
  addRunUsage,
  appendLogs,
  clip,
  findStep,
  insertStep,
  listSteps,
  loadEvent,
  lockRun,
  notifyRun,
  orgTimeZone,
  type RunRow,
  runTokenBudget,
  type StepRow,
  updateRun,
  updateStep,
  withRunTenant,
} from './store';
import { timeOutIfDue } from './timeout';
import type {
  EngineDeps,
  RunContext,
  StepDeps,
  StepHandlerEntry,
  StepLogInput,
  StepOutcome,
} from './types';
import {
  type ArrivedEvent,
  cancelWaitTimeout,
  findArrivedEvent,
  lockForWait,
  scheduleWaitTimeout,
  waitOf,
  waitTargetOf,
} from './wait';

/** Default time limit of one attempt when the handler does not set one. */
export const DEFAULT_STEP_TIMEOUT_MS = 60_000;
/** Extra time a claimed attempt stays owned after its time limit (D-104). */
export const DEFAULT_LEASE_GRACE_MS = 30_000;
/** How soon a job that found the run row locked tries again. */
const BUSY_RETRY_MS = 1_000;

/** What one `advance()` call did, for the worker's logs, metrics and tests. */
export type AdvanceResult =
  /** No such run. */
  | 'not_found'
  /** Another transaction or worker holds the run or the attempt; a follow-up job is scheduled. */
  | 'busy'
  /** The run is not running (queued, waiting, finished). */
  | 'inactive'
  /** The run moved to its next node and a job was sent for it. */
  | 'moved'
  /** The run ended. */
  | 'finished'
  /** The run is waiting for a person or an event (approval, wait, or a handler that parked it). */
  | 'parked'
  /** A delay step is sleeping or a failed attempt waits for its retry time. */
  | 'sleeping'
  /** An attempt failed and the next one is scheduled. */
  | 'retrying'
  /** The run stopped while the step executed; the outcome was thrown away. */
  | 'discarded';

type Plan = {
  kind: 'execute';
  tenant: TenantCtx;
  run: RunRow;
  definition: FlowDefinition;
  node: FlowNode;
  step: StepRow;
  context: RunContext;
  timeoutMs: number;
};

type Planned = Plan | { kind: AdvanceResult | 'locked' };

function handlerEntryOf(node: FlowNode, deps: EngineDeps): StepHandlerEntry | undefined {
  return deps.handlers[node.type] as StepHandlerEntry | undefined;
}

function timeoutOf(node: FlowNode, deps: EngineDeps): number {
  const entry = handlerEntryOf(node, deps);
  const ms = entry?.timeoutMs?.(node as never);
  return typeof ms === 'number' && Number.isFinite(ms) && ms > 0 ? ms : DEFAULT_STEP_TIMEOUT_MS;
}

/** Outputs of completed steps by name, built without touching object prototypes (D-97). */
function stepOutputs(steps: readonly StepRow[]): Record<string, unknown> {
  const outputs: Record<string, unknown> = {};
  for (const step of steps) {
    if (step.status !== 'completed') continue;
    Object.defineProperty(outputs, step.name, {
      value: step.output ?? null,
      enumerable: true,
      writable: true,
      configurable: true,
    });
  }
  return outputs;
}

/** The run context handlers and templates read (SPEC §6.3 roots, D-97 `run` fields). */
async function buildRunContext(
  tx: Tx,
  run: RunRow,
  definition: FlowDefinition,
): Promise<RunContext> {
  const event = await loadEvent(tx, run.eventId);
  if (!event) throw new Error('The trigger event of the run is missing.');
  const steps = stepOutputs(await listSteps(tx, run.id));
  const info = {
    id: run.id,
    orgId: run.orgId,
    workspaceId: run.workspaceId,
    flowId: run.flowId,
    flowName: run.flowName,
    flowVersion: run.flowVersion,
    draftRevision: run.draftRevision,
    eventId: run.eventId,
    correlationId: run.correlationId,
    hop: run.hop,
    test: run.test,
    startedAt: run.startedAt,
  };
  return {
    run: info,
    event,
    steps,
    template: {
      event,
      steps,
      run: {
        id: run.id,
        flowId: run.flowId,
        flowVersion: run.flowVersion,
        correlationId: run.correlationId,
        hop: run.hop,
        test: run.test,
        startedAt: run.startedAt,
      },
    },
    timeZone: await orgTimeZone(tx, run.orgId),
    definition,
  };
}

async function newStep(
  tx: Tx,
  run: RunRow,
  node: FlowNode,
  status: StepRow['status'],
  at: Date,
  leaseUntil: string | null,
): Promise<StepRow> {
  return insertStep(tx, {
    id: newId('stp'),
    orgId: run.orgId,
    workspaceId: run.workspaceId,
    runId: run.id,
    nodeId: node.id,
    name: node.name,
    type: node.type,
    status,
    startedAt: at.toISOString(),
    leaseUntil,
    logs: appendLogs([], [{ level: 'info', msg: RUN_COPY.log.started }], at),
  });
}

interface Completion {
  output: unknown;
  port: EdgePort;
  input?: unknown;
  logs?: readonly StepLogInput[];
  agent?: StepAgent;
  agentName?: string;
  /** D-309: a Jev decision step's usage. */
  usage?: StepOutcome['usage'];
}

/** D-309: adds a non-agent model call's usage (a Jev decision step) to the run. */
async function recordStepUsage(
  tx: Tx,
  run: RunRow,
  usage: StepOutcome['usage'] | undefined,
): Promise<void> {
  if (!usage) return;
  const tokens = Math.max(0, usage.tokensIn) + Math.max(0, usage.tokensOut);
  const cost = Math.max(0, usage.costMicroPence);
  await addRunUsage(tx, run.id, tokens, cost);
  run.tokens += tokens;
  run.costMicroPence += cost;
}

/** The decision code of an agent step's output (FR-44), or null. */
function decisionOf(output: unknown): string | null {
  const decision = (output as { decision?: unknown } | null)?.decision;
  return typeof decision === 'string' ? decision : null;
}

/**
 * Adds an attempt's agent usage to the step (summed across attempts) and to the run, and writes
 * `agent.fallback` when the fallback model answered (FR-44, FR-48, D-125). Returns the step's
 * merged record.
 */
async function recordAgentUsage(
  tx: Tx,
  tenant: TenantCtx,
  run: RunRow,
  step: StepRow,
  attempt: { agent: StepAgent; agentName?: string | undefined },
): Promise<StepAgent> {
  const merged = mergeStepAgent(step.agent, attempt.agent);
  await updateStep(tx, step.id, { agent: merged as unknown as Record<string, unknown> });
  step.agent = merged;
  const tokens = attempt.agent.tokensIn + attempt.agent.tokensOut;
  await addRunUsage(tx, run.id, tokens, attempt.agent.costMicroPence);
  run.tokens += tokens;
  run.costMicroPence += attempt.agent.costMicroPence;
  const { fallbackFrom } = attempt.agent;
  if (fallbackFrom) {
    await ledgerAgentFallback(tx, tenant, run, step, {
      agent: { ...attempt.agent, fallbackFrom },
      agentName: attempt.agentName ?? 'Agent',
    });
  }
  return merged;
}

/**
 * Checkpoints a completed step (output, port, end time, `step.completed`), adds agent usage to the
 * run and moves the run on (FR-71). Also used by the Phase 4 resume port ({@link resumeWaitingStep}).
 */
async function completeStep(
  tx: Tx,
  tenant: TenantCtx,
  run: RunRow,
  definition: FlowDefinition,
  node: FlowNode,
  step: StepRow,
  completion: Completion,
  deps: EngineDeps,
): Promise<AdvanceResult> {
  const now = deps.clock.now();
  const output = completion.output === undefined ? null : completion.output;
  const agent = completion.agent
    ? await recordAgentUsage(tx, tenant, run, step, {
        agent: completion.agent,
        agentName: completion.agentName,
      })
    : null;
  await recordStepUsage(tx, run, completion.usage);
  await updateStep(tx, step.id, {
    status: 'completed',
    output,
    port: completion.port,
    ...(completion.input !== undefined ? { input: completion.input } : {}),
    endedAt: now.toISOString(),
    leaseUntil: null,
    resumeAt: null,
    logs: appendLogs(
      step.logs,
      [...(completion.logs ?? []), { level: 'info', msg: RUN_COPY.log.completed }],
      now,
    ),
  });
  const decision = decisionOf(output);
  if (node.type === 'agent' && agent && decision) {
    await ledgerAgentDecision(tx, tenant, run, step, {
      agent,
      agentName: completion.agentName ?? 'Agent',
      decision,
      output,
      port: completion.port,
    });
  } else {
    await ledgerStepCompleted(tx, tenant, run, step, { output, port: completion.port });
  }
  return moveOn(tx, tenant, run, definition, node, completion.port, deps);
}

/** Fails the step for good and the run with it ("{step}: {error}", FR-72). */
async function failStepAndRun(
  tx: Tx,
  tenant: TenantCtx,
  run: RunRow,
  node: FlowNode,
  step: StepRow,
  details: { error: string; attempts: number; input?: unknown; logs: StepRow['logs'] },
  deps: EngineDeps,
): Promise<AdvanceResult> {
  const now = deps.clock.now();
  const error = clip(details.error, STEP_LIMITS.errorMax);
  await updateStep(tx, step.id, {
    status: 'failed',
    error,
    endedAt: now.toISOString(),
    leaseUntil: null,
    resumeAt: null,
    logs: details.logs,
    ...(details.input !== undefined ? { input: details.input } : {}),
  });
  await ledgerStepFailed(tx, tenant, run, step, { error, attempts: details.attempts });
  await finishRun(tx, tenant, run, 'failed', `${node.name}: ${error}`, deps);
  return 'finished';
}

/**
 * Parks the run at an approval step (FR-73): creates its approval, schedules the SLA job and
 * writes `approval.requested` (FR-80, D-132). Wait steps park through {@link parkWait}.
 */
async function park(
  tx: Tx,
  tenant: TenantCtx,
  run: RunRow,
  node: FlowNodeOf<'approval'>,
  existing: StepRow | null,
  context: RunContext,
  deps: EngineDeps,
): Promise<AdvanceResult> {
  const now = deps.clock.now();
  let step = existing;
  if (!step) step = await newStep(tx, run, node, 'waiting', now, null);
  if (step.status !== 'waiting') {
    // A retried step (FR-75) is parked again: its last failure no longer applies.
    await updateStep(tx, step.id, {
      status: 'waiting',
      leaseUntil: null,
      error: null,
      endedAt: null,
    });
  }
  const waiting = APPROVAL_COPY.log.waiting(node.cfg.role);
  await updateStep(tx, step.id, {
    logs: appendLogs(step.logs, [{ level: 'info', msg: waiting }], now),
  });
  await updateRun(tx, run.id, {
    status: 'waiting',
    waitFor: { kind: node.type, nodeId: node.id, stepId: step.id, since: now.toISOString() },
  });
  await requestApproval(tx, tenant, run, node, step, context, deps);
  await deps.parkHooks?.approval?.({
    tx,
    tenant,
    run,
    node,
    stepId: step.id,
    context,
  });
  await notifyRun(tx, run.workspaceId, run.id);
  return 'parked';
}

/**
 * Parks the run at a wait step (FR-73, T4.3, D-134), unless the awaited event already arrived: then
 * the step completes at once with it. Runs under the workspace's publish lock (D-77), so an event
 * published concurrently is either seen here or sees the parked run in the router. A wait parked
 * again (a stale hand-over) keeps its start and its timeout.
 */
async function parkWait(
  tx: Tx,
  tenant: TenantCtx,
  run: RunRow,
  definition: FlowDefinition,
  node: FlowNodeOf<'wait'>,
  existing: StepRow | null,
  context: RunContext,
  deps: EngineDeps,
): Promise<AdvanceResult> {
  const now = deps.clock.now();
  await lockForWait(tx, run);
  const step = existing ?? (await newStep(tx, run, node, 'waiting', now, null));
  const resolved = waitTargetOf(node, run, context);
  if (!resolved.ok) {
    return failStepAndRun(
      tx,
      tenant,
      run,
      node,
      step,
      {
        error: resolved.error,
        attempts: 1,
        input: { event: node.cfg.event, match: node.cfg.match, timeout: node.cfg.timeout },
        logs: appendLogs(step.logs, [{ level: 'error', msg: resolved.error }], now),
      },
      deps,
    );
  }
  const { target } = resolved;
  const reparked = step.status === 'waiting' && step.resumeAt !== null;
  const until = reparked
    ? (step.resumeAt as string)
    : new Date(now.getTime() + resolved.timeoutMs).toISOString();
  const input = { event: target.event, match: target.match, timeout: node.cfg.timeout, until };

  const arrived = await findArrivedEvent(tx, run, target, now);
  if (arrived) {
    await cancelWaitTimeout(tx, step.id, deps);
    return completeStep(
      tx,
      tenant,
      run,
      definition,
      node,
      step,
      {
        output: waitStepOutput(arrived),
        port: 'out',
        input,
        logs: [{ level: 'info', msg: WAIT_COPY.log.arrivedEarlier(arrived.name, arrived.id) }],
      },
      deps,
    );
  }

  await updateStep(tx, step.id, {
    status: 'waiting',
    leaseUntil: null,
    resumeAt: until,
    // A retried wait (FR-75) reuses its step row: its last failure no longer applies.
    error: null,
    endedAt: null,
    input,
    logs: appendLogs(
      step.logs,
      [{ level: 'info', msg: WAIT_COPY.log.waiting(target.event, target.match) }],
      now,
    ),
  });
  const waitFor: WaitingForEvent = {
    kind: 'wait',
    nodeId: node.id,
    stepId: step.id,
    // A retried wait (FR-75) starts over; one parked again keeps its start.
    since: reparked ? (waitOf(run)?.since ?? step.startedAt) : now.toISOString(),
    ...target,
    until,
  };
  await updateRun(tx, run.id, { status: 'waiting', waitFor });
  await scheduleWaitTimeout(tx, run.id, step.id, new Date(until), deps);
  await deps.parkHooks?.wait?.({ tx, tenant, run, node, stepId: step.id, context });
  await notifyRun(tx, run.workspaceId, run.id);
  return 'parked';
}

/**
 * Completes the wait step `step` of the waiting run with `event` and moves the run on (D-134): the
 * engine's own path, for a run the router could not lock and for a timeout that finds the event
 * arrived in time. The caller holds the run row.
 */
async function resumeWaitWith(
  tx: Tx,
  tenant: TenantCtx,
  run: RunRow,
  definition: FlowDefinition,
  node: FlowNode,
  step: StepRow,
  event: ArrivedEvent,
  deps: EngineDeps,
): Promise<AdvanceResult> {
  await updateRun(tx, run.id, { status: 'running', waitFor: null });
  run.status = 'running';
  await cancelWaitTimeout(tx, step.id, deps);
  return completeStep(
    tx,
    tenant,
    run,
    definition,
    node,
    step,
    {
      output: waitStepOutput(event),
      port: 'out',
      logs: [
        { level: 'info', msg: RUN_COPY.log.resumed },
        { level: 'info', msg: WAIT_COPY.log.received(event.name, event.id) },
      ],
    },
    deps,
  );
}

interface ParkedWait {
  wait: WaitingForEvent;
  definition: FlowDefinition;
  node: FlowNode;
  step: StepRow;
}

/** The wait step a waiting run is parked at, checked against its definition and step row. */
async function parkedWaitOf(tx: Tx, run: RunRow): Promise<ParkedWait | null> {
  const wait = waitOf(run);
  if (!wait || run.cursor !== wait.nodeId) return null;
  const parsed = flowDefinitionSchema.safeParse(run.snapshot);
  if (!parsed.success) return null;
  const node = nodeById(parsed.data, wait.nodeId);
  if (node?.type !== 'wait') return null;
  const step = await findStep(tx, run.id, node.id);
  if (step?.id !== wait.stepId || step.status !== 'waiting') return null;
  return { wait, definition: parsed.data, node, step };
}

/**
 * A `run.advance` for a run parked at a wait (the router scheduled it but could not lock the run):
 * resumes it with the earliest matching event that arrived before the timeout, else leaves it.
 */
async function resumeIfArrived(
  tx: Tx,
  tenant: TenantCtx,
  run: RunRow,
  deps: EngineDeps,
): Promise<AdvanceResult> {
  const parked = await parkedWaitOf(tx, run);
  if (!parked) return 'inactive';
  const now = deps.clock.now();
  const upTo = new Date(Math.min(now.getTime(), Date.parse(parked.wait.until)));
  const event = await findArrivedEvent(tx, run, parked.wait, upTo);
  if (!event) return 'parked';
  return resumeWaitWith(tx, tenant, run, parked.definition, parked.node, parked.step, event, deps);
}

/** What one `wait.timeout` job did. */
export type WaitTimeoutResult =
  /** No such run. */
  | 'not_found'
  /** The run is no longer waiting (resumed, finished) or waits at another step. */
  | 'inactive'
  /** The timeout has not passed yet (the job fired early); it is scheduled again. */
  | 'not_due'
  /** A matching event arrived before the timeout, so the step completed with it. */
  | 'resumed'
  /** The run's own deadline passed first (FR-77). */
  | 'run_timed_out'
  /** The wait step failed with "Timed out waiting for {event}" and the run with it. */
  | 'timed_out';

/**
 * Handles a `wait.timeout` job (SPEC §7.3, FR-73, D-134): once the wait's timeout has passed, the
 * step fails "Timed out waiting for {event}" (not retried) and the run fails "{step}: Timed out
 * waiting for {event}". The wait node has only the `out` port (FR-61), so there is no timeout
 * branch. An event that arrived in time but has not resumed the run yet still wins.
 */
export async function waitTimeoutDue(
  runId: RunId,
  stepId: StepId,
  deps: EngineDeps,
): Promise<WaitTimeoutResult> {
  return span('engine.wait.timeout', { runId }, async (active) => {
    const result = await withRunTenant(runId, async (tx, tenant): Promise<WaitTimeoutResult> => {
      const run = await lockRun(tx, runId, { skipLocked: false });
      if (!run) return 'not_found';
      if (run.status !== 'waiting') return 'inactive';
      if (await timeOutIfDue(tx, tenant, run, deps)) return 'run_timed_out';
      const parked = await parkedWaitOf(tx, run);
      if (!parked || parked.step.id !== stepId) return 'inactive';
      // Same order as parkWait (D-77): a publish in flight either commits its event before this
      // check sees the events, or routes after the run is resolved. Without the lock, its router
      // skips the run we hold and the uncommitted event is invisible here, so the wait would time
      // out although the event arrived in time.
      await lockForWait(tx, run);
      const until = new Date(parked.wait.until);
      const event = await findArrivedEvent(tx, run, parked.wait, until);
      if (event) {
        await resumeWaitWith(
          tx,
          tenant,
          run,
          parked.definition,
          parked.node,
          parked.step,
          event,
          deps,
        );
        return 'resumed';
      }
      const now = deps.clock.now();
      if (now.getTime() < until.getTime()) {
        await scheduleWaitTimeout(tx, run.id, parked.step.id, notBefore(until, now), deps);
        return 'not_due';
      }
      const error = WAIT_COPY.timedOut(parked.wait.event);
      await failStepAndRun(
        tx,
        tenant,
        run,
        parked.node,
        parked.step,
        {
          error,
          attempts: 1,
          logs: appendLogs(parked.step.logs, [{ level: 'error', msg: error }], now),
        },
        deps,
      );
      return 'timed_out';
    });
    const value = result?.value ?? 'not_found';
    active.setAttribute('weir.wait_timeout', value);
    return value;
  });
}

/** Durable sleep of a delay step (FR-73, D-11): wake time stored on the step, job `startAfter`. */
async function sleepOrWake(
  tx: Tx,
  tenant: TenantCtx,
  run: RunRow,
  definition: FlowDefinition,
  node: FlowNodeOf<'delay'>,
  existing: StepRow | null,
  context: RunContext,
  deps: EngineDeps,
): Promise<AdvanceResult> {
  const now = deps.clock.now();
  if (existing?.status === 'waiting' && existing.resumeAt) {
    if (Date.parse(existing.resumeAt) > now.getTime()) {
      await scheduleAdvance(tx, run.id, deps, new Date(existing.resumeAt));
      return 'sleeping';
    }
    return completeStep(
      tx,
      tenant,
      run,
      definition,
      node,
      existing,
      {
        output: { sleptUntil: existing.resumeAt },
        port: 'out',
        logs: [{ level: 'info', msg: RUN_COPY.log.woke }],
      },
      deps,
    );
  }
  const step = existing ?? (await newStep(tx, run, node, 'running', now, null));
  const parsed = parseDelay(node.cfg.duration);
  const resolved = parsed.ok
    ? resolveDelay(parsed.delay, context.template, { now, timeZone: context.timeZone })
    : ({ ok: false, error: DELAY_COPY.invalidTarget } as const);
  if (!resolved.ok) {
    return failStepAndRun(
      tx,
      tenant,
      run,
      node,
      step,
      {
        error: resolved.error,
        attempts: 1,
        input: { duration: node.cfg.duration },
        logs: appendLogs(step.logs, [{ level: 'error', msg: resolved.error }], now),
      },
      deps,
    );
  }
  if (resolved.past) {
    return completeStep(
      tx,
      tenant,
      run,
      definition,
      node,
      step,
      {
        output: { sleptUntil: resolved.until },
        port: 'out',
        input: { duration: node.cfg.duration, until: resolved.until },
        logs: [{ level: 'warn', msg: DELAY_COPY.pastTarget }],
      },
      deps,
    );
  }
  await updateStep(tx, step.id, {
    status: 'waiting',
    resumeAt: resolved.until,
    input: { duration: node.cfg.duration, until: resolved.until },
    logs: appendLogs(
      step.logs,
      [{ level: 'info', msg: RUN_COPY.log.sleeping(resolved.until) }],
      now,
    ),
  });
  await scheduleAdvance(tx, run.id, deps, new Date(resolved.until));
  await notifyRun(tx, run.workspaceId, run.id);
  return 'sleeping';
}

/**
 * The decision handed to the engine for the step the run is parked at (D-132): a person decided
 * an approval, so the run went back to `running` with the resolution on `wait_for`. Anything that
 * does not match the parked step or the node's ports is ignored and the run parks again.
 */
function resolutionFor(run: RunRow, node: FlowNode, step: StepRow): ParkedStepResolution | null {
  if (step.status !== 'waiting') return null;
  const parsed = parkedStepResolutionSchema.safeParse(run.waitFor?.resolution);
  if (!parsed.success || parsed.data.stepId !== step.id) return null;
  if (!isPortOf(node.type, parsed.data.port)) return null;
  return parsed.data;
}

/** First transaction: decide what to do with the node at the cursor. */
async function plan(runId: RunId, deps: EngineDeps): Promise<Planned> {
  const result = await withRunTenant(runId, async (tx, tenant): Promise<Planned> => {
    const run = await lockRun(tx, runId, { skipLocked: true });
    if (!run) return { kind: 'locked' };
    if (run.status === 'waiting' && run.waitFor?.kind === 'wait') {
      // The router matched an event but could not lock the run (D-134): look for it here.
      if (await timeOutIfDue(tx, tenant, run, deps)) return { kind: 'finished' };
      return { kind: await resumeIfArrived(tx, tenant, run, deps) };
    }
    if (run.status === 'waiting' && run.waitFor?.kind === 'children') {
      // D-246: a child run of the parked step finished: run the step again on the same attempt.
      if (await timeOutIfDue(tx, tenant, run, deps)) return { kind: 'finished' };
      await updateRun(tx, run.id, { status: 'running', waitFor: null });
      run.status = 'running';
      run.waitFor = null;
    }
    if (run.status !== 'running') return { kind: 'inactive' };
    if (await timeOutIfDue(tx, tenant, run, deps)) return { kind: 'finished' };

    const parsed = flowDefinitionSchema.safeParse(run.snapshot);
    if (!parsed.success) {
      await stopRun(tx, tenant, run, 'failed', RUN_COPY.invalidSnapshot, deps);
      return { kind: 'finished' };
    }
    const definition = parsed.data;
    const node = run.cursor ? nodeById(definition, run.cursor) : undefined;
    if (!node) {
      await finishRun(tx, tenant, run, 'completed', null, deps);
      return { kind: 'finished' };
    }
    // The trigger has no step of its own: the event is the run's input (D-104).
    if (node.type === 'trigger') {
      return { kind: await moveOn(tx, tenant, run, definition, node, 'out', deps) };
    }

    const now = deps.clock.now();
    const existing = await findStep(tx, run.id, node.id);
    if (existing?.status === 'completed') {
      // Memoised (SPEC §7.3): the checkpoint exists, so move on without executing again.
      return {
        kind: await moveOn(tx, tenant, run, definition, node, existing.port ?? 'out', deps),
      };
    }
    if (existing && (existing.status === 'failed' || existing.status === 'skipped')) {
      await finishRun(
        tx,
        tenant,
        run,
        'failed',
        `${node.name}: ${existing.error ?? 'failed'}`,
        deps,
      );
      return { kind: 'finished' };
    }

    if (node.type === 'approval' || node.type === 'wait') {
      // A decision handed over while the run waited (D-132): complete the step through its port.
      const resolution = existing ? resolutionFor(run, node, existing) : null;
      if (existing && resolution) {
        await updateRun(tx, run.id, { waitFor: null });
        return {
          kind: await completeStep(
            tx,
            tenant,
            run,
            definition,
            node,
            existing,
            {
              output: resolution.output,
              port: resolution.port,
              logs: [{ level: 'info', msg: RUN_COPY.log.resumed }, ...(resolution.logs ?? [])],
            },
            deps,
          ),
        };
      }
      const context = await buildRunContext(tx, run, definition);
      if (node.type === 'wait') {
        return {
          kind: await parkWait(tx, tenant, run, definition, node, existing, context, deps),
        };
      }
      return { kind: await park(tx, tenant, run, node, existing, context, deps) };
    }
    const context = await buildRunContext(tx, run, definition);
    if (node.type === 'delay') {
      return {
        kind: await sleepOrWake(tx, tenant, run, definition, node, existing, context, deps),
      };
    }
    const callsFlows = CALL_NODE_TYPES.has(node.type);
    if (existing?.status === 'waiting' && !callsFlows) return { kind: 'parked' };

    const timeoutMs = timeoutOf(node, deps);
    const leaseUntil = new Date(
      now.getTime() + timeoutMs + (deps.leaseGraceMs ?? DEFAULT_LEASE_GRACE_MS),
    ).toISOString();
    let step: StepRow;
    let fresh = true;
    if (!existing) {
      step = await newStep(tx, run, node, 'running', now, leaseUntil);
    } else if (existing.status === 'retrying') {
      if (existing.resumeAt && Date.parse(existing.resumeAt) > now.getTime()) {
        await scheduleAdvance(tx, run.id, deps, new Date(existing.resumeAt));
        return { kind: 'sleeping' };
      }
      const attempt = existing.attempt + 1;
      const logs = appendLogs(
        existing.logs,
        [{ level: 'info', msg: RUN_COPY.log.attemptStarted(attempt) }],
        now,
      );
      await updateStep(tx, existing.id, {
        status: 'running',
        attempt,
        leaseUntil,
        resumeAt: null,
        logs,
      });
      step = { ...existing, status: 'running', attempt, leaseUntil, resumeAt: null, logs };
    } else if (existing.status === 'waiting') {
      // D-246: woken by a child: the same attempt looks at its children again.
      await updateStep(tx, existing.id, { status: 'running', leaseUntil });
      step = { ...existing, status: 'running', leaseUntil };
      fresh = false;
    } else {
      // `running`: another worker claimed this attempt. Leave it alone until its lease runs out;
      // after that it died, so execute the same attempt again (same idempotency key).
      if (existing.leaseUntil && Date.parse(existing.leaseUntil) > now.getTime()) {
        await scheduleAdvance(tx, run.id, deps, new Date(existing.leaseUntil));
        return { kind: 'busy' };
      }
      const logs = appendLogs(
        existing.logs,
        [{ level: 'warn', msg: `Attempt ${existing.attempt} restarted after an interruption` }],
        now,
      );
      // The worker may have died after sending its request (ADR 0007).
      const maybeAppliedAttempt = existing.attempt;
      await updateStep(tx, existing.id, { leaseUntil, logs, maybeAppliedAttempt });
      step = { ...existing, leaseUntil, logs, maybeAppliedAttempt };
      fresh = false;
    }
    if (node.type === 'agent' && fresh) {
      // D-26: no new agent attempt once the run has used its token budget; no retry either.
      const budget = await runTokenBudget(tx, run.workspaceId);
      if (budget !== null && run.tokens >= budget) {
        const error = AGENT_STEP_COPY.tokenBudget(budget);
        return {
          kind: await failStepAndRun(
            tx,
            tenant,
            run,
            node,
            step,
            {
              error,
              attempts: step.attempt - step.firstAttempt + 1,
              logs: appendLogs(step.logs, [{ level: 'error', msg: error }], now),
            },
            deps,
          ),
        };
      }
    }
    if (callsFlows) {
      // D-244: the called flow and the step's children, read here so the handler never reads
      // the database.
      const flowId = (node.cfg as { flowId?: unknown }).flowId;
      context.call = await loadCallContext(tx, run, typeof flowId === 'string' ? flowId : '', step);
    }
    return { kind: 'execute', tenant, run, definition, node, step, context, timeoutMs };
  });
  return result?.value ?? { kind: 'not_found' };
}

/** Runs the handler outside any transaction, with a time limit and a `step <type>` span. */
async function execute(planned: Plan, deps: EngineDeps): Promise<StepOutcome> {
  const { run, node, step, context, timeoutMs } = planned;
  const entry = handlerEntryOf(node, deps);
  const lastAttempt = step.attempt - step.firstAttempt + 1 >= maxAttemptsOf(planned);
  return span(
    `step ${node.type}`,
    {
      orgId: run.orgId,
      workspaceId: run.workspaceId,
      runId: run.id,
      correlationId: run.correlationId,
      eventId: run.eventId,
      'weir.step_id': step.id,
      'weir.node_type': node.type,
      'weir.attempt': step.attempt,
    },
    async (active) => {
      if (!entry) return { kind: 'failed', error: RUN_COPY.noHandler(node.type), retryable: false };
      const controller = new AbortController();
      let timer: ReturnType<typeof setTimeout> | undefined;
      const timedOut = new Promise<StepOutcome>((resolve) => {
        timer = setTimeout(() => {
          controller.abort();
          resolve({
            kind: 'failed',
            error: RUN_COPY.stepTimedOut(Math.round(timeoutMs / 1000)),
            retryable: true,
            maybeApplied: true,
          });
        }, timeoutMs);
        timer.unref?.();
      });
      const stepDeps: StepDeps = {
        clock: deps.clock,
        random: deps.random,
        idempotencyKey: stepIdempotencyKey(run.id, node.id, step.firstAttempt),
        attempt: step.attempt,
        signal: controller.signal,
        ...(deps.logger ? { logger: deps.logger } : {}),
        publish: runPublisher(planned.tenant, run.workspaceId, deps),
        lastAttempt,
        // Attempts before `firstAttempt` sent another key, so they do not count (ADR 0007).
        earlierMaybeApplied: (step.maybeAppliedAttempt ?? 0) >= step.firstAttempt,
      };
      const started = performance.now();
      try {
        const outcome = await Promise.race([
          entry.run(node as never, context, stepDeps).catch((error: unknown): StepOutcome => {
            deps.logger?.error(
              { err: error, runId: run.id, nodeType: node.type },
              'step handler threw',
            );
            return {
              kind: 'failed',
              error: RUN_COPY.unexpected,
              retryable: true,
              maybeApplied: true,
            };
          }),
          timedOut,
        ]);
        active.setAttribute('weir.step_outcome', outcome.kind);
        return outcome;
      } finally {
        if (timer) clearTimeout(timer);
        getMeter('@weir/engine')
          .createHistogram('weir_step_duration_ms')
          .record(performance.now() - started, { type: node.type });
      }
    },
  );
}

/** Attempts a step gets in one series: its own `retries`, else the flow's, plus one (FR-72). */
function maxAttemptsOf(planned: Pick<Plan, 'definition' | 'node'>): number {
  const cfgRetries = (planned.node.cfg as { retries?: number }).retries;
  return (cfgRetries ?? planned.definition.settings.retries) + 1;
}

/** Retries a failed attempt with backoff, or fails the step and the run (FR-72). */
async function retryOrFail(
  tx: Tx,
  planned: Plan,
  step: StepRow,
  outcome: Extract<StepOutcome, { kind: 'failed' }>,
  deps: EngineDeps,
): Promise<AdvanceResult> {
  const { tenant, run, definition, node } = planned;
  const now = deps.clock.now();
  const error = clip(outcome.error, STEP_LIMITS.errorMax);
  // A failed attempt that reached the model still spent (an invalid answer, FR-44, D-125).
  if (outcome.agent) {
    await recordAgentUsage(tx, tenant, run, step, {
      agent: outcome.agent,
      agentName: outcome.agentName,
    });
  }
  await recordStepUsage(tx, run, outcome.usage);
  const maxAttempts = maxAttemptsOf({ definition, node });
  const seriesAttempt = step.attempt - step.firstAttempt + 1;
  const logs = appendLogs(
    step.logs,
    [
      ...(outcome.logs ?? []),
      { level: 'error', msg: RUN_COPY.log.attemptFailed(step.attempt, error) },
    ],
    now,
  );
  if (outcome.retryable && seriesAttempt < maxAttempts) {
    const delayMs = retryDelayMs(seriesAttempt, deps.random);
    const retryAt = new Date(now.getTime() + delayMs);
    await updateStep(tx, step.id, {
      status: 'retrying',
      error,
      leaseUntil: null,
      resumeAt: retryAt.toISOString(),
      // Kept until the series ends: later attempts that never reach the service do not clear it.
      ...(outcome.maybeApplied ? { maybeAppliedAttempt: step.attempt } : {}),
      ...(outcome.input !== undefined ? { input: outcome.input } : {}),
      logs: appendLogs(
        logs,
        [{ level: 'warn', msg: RUN_COPY.log.retrying(Math.round(delayMs / 100) / 10) }],
        now,
      ),
    });
    await ledgerStepRetry(tx, tenant, run, step, {
      error,
      retryAt: retryAt.toISOString(),
      delayMs,
    });
    await scheduleAdvance(tx, run.id, deps, retryAt);
    getMeter('@weir/engine').createCounter('weir_step_retries_total').add(1, { type: node.type });
    return 'retrying';
  }
  return failStepAndRun(
    tx,
    tenant,
    run,
    node,
    step,
    {
      error,
      attempts: seriesAttempt,
      input: outcome.input,
      logs,
    },
    deps,
  );
}

/** Second transaction: persist the outcome unless the run or the attempt moved on meanwhile. */
async function persist(
  planned: Plan,
  outcome: StepOutcome,
  deps: EngineDeps,
): Promise<AdvanceResult> {
  return withTenant(planned.tenant, async (tx) => {
    const run = await lockRun(tx, planned.run.id, { skipLocked: false });
    if (run?.status !== 'running') return 'discarded'; // cancelled or timed out meanwhile
    const step = await findStep(tx, run.id, planned.node.id);
    if (
      step?.status !== 'running' ||
      step.attempt !== planned.step.attempt ||
      step.leaseUntil !== planned.step.leaseUntil
    ) {
      return 'discarded'; // another worker took the attempt over after the lease ran out
    }
    const current: Plan = { ...planned, run, step };
    if (outcome.kind === 'completed') {
      const port = outcome.port ?? 'out';
      let problem: string | null = null;
      if (!isPortOf(planned.node.type, port)) {
        problem = `A ${planned.node.type} step has no ${port} output.`;
      } else {
        try {
          outputHash(outcome.output);
        } catch {
          problem = 'The step returned a value that cannot be stored.';
        }
      }
      if (problem) {
        return retryOrFail(
          tx,
          current,
          step,
          {
            kind: 'failed',
            error: problem,
            retryable: false,
            // The model was called: its usage still counts (D-125).
            ...(outcome.agent ? { agent: outcome.agent } : {}),
            ...(outcome.agentName ? { agentName: outcome.agentName } : {}),
            ...(outcome.usage ? { usage: outcome.usage } : {}),
          },
          deps,
        );
      }
      // D-278: a Hand off step's request is applied here, with the step's completion.
      const output =
        planned.node.type === 'handoff'
          ? await applyHandoffStep(
              tx,
              planned.tenant,
              { run, stepId: step.id, output: outcome.output, now: deps.clock.now() },
              deps,
            )
          : outcome.output;
      return completeStep(
        tx,
        planned.tenant,
        run,
        planned.definition,
        planned.node,
        step,
        {
          output,
          port,
          ...(outcome.input !== undefined ? { input: outcome.input } : {}),
          ...(outcome.logs ? { logs: outcome.logs } : {}),
          ...(outcome.agent ? { agent: outcome.agent } : {}),
          ...(outcome.agentName ? { agentName: outcome.agentName } : {}),
          ...(outcome.usage ? { usage: outcome.usage } : {}),
        },
        deps,
      );
    }
    if (outcome.kind === 'waiting') {
      const now = deps.clock.now();
      await updateStep(tx, step.id, {
        status: 'waiting',
        leaseUntil: null,
        ...(outcome.input !== undefined ? { input: outcome.input } : {}),
        logs: appendLogs(
          step.logs,
          [...(outcome.logs ?? []), { level: 'info', msg: clip(outcome.reason) }],
          now,
        ),
      });
      await updateRun(tx, run.id, {
        status: 'waiting',
        waitFor: {
          kind: outcome.until ?? 'step',
          nodeId: planned.node.id,
          stepId: step.id,
          since: now.toISOString(),
        },
      });
      const seen = planned.context.call?.children;
      if (outcome.until === 'children' && seen) {
        // D-246: a child that finished while the step ran found it busy; look again now.
        const { node } = planned;
        const anyNew = node.type === 'subflow' && node.cfg.mode === 'detach';
        if (await childrenChangedSince(tx, step.id, seen, { anyNew })) {
          await scheduleAdvance(tx, run.id, deps);
        }
      }
      await notifyRun(tx, run.workspaceId, run.id);
      return 'parked';
    }
    return retryOrFail(tx, current, step, outcome, deps);
  });
}

/**
 * Handles a `run.advance` job: moves run `runId` by one node (SPEC §3.4). Throws only for
 * infrastructure errors (database unreachable), which pg-boss retries with backoff (§7.3).
 */
export async function advance(runId: RunId, deps: EngineDeps): Promise<AdvanceResult> {
  return span('engine.run.advance', { runId }, async (active) => {
    const planned = await plan(runId, deps);
    if (planned.kind === 'locked') {
      // A short transaction (admission, timeout, a run action) holds the row. Try again shortly
      // rather than wait on it, so no wake-up is lost.
      const at = new Date(deps.clock.now().getTime() + BUSY_RETRY_MS);
      await withRunTenant(runId, (tx) => scheduleAdvance(tx, runId, deps, at));
      active.setAttribute('weir.advance', 'busy');
      return 'busy';
    }
    if (planned.kind !== 'execute') {
      active.setAttribute('weir.advance', planned.kind);
      return planned.kind;
    }
    const outcome = await execute(planned, deps);
    const result = await persist(planned, outcome, deps);
    active.setAttribute('weir.advance', result);
    return result;
  });
}

/** A step a waiting run is parked at, completed from outside (Phase 4 approvals and waits). */
export interface ResumeInput {
  runId: RunId;
  stepId: StepId;
  output: unknown;
  /** `approved | rejected` for approvals; `out` otherwise. */
  port?: EdgePort;
  logs?: readonly StepLogInput[];
}

/**
 * Completes the step a waiting run is parked at and moves the run on, inside the caller's
 * transaction (T4.1 `decide()`, T4.3 wait matching). The caller's tenant context must include the
 * run's workspace. Returns false when the run is not waiting at that step (already resumed,
 * cancelled or timed out), so the first decision wins.
 */
export async function resumeWaitingStep(
  tx: Tx,
  tenant: TenantCtx,
  input: ResumeInput,
  deps: EngineDeps,
): Promise<boolean> {
  const run = await lockRun(tx, input.runId, { skipLocked: false });
  if (run?.status !== 'waiting') return false;
  const parsed = flowDefinitionSchema.safeParse(run.snapshot);
  if (!parsed.success) return false;
  const node = run.cursor ? nodeById(parsed.data, run.cursor) : undefined;
  const step = node ? await findStep(tx, run.id, node.id) : null;
  if (!node || !step || step.id !== input.stepId || step.status !== 'waiting') return false;
  const port = input.port ?? 'out';
  if (!isPortOf(node.type, port)) return false;
  await updateRun(tx, run.id, { status: 'running', waitFor: null });
  run.status = 'running';
  await completeStep(
    tx,
    tenant,
    run,
    parsed.data,
    node,
    step,
    {
      output: input.output,
      port,
      logs: [{ level: 'info', msg: RUN_COPY.log.resumed }, ...(input.logs ?? [])],
    },
    deps,
  );
  return true;
}
