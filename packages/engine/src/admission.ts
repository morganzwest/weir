// `run.start` (SPEC §7.3, FR-74, FR-76, FR-77, D-103, D-104): moves queued runs of a flow to
// `running`, oldest first, while the flow has free concurrency slots. A run that leaves the queue
// for the first time gets its start time and the `run.started` entry; every admitted run gets a
// fresh deadline (`run.timeout` job) and a `run.advance` job.
//
// Admission for one flow is serialised with a transaction-level advisory lock, taken before any
// run row is locked, so two workers never admit past the limit and never deadlock. Queued rows
// held by another transaction (a cancel in progress) are skipped rather than waited for.
// Test runs (FR-67) neither wait for nor take a slot: they start at once.

import type { RunId, TenantCtx, Tx } from '@weir/db';
import { schema } from '@weir/db';
import { flowDefinitionSchema, IN_FLIGHT_RUN_STATUSES, QUEUE_NAMES, RUN_COPY } from '@weir/schemas';
import { getMeter, span } from '@weir/telemetry';
import { and, asc, count, eq, inArray, sql } from 'drizzle-orm';
import { finishRun, scheduleAdvance } from './lifecycle';
import { ledgerRunStarted } from './run-ledger';
import { loadEvent, queueOf, type RunRow, readRun, updateRun, withRunTenant } from './store';
import type { EngineDeps } from './types';

const { runs } = schema;

export interface AdmissionResult {
  /** Runs this call moved to `running`, oldest first. */
  started: RunId[];
}

/** Starts one queued run: running, start time and ledger on first start, deadline, jobs. */
async function admit(
  tx: Tx,
  tenant: TenantCtx,
  run: RunRow,
  deps: Pick<EngineDeps, 'clock' | 'queue'>,
): Promise<boolean> {
  const parsed = flowDefinitionSchema.safeParse(run.snapshot);
  const now = deps.clock.now();
  const firstStart = run.startedAt === null;
  if (firstStart) {
    await updateRun(tx, run.id, { startedAt: now.toISOString() });
    run.startedAt = now.toISOString();
  }
  if (!parsed.success) {
    // Snapshots are validated at publish (FR-66); one that no longer parses cannot run.
    await updateRun(tx, run.id, { status: 'running' });
    await finishRun(tx, tenant, run, 'failed', RUN_COPY.invalidSnapshot, deps);
    return false;
  }
  const deadline = new Date(now.getTime() + parsed.data.settings.timeoutMinutes * 60_000);
  await updateRun(tx, run.id, { status: 'running', deadlineAt: deadline.toISOString() });
  if (firstStart) {
    const event = await loadEvent(tx, run.eventId);
    await ledgerRunStarted(tx, tenant, run, event?.name ?? 'an event', run.replayOf);
  }
  await queueOf(deps).send(tx, QUEUE_NAMES.runTimeout, { runId: run.id }, { startAfter: deadline });
  await scheduleAdvance(tx, run.id, deps);
  return true;
}

/** Concurrency limit of a queued run's pinned definition (FR-76). */
function limitOf(run: RunRow): number {
  const parsed = flowDefinitionSchema.safeParse(run.snapshot);
  return parsed.success ? parsed.data.settings.concurrency : 1;
}

/**
 * Handles a `run.start` job for `runId`: admits queued runs of that run's flow in FIFO order up to
 * the flow's concurrency (the limit of each candidate's own pinned version), or `runId` alone when
 * it is a test run.
 */
export async function startQueuedRuns(
  runId: RunId,
  deps: Pick<EngineDeps, 'clock' | 'queue'>,
): Promise<AdmissionResult> {
  return span('engine.run.start', { runId }, async () => {
    const result = await withRunTenant(runId, async (tx, tenant) => {
      const started: RunId[] = [];
      const target = await readRun(tx, runId);
      if (target?.status !== 'queued') return started;

      if (target.test) {
        const [locked] = await tx
          .select({ id: runs.id })
          .from(runs)
          .where(and(eq(runs.id, runId), eq(runs.status, 'queued')))
          .for('update', { skipLocked: true });
        if (locked && (await admit(tx, tenant, target, deps))) started.push(runId);
        return started;
      }

      // FR-76: one admitter per flow at a time; taken before any row lock (no deadlock).
      await tx.execute(
        sql`select pg_advisory_xact_lock(hashtext(${`flow-admission:${target.flowId}`}))`,
      );
      const [inFlight] = await tx
        .select({ n: count() })
        .from(runs)
        .where(
          and(
            eq(runs.flowId, target.flowId),
            eq(runs.test, false),
            inArray(runs.status, [...IN_FLIGHT_RUN_STATUSES]),
          ),
        );
      let active = inFlight?.n ?? 0;
      const queued = await tx
        .select({ id: runs.id })
        .from(runs)
        .where(and(eq(runs.flowId, target.flowId), eq(runs.status, 'queued'), eq(runs.test, false)))
        .orderBy(asc(runs.createdAt), asc(runs.id))
        .limit(1_000)
        .for('update', { skipLocked: true });
      for (const { id } of queued) {
        const candidate = await readRun(tx, id);
        if (!candidate) continue;
        if (active >= limitOf(candidate)) break; // strict FIFO: later runs wait behind it
        if (await admit(tx, tenant, candidate, deps)) {
          started.push(id);
          active += 1;
        }
      }
      return started;
    });
    const started = result?.value ?? [];
    if (started.length > 0) {
      getMeter('@weir/engine').createCounter('weir_runs_started_total').add(started.length);
    }
    return { started };
  });
}
