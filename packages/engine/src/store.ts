// Database access of the engine (BUILD_PLAN §3.4, D-104). Every function runs inside a withTenant()
// transaction it is given; nothing here opens connections or decides run behaviour.

import {
  type EventId,
  type FlowId,
  type JobQueue,
  jobQueue,
  type OrgId,
  type RunId,
  runTenant,
  type StepId,
  schema,
  type TenantCtx,
  type Tx,
  type WorkspaceId,
  withTenant,
} from '@weir/db';
import {
  type EdgePort,
  type EventCheck,
  type EventMeta,
  type EventSource,
  STEP_LIMITS,
  type StepLogLevel,
  type StepStatus,
  type WeirEvent,
  workspaceChannel,
} from '@weir/schemas';
import { and, asc, eq, sql } from 'drizzle-orm';
import type { RunInfo, StepLogInput } from './types';

const { events, flows, organisations, policies, runs, steps } = schema;

/** Actor of everything the engine records (FR-90): the flow is named per entry, not here. */
const ENGINE_ACTOR = { kind: 'system', id: 'engine', label: 'Engine' } as const;

/** The tenant context of a run's workspace, for engine work (D-104). */
export function engineTenant(orgId: OrgId, workspaceId: WorkspaceId): TenantCtx {
  return { orgId, workspaceIds: [workspaceId], actor: ENGINE_ACTOR };
}

/** Runs `fn` in a transaction in the tenant of `runId`; null when the run does not exist. */
export async function withRunTenant<T>(
  runId: RunId,
  fn: (tx: Tx, tenant: TenantCtx) => Promise<T>,
): Promise<{ value: T } | null> {
  const tenant = await runTenant(runId);
  if (!tenant) return null;
  const ctx = engineTenant(tenant.orgId, tenant.workspaceId);
  return { value: await withTenant(ctx, (tx) => fn(tx, ctx)) };
}

/** A run row as the engine reads it, with its flow's name. */
export interface RunRow extends RunInfo {
  status: string;
  cursor: string | null;
  snapshot: Record<string, unknown>;
  deadlineAt: string | null;
  endedAt: string | null;
  tokens: number;
  costMicroPence: number;
  resumes: number;
  replayOf: RunId | null;
  createdAt: string;
  /** What a waiting run waits for (D-104), and a decision handed over for it (D-132). */
  waitFor: Record<string, unknown> | null;
  /** D-244: the run whose Run flow or For each step started this one, if any. */
  parentRunId: RunId | null;
  /** D-246: the parent waits for this run, so finishing it wakes the parent. */
  parentWaits: boolean;
}

const runColumns = {
  id: runs.id,
  orgId: runs.orgId,
  workspaceId: runs.workspaceId,
  flowId: runs.flowId,
  flowName: flows.name,
  flowVersion: runs.flowVersion,
  draftRevision: runs.draftRevision,
  eventId: runs.eventId,
  correlationId: runs.correlationId,
  hop: runs.hop,
  test: runs.test,
  startedAt: runs.startedAt,
  status: runs.status,
  cursor: runs.cursor,
  snapshot: runs.snapshot,
  deadlineAt: runs.deadlineAt,
  endedAt: runs.endedAt,
  tokens: runs.tokens,
  costMicroPence: runs.costMicroPence,
  resumes: runs.resumes,
  replayOf: runs.replayOf,
  createdAt: runs.createdAt,
  waitFor: runs.waitFor,
  parentRunId: runs.parentRunId,
  parentWaits: runs.parentWaits,
};

/**
 * Locks run `runId` (FOR UPDATE). `skipLocked` returns null instead of waiting when another
 * transaction holds the row (SPEC §7.3 advancement), so a worker never blocks on a busy run.
 */
export async function lockRun(
  tx: Tx,
  runId: RunId,
  options: { skipLocked: boolean },
): Promise<RunRow | null> {
  const [row] = await tx
    .select(runColumns)
    .from(runs)
    .innerJoin(flows, eq(flows.id, runs.flowId))
    .where(eq(runs.id, runId))
    .for('update', { of: runs, ...(options.skipLocked ? { skipLocked: true } : {}) });
  return (row as RunRow | undefined) ?? null;
}

/** Reads run `runId` without locking it. */
export async function readRun(tx: Tx, runId: RunId): Promise<RunRow | null> {
  const [row] = await tx
    .select(runColumns)
    .from(runs)
    .innerJoin(flows, eq(flows.id, runs.flowId))
    .where(eq(runs.id, runId));
  return (row as RunRow | undefined) ?? null;
}

export type RunPatch = Partial<
  Pick<
    typeof runs.$inferInsert,
    | 'status'
    | 'cursor'
    | 'waitFor'
    | 'error'
    | 'startedAt'
    | 'endedAt'
    | 'deadlineAt'
    | 'tokens'
    | 'costMicroPence'
  >
>;

export async function updateRun(tx: Tx, runId: RunId, patch: RunPatch): Promise<void> {
  await tx.update(runs).set(patch).where(eq(runs.id, runId));
}

/** Adds an agent step's usage to the run (D-99: integer micro-pence). */
export async function addRunUsage(
  tx: Tx,
  runId: RunId,
  tokens: number,
  costMicroPence: number,
): Promise<void> {
  if (tokens === 0 && costMicroPence === 0) return;
  await tx
    .update(runs)
    .set({
      tokens: sql`${runs.tokens} + ${tokens}`,
      costMicroPence: sql`${runs.costMicroPence} + ${costMicroPence}`,
    })
    .where(eq(runs.id, runId));
}

/** The workspace's run token budget (`policies.run_token_budget`, D-26); null without a policy. */
export async function runTokenBudget(tx: Tx, workspaceId: WorkspaceId): Promise<number | null> {
  const [row] = await tx
    .select({ budget: policies.runTokenBudget })
    .from(policies)
    .where(eq(policies.workspaceId, workspaceId));
  return row?.budget ?? null;
}

/** The trigger event of a run, in the SPEC §6.2 shape. */
export async function loadEvent(tx: Tx, eventId: EventId): Promise<WeirEvent | null> {
  const [row] = await tx.select().from(events).where(eq(events.id, eventId));
  if (!row) return null;
  return {
    id: row.id,
    orgId: row.orgId,
    workspaceId: row.workspaceId,
    ts: row.ts,
    name: row.name,
    data: row.data,
    source: row.source as EventSource,
    correlationId: row.correlationId,
    causationId: row.causationId,
    hop: row.hop,
    status: row.status,
    reason: row.reason,
    checks: row.checks as EventCheck[],
    contractId: row.contractId,
    contractVersion: row.contractVersion,
    idempotencyKey: row.idempotencyKey,
    test: row.test,
    meta: row.meta as EventMeta,
  };
}

/** The organisation's time zone (D-11 date-only delay targets). */
export async function orgTimeZone(tx: Tx, orgId: OrgId): Promise<string> {
  const [row] = await tx
    .select({ timeZone: organisations.timeZone })
    .from(organisations)
    .where(eq(organisations.id, orgId));
  return row?.timeZone ?? 'Europe/London';
}

/** A stored step log line (D-99). */
interface StepLog {
  ts: string;
  level: StepLogLevel;
  msg: string;
}

/** A step row as the engine uses it. */
export interface StepRow {
  id: StepId;
  runId: RunId;
  nodeId: string;
  name: string;
  type: string;
  status: StepStatus;
  attempt: number;
  firstAttempt: number;
  /** The latest attempt whose request may have reached the service (ADR 0007), or null. */
  maybeAppliedAttempt: number | null;
  output: unknown;
  port: EdgePort | null;
  error: string | null;
  memoised: boolean;
  /** SPEC §6.4 `agent` as stored (agent steps), else null. */
  agent: unknown;
  logs: StepLog[];
  leaseUntil: string | null;
  resumeAt: string | null;
  startedAt: string;
  endedAt: string | null;
}

const stepColumns = {
  id: steps.id,
  runId: steps.runId,
  nodeId: steps.nodeId,
  name: steps.name,
  type: steps.type,
  status: steps.status,
  attempt: steps.attempt,
  firstAttempt: steps.firstAttempt,
  maybeAppliedAttempt: steps.maybeAppliedAttempt,
  output: steps.output,
  port: steps.port,
  error: steps.error,
  memoised: steps.memoised,
  agent: steps.agent,
  logs: steps.logs,
  leaseUntil: steps.leaseUntil,
  resumeAt: steps.resumeAt,
  startedAt: steps.startedAt,
  endedAt: steps.endedAt,
};

/** The step of `nodeId` in run `runId`, if it started. */
export async function findStep(tx: Tx, runId: RunId, nodeId: string): Promise<StepRow | null> {
  const [row] = await tx
    .select(stepColumns)
    .from(steps)
    .where(and(eq(steps.runId, runId), eq(steps.nodeId, nodeId)));
  return (row as StepRow | undefined) ?? null;
}

/** Every step of a run, in start order. */
export async function listSteps(tx: Tx, runId: RunId): Promise<StepRow[]> {
  const rows = await tx
    .select(stepColumns)
    .from(steps)
    .where(eq(steps.runId, runId))
    .orderBy(asc(steps.startedAt), asc(steps.id));
  return rows as StepRow[];
}

/** Clips a log message or error to the D-99 limits. */
export function clip(text: string, max: number = STEP_LIMITS.logMessageMax): string {
  return text.length <= max ? text : `${text.slice(0, max - 1)}…`;
}

/** Appends log lines, keeping the newest D-99 maximum. */
export function appendLogs(
  existing: StepRow['logs'],
  lines: readonly StepLogInput[],
  at: Date,
): StepRow['logs'] {
  const ts = at.toISOString();
  const added = lines.map((line) => ({ ts, level: line.level, msg: clip(line.msg) }));
  return [...existing, ...added].slice(-STEP_LIMITS.maxLogs);
}

export interface NewStep {
  id: StepId;
  orgId: OrgId;
  workspaceId: WorkspaceId;
  runId: RunId;
  nodeId: string;
  name: string;
  type: StepRow['type'];
  status: StepStatus;
  startedAt: string;
  leaseUntil: string | null;
  logs: StepRow['logs'];
}

export async function insertStep(tx: Tx, step: NewStep): Promise<StepRow> {
  const [row] = await tx
    .insert(steps)
    .values({ ...step, type: step.type as (typeof steps.$inferInsert)['type'] })
    .returning(stepColumns);
  if (!row) throw new Error('The step insert returned no row.');
  return row as StepRow;
}

export type StepPatch = Partial<
  Pick<
    typeof steps.$inferInsert,
    | 'status'
    | 'attempt'
    | 'firstAttempt'
    | 'maybeAppliedAttempt'
    | 'input'
    | 'output'
    | 'port'
    | 'error'
    | 'memoised'
    | 'agent'
    | 'logs'
    | 'leaseUntil'
    | 'resumeAt'
    | 'endedAt'
  >
>;

export async function updateStep(tx: Tx, stepId: StepId, patch: StepPatch): Promise<void> {
  await tx.update(steps).set(patch).where(eq(steps.id, stepId));
}

/** Wakes live subscribers of the workspace (SPEC §7.2 step 8, D-90): IDs only. */
export async function notifyRun(tx: Tx, workspaceId: WorkspaceId, runId: RunId): Promise<void> {
  await tx.execute(
    sql`select pg_notify(${workspaceChannel(workspaceId)}, ${JSON.stringify({ t: 'run', id: runId })})`,
  );
}

/** The oldest queued, non-test run of a flow (FR-76 FIFO), if any. */
export async function oldestQueuedRun(tx: Tx, flowId: FlowId): Promise<RunId | null> {
  const [row] = await tx
    .select({ id: runs.id })
    .from(runs)
    .where(and(eq(runs.flowId, flowId), eq(runs.status, 'queued'), eq(runs.test, false)))
    .orderBy(asc(runs.createdAt), asc(runs.id))
    .limit(1);
  return row?.id ?? null;
}

/** The job producer of `deps`, or the process's pg-boss producer. */
export function queueOf(deps: { queue?: JobQueue }): JobQueue {
  return deps.queue ?? jobQueue;
}
