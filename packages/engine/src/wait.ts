// Wait-for-event helpers of the engine (SPEC FR-73, §7.3 `wait.timeout`; T4.3, D-98, D-134): what
// a wait step waits for, the events that already arrived for it, and its timeout job. The state
// transitions (park, resume, time out) live in `advance.ts` with the other step transitions.
//
// An event "arrived before the wait started" when it is accepted, has the awaited name, the run's
// test flag and the wait's match key, arrived at or after the run's trigger event, was not emitted
// by this run, and did not already resume an earlier wait step of this run. The earliest such event
// wins. The router resumes waits that are already parked (packages/gateway routing/router.ts).

import {
  type CorrelationId,
  type EventId,
  type RunId,
  type StepId,
  schema,
  type Tx,
} from '@weir/db';
import { lockWorkspace } from '@weir/gateway';
import {
  type FlowNodeOf,
  parseDuration,
  QUEUE_NAMES,
  WAIT_COPY,
  WAIT_MATCH_CORRELATION,
  type WaitingForEvent,
  type WaitStepOutput,
  waitDataPath,
  waitingForEventSchema,
  waitKeyFor,
} from '@weir/schemas';
import { and, asc, eq, gte, lte, ne, notInArray, or, sql } from 'drizzle-orm';
import { listSteps, queueOf, type RunRow } from './store';
import type { EngineDeps, RunContext } from './types';

const { events } = schema;

/** The fields of an arrived event a wait step's output keeps (SPEC §6.2 names). */
export interface ArrivedEvent {
  id: string;
  name: string;
  correlationId: string;
  ts: string;
  data: unknown;
}

/** Candidate events read per early check before the match is confirmed in code. */
const ARRIVED_CANDIDATES = 50;

/** What one wait step waits for: the event name, the match and the key an event must offer. */
export type WaitTarget = Pick<WaitingForEvent, 'event' | 'match' | 'key'>;

export type WaitTargetResult =
  | { ok: true; target: WaitTarget; timeoutMs: number }
  | { ok: false; error: string };

/**
 * The wait's target for this run (D-134): `correlationId` waits in the run's correlation; a data
 * path waits for the value the trigger event has at that path. A trigger event without a usable
 * value there, or a timeout that cannot be read, is a configuration error.
 */
export function waitTargetOf(
  node: FlowNodeOf<'wait'>,
  run: Pick<RunRow, 'correlationId'>,
  context: Pick<RunContext, 'event'>,
): WaitTargetResult {
  const timeout = parseDuration(node.cfg.timeout);
  if (!timeout.ok) return { ok: false, error: WAIT_COPY.invalidTimeout };
  const key = waitKeyFor(node.cfg.match, {
    correlationId: run.correlationId,
    data: context.event.data,
  });
  if (key === null) return { ok: false, error: WAIT_COPY.noKey(node.cfg.match) };
  return {
    ok: true,
    target: { event: node.cfg.event, match: node.cfg.match, key },
    timeoutMs: timeout.duration.ms,
  };
}

/** The run's wait-for-event, or null when it is not parked at a valid wait. */
export function waitOf(run: Pick<RunRow, 'waitFor'>): WaitingForEvent | null {
  const parsed = waitingForEventSchema.safeParse(run.waitFor);
  return parsed.success ? parsed.data : null;
}

/** Events that already resumed a wait step of this run: one event resumes one step of a run. */
async function consumedEventIds(tx: Tx, runId: RunId): Promise<EventId[]> {
  const ids: EventId[] = [];
  for (const step of await listSteps(tx, runId)) {
    if (step.type !== 'wait' || step.status !== 'completed') continue;
    const eventId = (step.output as Partial<WaitStepOutput> | null)?.eventId;
    if (typeof eventId === 'string') ids.push(eventId as EventId);
  }
  return ids;
}

/**
 * The earliest accepted event that matches `target` for `run` and arrived no later than `upTo`
 * (D-134), or null. Callers that are about to park hold the workspace's publish lock, so no event
 * can commit between this check and the parking.
 */
export async function findArrivedEvent(
  tx: Tx,
  run: Pick<RunRow, 'id' | 'workspaceId' | 'eventId' | 'createdAt' | 'test'>,
  target: WaitTarget,
  upTo: Date,
): Promise<ArrivedEvent | null> {
  const segments = waitDataPath(target.match);
  const byKey =
    target.match === WAIT_MATCH_CORRELATION
      ? eq(events.correlationId, target.key as CorrelationId)
      : segments
        ? sql`jsonb_extract_path(${events.data}, ${sql.join(
            segments.map((segment) => sql`${String(segment)}::text`),
            sql`, `,
          )}) = ${target.key}::jsonb`
        : undefined;
  if (!byKey) return null;
  const consumed = await consumedEventIds(tx, run.id);
  const rows = await tx
    .select({
      id: events.id,
      name: events.name,
      correlationId: events.correlationId,
      ts: events.ts,
      data: events.data,
    })
    .from(events)
    .where(
      and(
        eq(events.workspaceId, run.workspaceId),
        eq(events.name, target.event),
        eq(events.status, 'accepted'),
        eq(events.test, run.test),
        gte(events.ts, run.createdAt),
        lte(events.ts, upTo.toISOString()),
        ne(events.id, run.eventId),
        or(sql`${events.meta}->>'fromRun' is null`, sql`${events.meta}->>'fromRun' <> ${run.id}`),
        consumed.length > 0 ? notInArray(events.id, consumed) : undefined,
        byKey,
      ),
    )
    .orderBy(asc(events.ts), asc(events.id))
    .limit(ARRIVED_CANDIDATES);
  // SQL narrows; the shared rule decides, so the router and the engine agree on every value.
  return rows.find((row) => waitKeyFor(target.match, row) === target.key) ?? null;
}

/**
 * Serialises with the workspace's publishes (D-77) before a wait checks for arrived events and
 * parks: a publish routes either before (its event is visible to the check) or after (it sees the
 * parked run), never in between.
 */
export async function lockForWait(tx: Tx, run: Pick<RunRow, 'workspaceId'>): Promise<void> {
  await lockWorkspace(tx, run.workspaceId);
}

/** Schedules the wait step's `wait.timeout` job for `until` (one queued job per step). */
export async function scheduleWaitTimeout(
  tx: Tx,
  runId: RunId,
  stepId: StepId,
  until: Date,
  deps: Pick<EngineDeps, 'queue'>,
): Promise<void> {
  await queueOf(deps).schedule(
    tx,
    QUEUE_NAMES.waitTimeout,
    { runId, stepId },
    { singletonKey: stepId, startAfter: until },
  );
}

/** Deletes the wait step's queued `wait.timeout` job (it resumed). */
export async function cancelWaitTimeout(
  tx: Tx,
  stepId: StepId,
  deps: Pick<EngineDeps, 'queue'>,
): Promise<void> {
  await queueOf(deps).cancelQueued(tx, QUEUE_NAMES.waitTimeout, stepId);
}
