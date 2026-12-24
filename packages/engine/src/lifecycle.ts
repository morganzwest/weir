// Run state transitions shared by the advancer, admission and the timeout job (SPEC FR-70..77,
// §7.3, BUILD_PLAN §3.4 `moveOn` and `finish`, D-10, D-104). Each function runs inside the caller's
// transaction, on a run row the caller has locked.

import {
  defaultNotifier,
  type RunId,
  type StepId,
  schema,
  type TenantCtx,
  type Tx,
} from '@weir/db';
import {
  ACTIVE_RUN_STATUSES,
  CALL_COPY,
  type EdgePort,
  type FinalRunStatus,
  type FlowDefinition,
  type FlowNode,
  LOOP_DETECTED_MESSAGE,
  nextNode,
  QUEUE_NAMES,
  STEP_LIMITS,
} from '@weir/schemas';
import { getMeter } from '@weir/telemetry';
import { and, asc, eq, inArray } from 'drizzle-orm';
import { withdrawRunApprovals } from './approvals';
import { handOffFailedRun } from './handoff';
import { ledgerRunFinished } from './run-ledger';
import {
  appendLogs,
  clip,
  listSteps,
  lockRun,
  oldestQueuedRun,
  queueOf,
  type RunRow,
  updateRun,
  updateStep,
} from './store';
import type { EngineDeps } from './types';
import { cancelWaitTimeout, waitOf } from './wait';

/**
 * Queues `run.advance` for the run, now or at `at` (D-104). A run has at most one queued advance
 * (the queue's `short` policy), so the earliest wake-up wins: an earlier or immediate schedule
 * moves a queued later one (a delay, a backoff, a lease re-check) forward, and a later schedule
 * leaves an earlier one alone (D-114). The advancer re-checks the run, so an early wake-up only
 * goes back to sleep.
 */
export async function scheduleAdvance(
  tx: Tx,
  runId: RunId,
  deps: Pick<EngineDeps, 'queue'>,
  at?: Date,
): Promise<void> {
  await queueOf(deps).schedule(
    tx,
    QUEUE_NAMES.runAdvance,
    { runId },
    { singletonKey: runId, ...(at ? { startAfter: at } : {}) },
  );
}

/** Deletes the run's queued `run.advance` jobs: a finished run has nothing left to wake (D-114). */
async function cancelAdvance(tx: Tx, runId: RunId, deps: Pick<EngineDeps, 'queue'>) {
  await queueOf(deps).cancelQueued(tx, QUEUE_NAMES.runAdvance, runId);
}

/**
 * Lets the next queued run of the flow start (FR-76): a `run.start` job for the oldest queued
 * run; the job admits as many queued runs, oldest first, as the flow has free slots.
 */
async function admitNext(
  tx: Tx,
  run: Pick<RunRow, 'flowId' | 'test'>,
  deps: Pick<EngineDeps, 'queue'>,
): Promise<void> {
  if (run.test) return;
  const next = await oldestQueuedRun(tx, run.flowId);
  if (next)
    await queueOf(deps).send(tx, QUEUE_NAMES.runStart, { runId: next }, { singletonKey: next });
}

/**
 * D-246: the child runs `run` waits for and that are still active end with it (cancelled), each
 * through {@link stopRun}, so their own children, approvals and waits go too. Children a step
 * started without waiting (detached) keep running.
 */
async function stopWaitedChildren(
  tx: Tx,
  tenant: TenantCtx,
  run: RunRow,
  deps: Pick<EngineDeps, 'clock' | 'queue' | 'notifier'>,
): Promise<void> {
  const { runs } = schema;
  const children = await tx
    .select({ id: runs.id })
    .from(runs)
    .where(
      and(
        eq(runs.parentRunId, run.id),
        eq(runs.parentWaits, true),
        inArray(runs.status, [...ACTIVE_RUN_STATUSES]),
      ),
    )
    .orderBy(asc(runs.createdAt), asc(runs.id));
  for (const { id } of children) {
    const child = await lockRun(tx, id, { skipLocked: false });
    if (!child || !(ACTIVE_RUN_STATUSES as readonly string[]).includes(child.status)) continue;
    await stopRun(tx, tenant, child, 'cancelled', CALL_COPY.step.parentEnded, deps);
  }
}

/**
 * Ends a run (SPEC §3.4 `finish`): final status, end time and error, the `run.<status>` ledger
 * entry, its queued `run.advance` jobs deleted, its pending approvals withdrawn (D-132), its wait
 * timeout job deleted (D-134), and the next queued run of the flow admitted. A run that never started (cancelled while queued) keeps
 * null start and end times.
 */
export async function finishRun(
  tx: Tx,
  tenant: TenantCtx,
  run: RunRow,
  status: FinalRunStatus,
  error: string | null,
  deps: Pick<EngineDeps, 'clock' | 'queue' | 'notifier'>,
): Promise<void> {
  const now = deps.clock.now();
  const endedAt = run.startedAt ? now.toISOString() : null;
  const storedError = error === null ? null : clip(error, STEP_LIMITS.errorMax);
  await updateRun(tx, run.id, {
    status,
    endedAt,
    error: storedError,
    waitFor: null,
  });
  // A run that ends while parked at an approval (a timeout) leaves nothing to decide (D-132).
  await withdrawRunApprovals(tx, tenant, run, status, deps);
  // One that ends while parked at a wait leaves no timeout job behind (D-114, D-134).
  const wait = waitOf(run);
  if (wait) await cancelWaitTimeout(tx, wait.stepId as StepId, deps);
  const steps = await listSteps(tx, run.id);
  await ledgerRunFinished(tx, tenant, run, status, {
    durationMs: run.startedAt ? now.getTime() - Date.parse(run.startedAt) : null,
    steps: steps.length,
    error: storedError,
  });
  getMeter('@weir/engine').createCounter('weir_runs_finished_total').add(1, { status });
  // D-246: children it waited for end with it; a parent waiting for it looks again.
  await stopWaitedChildren(tx, tenant, run, deps);
  if (run.parentRunId && run.parentWaits) await scheduleAdvance(tx, run.parentRunId, deps);
  // FR-122, D-133: owners, admins and builders hear about a failed run (never a test run, D-32).
  if (status === 'failed') {
    await (deps.notifier ?? defaultNotifier).notify(tx, tenant, {
      workspaceId: run.workspaceId,
      now,
      notice: {
        kind: 'run_failed',
        runId: run.id,
        flowName: run.flowName,
        error: storedError ?? '',
        test: run.test,
      },
    });
    // D-278: "Hand off when a run fails".
    await handOffFailedRun(tx, tenant, { run, error: storedError ?? '', now }, deps);
  }
  await cancelAdvance(tx, run.id, deps);
  await admitNext(tx, run, deps);
}

/**
 * Fails the run's current unfinished step (if any) with `error` and a log line, then finishes the
 * run as failed or cancelled with the same error (FR-75 cancel, FR-77 timeout).
 */
export async function stopRun(
  tx: Tx,
  tenant: TenantCtx,
  run: RunRow,
  status: 'failed' | 'cancelled',
  error: string,
  deps: Pick<EngineDeps, 'clock' | 'queue' | 'notifier'>,
): Promise<void> {
  const now = deps.clock.now();
  const steps = await listSteps(tx, run.id);
  const open = steps.filter((s) => ['running', 'retrying', 'waiting'].includes(s.status));
  for (const step of open) {
    await updateStep(tx, step.id, {
      status: 'failed',
      error: clip(error, STEP_LIMITS.errorMax),
      endedAt: now.toISOString(),
      leaseUntil: null,
      resumeAt: null,
      logs: appendLogs(step.logs, [{ level: 'error', msg: error }], now),
    });
  }
  await finishRun(tx, tenant, run, status, error, deps);
}

export type MoveResult = 'moved' | 'finished';

/**
 * Moves the run past `node` through `port` (SPEC §3.4 `moveOn`, FR-61): the connected node becomes
 * the cursor and a `run.advance` job is sent; no connection ends the run (`rejected` when an
 * approval was rejected with no `rejected` branch, otherwise `completed`); a connection back to a
 * completed node fails the run (D-10).
 */
export async function moveOn(
  tx: Tx,
  tenant: TenantCtx,
  run: RunRow,
  definition: FlowDefinition,
  node: FlowNode,
  port: EdgePort,
  deps: Pick<EngineDeps, 'clock' | 'queue'>,
): Promise<MoveResult> {
  const completed = (await listSteps(tx, run.id))
    .filter((s) => s.status === 'completed')
    .map((s) => s.nodeId);
  const next = nextNode(definition, node.id, port, { completed });
  if (next.kind === 'end') {
    const status = node.type === 'approval' && port === 'rejected' ? 'rejected' : 'completed';
    await finishRun(tx, tenant, run, status, null, deps);
    return 'finished';
  }
  if (next.kind === 'loop') {
    await finishRun(tx, tenant, run, 'failed', LOOP_DETECTED_MESSAGE, deps);
    return 'finished';
  }
  await updateRun(tx, run.id, { cursor: next.node.id });
  await scheduleAdvance(tx, run.id, deps);
  return 'moved';
}
