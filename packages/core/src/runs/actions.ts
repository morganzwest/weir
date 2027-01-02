// Run actions (SPEC FR-75, build-pages run detail; D-104): cancel, retry from the failed step and
// replay on the latest version. Each needs `runs:operate` (Owner, Admin, Builder), runs in one
// withTenant() transaction with the run row locked, writes a ledger entry with the person as the
// actor, and hands the run to the engine through its `run.start` job (sent in the same transaction,
// NFR-04). The engine's advancer re-checks the run's status after every step, so a step that is
// executing while a run is cancelled has its outcome discarded.

import {
  isId,
  type JobQueue,
  jobQueue,
  newId,
  type RetentionWorkspace,
  type RunId,
  schema,
  type TenantCtx,
  type Tx,
  type WorkspaceId,
  withTenant,
} from '@weir/db';
import { append } from '@weir/ledger';
import {
  ACTIVE_RUN_STATUSES,
  Conflict,
  flowDefinitionSchema,
  isActiveRunStatus,
  NotFound,
  QUEUE_NAMES,
  RUN_COPY,
  RUN_SUMMARY,
  runVersionLabel,
  STEP_LIMITS,
  workspaceChannel,
} from '@weir/schemas';
import { span } from '@weir/telemetry';
import { and, asc, eq, inArray, sql } from 'drizzle-orm';
import { withdrawRunApprovals } from '../approvals/withdraw';
import { assertFlowAccess, type FlowActor } from '../flows/access';

const { flows, runs, steps } = schema;

export interface RunActionDeps {
  /** Defaults to the system clock. */
  now?: () => Date;
  /** Defaults to the pg-boss producer of @weir/db. */
  queue?: JobQueue;
}

export interface RunActionResult {
  runId: RunId;
  /** `cancelled` after a cancel; `queued` after a retry or replay (the engine picks it up). */
  status: 'cancelled' | 'queued';
}

const OPEN_STEP_STATUSES = ['running', 'retrying', 'waiting'] as const;

interface LockedRun {
  id: RunId;
  workspaceId: WorkspaceId;
  flowId: string;
  flowName: string;
  flowVersion: number | null;
  draftRevision: number | null;
  status: string;
  cursor: string | null;
  test: boolean;
  startedAt: string | null;
  correlationId: string;
  eventId: string;
  hop: number;
  tokens: number;
  costMicroPence: number;
  /** D-244: the run that started this one, and whether it waits for it (D-246). */
  parentRunId: RunId | null;
  parentWaits: boolean;
}

function assertRunId(runId: string): asserts runId is RunId {
  if (!isId('run', runId)) throw new NotFound(RUN_COPY.notFound);
}

async function lockRun(tx: Tx, workspaceId: WorkspaceId, runId: RunId): Promise<LockedRun> {
  const [row] = await tx
    .select({
      id: runs.id,
      workspaceId: runs.workspaceId,
      flowId: runs.flowId,
      flowName: flows.name,
      flowVersion: runs.flowVersion,
      draftRevision: runs.draftRevision,
      status: runs.status,
      cursor: runs.cursor,
      test: runs.test,
      startedAt: runs.startedAt,
      correlationId: runs.correlationId,
      eventId: runs.eventId,
      hop: runs.hop,
      tokens: runs.tokens,
      costMicroPence: runs.costMicroPence,
      parentRunId: runs.parentRunId,
      parentWaits: runs.parentWaits,
    })
    .from(runs)
    .innerJoin(flows, eq(flows.id, runs.flowId))
    .where(and(eq(runs.id, runId), eq(runs.workspaceId, workspaceId)))
    .for('update', { of: runs });
  if (!row) throw new NotFound(RUN_COPY.notFound);
  return row;
}

async function notify(tx: Tx, workspaceId: WorkspaceId, runId: RunId): Promise<void> {
  await tx.execute(
    sql`select pg_notify(${workspaceChannel(workspaceId)}, ${JSON.stringify({ t: 'run', id: runId })})`,
  );
}

/** A `run.start` job for the oldest queued run of the flow, so a freed slot is used (FR-76). */
async function admitNext(tx: Tx, flowId: string, queue: JobQueue): Promise<void> {
  const [next] = await tx
    .select({ id: runs.id })
    .from(runs)
    .where(and(eq(runs.flowId, flowId as never), eq(runs.status, 'queued'), eq(runs.test, false)))
    .orderBy(asc(runs.createdAt), asc(runs.id))
    .limit(1);
  if (next)
    await queue.send(tx, QUEUE_NAMES.runStart, { runId: next.id }, { singletonKey: next.id });
}

/**
 * Cancels a queued, running or waiting run (FR-75): its open step fails with "Cancelled by a
 * person", its pending approval is withdrawn (D-28), the run ends `cancelled`, its queued
 * `run.advance` is deleted (D-114), and the next queued run of the flow may start. D-246: the
 * child runs it waits for are cancelled with it, and a parent waiting for it looks again.
 */
export async function cancelRun(
  actor: FlowActor,
  workspaceId: WorkspaceId,
  runId: string,
  deps: RunActionDeps = {},
): Promise<RunActionResult> {
  assertFlowAccess(actor, workspaceId, 'runs:operate');
  assertRunId(runId);
  const { tenant } = actor;
  const now = (deps.now ?? (() => new Date()))();
  const queue = deps.queue ?? jobQueue;
  return span('run.cancel', { orgId: tenant.orgId, workspaceId, runId }, () =>
    withTenant(tenant, async (tx) => {
      const run = await lockRun(tx, workspaceId, runId);
      if (!isActiveRunStatus(run.status)) throw new Conflict(RUN_COPY.alreadyFinished);
      await cancelLocked(tx, tenant, workspaceId, run, now, queue);
      return { runId, status: 'cancelled' as const };
    }),
  );
}

/** Who cancels what was unfinished in a restored backup. */
const RESTORE_ACTOR = { kind: 'system', id: 'restore', label: 'Restore' } as const;

/**
 * After a restore (ADR 0006 section 6): cancels every queued, running or waiting run of a workspace,
 * with "Cancelled after a restore" as the reason, and withdraws their approvals. The engine must be
 * stopped. Each run has its own transaction, so a pass that was cut off can be repeated. Returns how
 * many runs were unfinished.
 */
export async function cancelUnfinishedRuns(
  { orgId, workspaceId }: RetentionWorkspace,
  deps: RunActionDeps = {},
): Promise<number> {
  const tenant: TenantCtx = { orgId, workspaceIds: [workspaceId], actor: RESTORE_ACTOR };
  const now = (deps.now ?? (() => new Date()))();
  const queue = deps.queue ?? jobQueue;
  // Oldest first: a parent is cancelled with the children it waits for.
  const unfinished = await withTenant(tenant, (tx) =>
    tx
      .select({ id: runs.id })
      .from(runs)
      .where(and(eq(runs.workspaceId, workspaceId), inArray(runs.status, [...ACTIVE_RUN_STATUSES])))
      .orderBy(asc(runs.createdAt), asc(runs.id)),
  );
  for (const { id } of unfinished) {
    await withTenant(tenant, async (tx) => {
      const run = await lockRun(tx, workspaceId, id);
      if (!isActiveRunStatus(run.status)) return;
      await cancelLocked(tx, tenant, workspaceId, run, now, queue, { afterRestore: true });
    });
  }
  return unfinished.length;
}

/** Cancels a locked, active run and the active children it waits for (D-246). */
async function cancelLocked(
  tx: Tx,
  tenant: TenantCtx,
  workspaceId: WorkspaceId,
  run: LockedRun,
  now: Date,
  queue: JobQueue,
  options: {
    /** A child cancelled with its parent, which has nothing left to wake. */
    withParent?: boolean;
    /** Every other unfinished run is cancelled too, so there is none to start or wake. */
    afterRestore?: boolean;
  } = {},
): Promise<void> {
  const { withParent = false, afterRestore = false } = options;
  const runId = run.id;
  const error = afterRestore
    ? RUN_COPY.cancelledAfterRestore
    : RUN_COPY.cancelled(tenant.actor.kind);
  const open = await tx
    .select({ id: steps.id, logs: steps.logs })
    .from(steps)
    .where(and(eq(steps.runId, runId), inArray(steps.status, [...OPEN_STEP_STATUSES])));
  for (const step of open) {
    await tx
      .update(steps)
      .set({
        status: 'failed',
        error,
        endedAt: now.toISOString(),
        leaseUntil: null,
        resumeAt: null,
        logs: [
          ...step.logs,
          {
            ts: now.toISOString(),
            level: 'warn' as const,
            msg: afterRestore ? error : RUN_COPY.log.cancelled(tenant.actor.kind),
          },
        ].slice(-STEP_LIMITS.maxLogs),
      })
      .where(eq(steps.id, step.id));
  }
  const endedAt = run.startedAt ? now.toISOString() : null;
  await tx
    .update(runs)
    .set({ status: 'cancelled', error, endedAt, waitFor: null })
    .where(eq(runs.id, runId));
  // FR-75, D-28: a pending approval is withdrawn in the same transaction, before run.cancelled.
  await withdrawRunApprovals(tx, tenant, run, { now, queue });
  const durationMs = run.startedAt ? now.getTime() - Date.parse(run.startedAt) : null;
  await append(tx, tenant, {
    workspaceId,
    type: 'run.cancelled',
    actor: tenant.actor,
    subject: { kind: 'run', id: runId },
    correlationId: run.correlationId as never,
    summary: RUN_SUMMARY.finished(run.flowName, 'cancelled', durationMs),
    payload: {
      flowId: run.flowId,
      version: run.flowVersion,
      previousStatus: run.status,
      durationMs,
      tokens: run.tokens,
      costMicroPence: run.costMicroPence,
      error,
    },
  });
  await notify(tx, workspaceId, runId);
  // A queued wake-up (a delay, a retry backoff, a wait's timeout) must not outlive the run
  // (D-114, D-134). A wait step's `wait.timeout` job is keyed by the step.
  await queue.cancelQueued(tx, QUEUE_NAMES.runAdvance, runId);
  for (const step of open) await queue.cancelQueued(tx, QUEUE_NAMES.waitTimeout, step.id);
  if (!run.test && !afterRestore) await admitNext(tx, run.flowId, queue);
  const children = await tx
    .select({ id: runs.id })
    .from(runs)
    .where(
      and(
        eq(runs.parentRunId, runId),
        eq(runs.parentWaits, true),
        inArray(runs.status, [...ACTIVE_RUN_STATUSES]),
      ),
    )
    .orderBy(asc(runs.createdAt), asc(runs.id));
  for (const child of children) {
    const locked = await lockRun(tx, workspaceId, child.id);
    if (isActiveRunStatus(locked.status)) {
      await cancelLocked(tx, tenant, workspaceId, locked, now, queue, {
        withParent: true,
        afterRestore,
      });
    }
  }
  if (!withParent && !afterRestore && run.parentRunId && run.parentWaits) {
    await queue.schedule(
      tx,
      QUEUE_NAMES.runAdvance,
      { runId: run.parentRunId },
      { singletonKey: run.parentRunId },
    );
  }
}

/**
 * "Retry from failed step" (FR-75): a failed run goes back to the queue with its checkpointed steps
 * memoised (they are not executed again) and its failed step given a fresh set of retries. The run
 * keeps its pinned version; it waits for a free slot like any queued run (FR-76) and gets a new
 * deadline when it starts (FR-77).
 */
export async function retryRun(
  actor: FlowActor,
  workspaceId: WorkspaceId,
  runId: string,
  deps: RunActionDeps = {},
): Promise<RunActionResult> {
  assertFlowAccess(actor, workspaceId, 'runs:operate');
  assertRunId(runId);
  const { tenant } = actor;
  const now = (deps.now ?? (() => new Date()))();
  const queue = deps.queue ?? jobQueue;
  return span('run.retry', { orgId: tenant.orgId, workspaceId, runId }, () =>
    withTenant(tenant, async (tx) => {
      const run = await lockRun(tx, workspaceId, runId);
      if (run.status !== 'failed') throw new Conflict(RUN_COPY.retryNotFailed);
      const [failed] = run.cursor
        ? await tx
            .select({
              id: steps.id,
              name: steps.name,
              nodeId: steps.nodeId,
              attempt: steps.attempt,
              logs: steps.logs,
            })
            .from(steps)
            .where(
              and(eq(steps.runId, runId), eq(steps.nodeId, run.cursor), eq(steps.status, 'failed')),
            )
        : [];
      if (!failed) throw new Conflict(RUN_COPY.retryNoFailedStep);

      const memoised = await tx
        .update(steps)
        .set({ memoised: true })
        .where(and(eq(steps.runId, runId), eq(steps.status, 'completed')))
        .returning({ id: steps.id });
      await tx
        .update(steps)
        .set({
          status: 'retrying',
          firstAttempt: failed.attempt + 1,
          resumeAt: now.toISOString(),
          endedAt: null,
          leaseUntil: null,
          logs: [
            ...failed.logs,
            {
              ts: now.toISOString(),
              level: 'info' as const,
              msg: RUN_COPY.log.manualRetry(tenant.actor.kind, memoised.length),
            },
          ].slice(-STEP_LIMITS.maxLogs),
        })
        .where(eq(steps.id, failed.id));
      await tx
        .update(runs)
        .set({
          status: 'queued',
          error: null,
          endedAt: null,
          waitFor: null,
          resumes: sql`${runs.resumes} + 1`,
        })
        .where(eq(runs.id, runId));
      await append(tx, tenant, {
        workspaceId,
        type: 'run.resumed',
        actor: tenant.actor,
        subject: { kind: 'run', id: runId },
        correlationId: run.correlationId as never,
        summary: RUN_SUMMARY.resumed(run.flowName, failed.name),
        payload: {
          flowId: run.flowId,
          version: run.flowVersion,
          nodeId: failed.nodeId,
          stepId: failed.id,
          attempt: failed.attempt + 1,
          memoised: memoised.length,
          manual: true,
        },
      });
      await notify(tx, workspaceId, runId);
      await queue.send(tx, QUEUE_NAMES.runStart, { runId }, { singletonKey: runId });
      return { runId, status: 'queued' };
    }),
  );
}

/**
 * "Replay on latest version" (FR-75): a new run of the same flow for the same trigger event, pinned
 * to the flow's current published version. The original must have finished. Test runs replay as
 * test runs. The new run is queued like any other (FR-76) and records which run it replays.
 */
export async function replayRun(
  actor: FlowActor,
  workspaceId: WorkspaceId,
  runId: string,
  deps: RunActionDeps = {},
): Promise<RunActionResult> {
  assertFlowAccess(actor, workspaceId, 'runs:operate');
  assertRunId(runId);
  const { tenant } = actor;
  const now = (deps.now ?? (() => new Date()))();
  const queue = deps.queue ?? jobQueue;
  return span('run.replay', { orgId: tenant.orgId, workspaceId, runId }, () =>
    withTenant(tenant, async (tx) => {
      const original = await lockRun(tx, workspaceId, runId);
      if (isActiveRunStatus(original.status)) throw new Conflict(RUN_COPY.replayActive);
      const [flow] = await tx
        .select({ currentVersion: flows.currentVersion, deletedAt: flows.deletedAt })
        .from(flows)
        .where(eq(flows.id, original.flowId as never));
      if (!flow || flow.deletedAt !== null) throw new Conflict(RUN_COPY.replayDeleted);
      if (flow.currentVersion === null) throw new Conflict(RUN_COPY.replayUnpublished);
      const [version] = await tx
        .select({ definition: schema.flowVersions.definition })
        .from(schema.flowVersions)
        .where(
          and(
            eq(schema.flowVersions.flowId, original.flowId as never),
            eq(schema.flowVersions.version, flow.currentVersion),
          ),
        );
      const parsed = flowDefinitionSchema.safeParse(version?.definition);
      if (!parsed.success) throw new Conflict(RUN_COPY.invalidSnapshot);
      const trigger = parsed.data.nodes.find((n) => n.type === 'trigger');

      const newRunId = newId('run');
      await tx.insert(runs).values({
        id: newRunId,
        orgId: tenant.orgId,
        workspaceId,
        flowId: original.flowId as never,
        flowVersion: flow.currentVersion,
        snapshot: parsed.data as unknown as Record<string, unknown>,
        eventId: original.eventId as never,
        correlationId: original.correlationId as never,
        hop: original.hop,
        status: 'queued',
        cursor: trigger?.id ?? null,
        test: original.test,
        replayOf: runId,
        createdAt: now.toISOString(),
        updatedAt: now.toISOString(),
      });
      await append(tx, tenant, {
        workspaceId,
        type: 'run.replayed',
        actor: tenant.actor,
        subject: { kind: 'run', id: newRunId },
        correlationId: original.correlationId as never,
        summary: RUN_SUMMARY.replayed(
          original.flowName,
          runVersionLabel(flow.currentVersion, null),
        ),
        payload: {
          flowId: original.flowId,
          version: flow.currentVersion,
          replayOf: runId,
          originalVersion: original.flowVersion,
          eventId: original.eventId,
        },
      });
      await notify(tx, workspaceId, newRunId);
      await queue.send(tx, QUEUE_NAMES.runStart, { runId: newRunId }, { singletonKey: newRunId });
      return { runId: newRunId, status: 'queued' };
    }),
  );
}
