// Runs (SPEC §10 `runs`, FR-70, FR-74, FR-76, D-15, D-16, D-99) and the router's record of runs it
// did not start (D-15 "Skipped: duplicate of {runId}"; D-103). Row level security, grants and the
// updated_at trigger are hand-written in the migration (migrations/0006_*.sql); see BUILD_PLAN
// §3.1.
//
// - The router (T2.3, @weir/gateway) inserts a run `queued`, pinned to the flow's live version
//   with a snapshot of its definition, in the publish transaction, together with its `run.start`
//   job. The engine (T2.4) moves it on from there; `steps` belong to T2.4.
// - Runs are never deleted (FR-69: runs are retained when their flow is deleted).
//
// `snapshot` is parsed with `flowDefinitionSchema` (@weir/schemas) at the service boundary
// (CONVENTIONS §6).

import { sql } from 'drizzle-orm';
import {
  bigint,
  boolean,
  check,
  foreignKey,
  index,
  integer,
  jsonb,
  pgTable,
  primaryKey,
  text,
  unique,
} from 'drizzle-orm/pg-core';
import type { CorrelationId, EventId, FlowId, OrgId, RunId, StepId, WorkspaceId } from '../ids';
import { typeIdCheck as idCheck, isoTimestamp, timestamps } from './columns';
import { organisations, workspaces } from './core';
import { flows, flowVersions } from './flows';
import { events } from './gateway';

/** SPEC FR-74 run statuses. */
export const RUN_STATUS_VALUES = [
  'queued',
  'running',
  'waiting',
  'completed',
  'failed',
  'rejected',
  'cancelled',
] as const;
export type RunStatusValue = (typeof RUN_STATUS_VALUES)[number];

const HEX_SHA256 = '^[0-9a-f]{64}$';
const statusList = RUN_STATUS_VALUES.map((s) => `'${s}'`).join(', ');

/** Flow runs (FR-70..78). RLS: rows of `app.org_id` in `app.workspace_ids`. */
export const runs = pgTable(
  'runs',
  {
    id: text('id').$type<RunId>().primaryKey(),
    orgId: text('org_id')
      .$type<OrgId>()
      .notNull()
      .references(() => organisations.id, { onDelete: 'restrict' }),
    workspaceId: text('workspace_id').$type<WorkspaceId>().notNull(),
    flowId: text('flow_id').$type<FlowId>().notNull(),
    /** FR-70 pinned version; null only for draft test runs (D-16). */
    flowVersion: integer('flow_version'),
    /** The draft revision a draft test run executes (D-16); null otherwise. */
    draftRevision: integer('draft_revision'),
    /** FR-70: the definition the run executes, copied when the run is created. */
    snapshot: jsonb('snapshot').$type<Record<string, unknown>>().notNull(),
    /** The trigger event (FR-23). */
    eventId: text('event_id')
      .$type<EventId>()
      .notNull()
      .references(() => events.id, { onDelete: 'restrict' }),
    correlationId: text('correlation_id').$type<CorrelationId>().notNull(),
    /** The trigger event's hop; emit steps publish with hop + 1 (T2.7). */
    hop: integer('hop').notNull(),
    status: text('status').$type<RunStatusValue>().notNull().default('queued'),
    /** Node the run is at; the trigger node when it is created. */
    cursor: text('cursor'),
    /** What a waiting run waits for (FR-73), set by the engine. */
    waitFor: jsonb('wait_for').$type<Record<string, unknown>>(),
    /** Model cost in integer micro-pence (D-99), summed from agent steps. */
    costMicroPence: bigint('cost_micro_pence', { mode: 'number' }).notNull().default(0),
    tokens: bigint('tokens', { mode: 'number' }).notNull().default(0),
    /** FR-67, D-32: test traffic. */
    test: boolean('test').notNull().default(false),
    /** FR-75 "Replay on latest version": the run this one replays. */
    replayOf: text('replay_of').$type<RunId>(),
    /** How many times a waiting run was resumed (`run.resumed`). */
    resumes: integer('resumes').notNull().default(0),
    /** Why the run failed (D-99 limits), or null. */
    error: text('error'),
    /**
     * D-15 business idempotency key: sha256_hex of the rendered `settings.idempotency` template
     * (D-103), or null when the flow has none, the event is a replay or test, or a path is missing.
     */
    idempotencyKey: text('idempotency_key'),
    startedAt: isoTimestamp('started_at'),
    endedAt: isoTimestamp('ended_at'),
    /**
     * FR-77: when the run times out; set each time the run leaves `queued` (start, and admission
     * after a manual retry), null while queued (D-104).
     */
    deadlineAt: isoTimestamp('deadline_at'),
    /**
     * D-244: the run whose Run flow or For each step started this one, the step, its attempt and
     * (For each) the item's index; all null for a run nothing called.
     */
    parentRunId: text('parent_run_id').$type<RunId>(),
    parentStepId: text('parent_step_id').$type<StepId>(),
    parentAttempt: integer('parent_attempt'),
    parentItem: integer('parent_item'),
    /** D-246: the parent waits for this run, so finishing it wakes the parent. */
    parentWaits: boolean('parent_waits').notNull().default(false),
    ...timestamps(),
  },
  (t) => [
    idCheck('runs_id_check', 'id', 'run'),
    // Target of the steps' tenant-preserving foreign key (D-104).
    unique('runs_id_tenant_unique').on(t.id, t.orgId, t.workspaceId),
    idCheck('runs_org_id_check', 'org_id', 'org'),
    idCheck('runs_workspace_id_check', 'workspace_id', 'ws'),
    idCheck('runs_flow_id_check', 'flow_id', 'flw'),
    idCheck('runs_event_id_check', 'event_id', 'evt'),
    idCheck('runs_correlation_id_check', 'correlation_id', 'cor'),
    idCheck('runs_replay_of_check', 'replay_of', 'run'),
    foreignKey({
      name: 'runs_workspace_fk',
      columns: [t.workspaceId, t.orgId],
      foreignColumns: [workspaces.id, workspaces.orgId],
    }).onDelete('restrict'),
    // The flow must be in the run's workspace; a pinned version must exist (FR-70).
    foreignKey({
      name: 'runs_flow_fk',
      columns: [t.flowId, t.workspaceId],
      foreignColumns: [flows.id, flows.workspaceId],
    }).onDelete('restrict'),
    foreignKey({
      name: 'runs_flow_version_fk',
      columns: [t.flowId, t.flowVersion],
      foreignColumns: [flowVersions.flowId, flowVersions.version],
    }).onDelete('restrict'),
    foreignKey({
      name: 'runs_replay_of_fk',
      columns: [t.replayOf],
      foreignColumns: [t.id],
    }).onDelete('restrict'),
    // D-244: a child run's parent is in the same tenant.
    foreignKey({
      name: 'runs_parent_run_fk',
      columns: [t.parentRunId, t.orgId, t.workspaceId],
      foreignColumns: [t.id, t.orgId, t.workspaceId],
    }).onDelete('restrict'),
    idCheck('runs_parent_run_id_check', 'parent_run_id', 'run'),
    idCheck('runs_parent_step_id_check', 'parent_step_id', 'stp'),
    check(
      'runs_parent_check',
      sql`(${t.parentRunId} is null and ${t.parentStepId} is null and ${t.parentAttempt} is null and ${t.parentItem} is null and not ${t.parentWaits}) or (${t.parentRunId} is not null and ${t.parentStepId} is not null and ${t.parentAttempt} >= 1 and (${t.parentItem} is null or ${t.parentItem} >= 0))`,
    ),
    check('runs_status_check', sql.raw(`"status" in (${statusList})`)),
    // D-16: only test runs may execute an unpublished draft, and they say which revision.
    check('runs_flow_version_check', sql`${t.flowVersion} is not null or ${t.test}`),
    check(
      'runs_draft_revision_check',
      sql`(${t.draftRevision} is null) or (${t.flowVersion} is null and ${t.draftRevision} >= 1)`,
    ),
    check('runs_snapshot_object_check', sql`jsonb_typeof(${t.snapshot}) = 'object'`),
    check('runs_hop_check', sql`${t.hop} >= 0`),
    check('runs_cursor_check', sql`${t.cursor} is null or length(${t.cursor}) between 1 and 64`),
    check(
      'runs_wait_for_check',
      sql`${t.waitFor} is null or jsonb_typeof(${t.waitFor}) = 'object'`,
    ),
    check(
      'runs_counters_check',
      sql`${t.costMicroPence} >= 0 and ${t.tokens} >= 0 and ${t.resumes} >= 0`,
    ),
    check('runs_error_check', sql`${t.error} is null or length(${t.error}) <= 2000`),
    check(
      'runs_idempotency_key_check',
      sql.raw(`"idempotency_key" is null or "idempotency_key" ~ '${HEX_SHA256}'`),
    ),
    check(
      'runs_ended_check',
      sql`${t.endedAt} is null or (${t.startedAt} is not null and ${t.endedAt} >= ${t.startedAt})`,
    ),
    index('runs_org_id_idx').on(t.orgId),
    // Runs page (T2.8): newest first per workspace, and per flow.
    index('runs_workspace_created_idx').on(t.workspaceId, t.createdAt.desc(), t.id.desc()),
    index('runs_flow_created_idx').on(t.flowId, t.createdAt.desc(), t.id.desc()),
    // Event sheet "What it triggered" and the causation trace.
    index('runs_event_idx').on(t.eventId),
    index('runs_correlation_idx').on(t.workspaceId, t.correlationId),
    // FR-76: the queued runs of a flow, oldest first.
    index('runs_flow_queued_idx')
      .on(t.flowId, t.createdAt, t.id)
      .where(sql`${t.status} = 'queued'`),
    // D-15 duplicate check, inside the idempotency window.
    index('runs_idempotency_idx')
      .on(t.workspaceId, t.flowId, t.idempotencyKey, t.createdAt)
      .where(sql`${t.idempotencyKey} is not null`),
    // T4.3, D-134: waiting runs by awaited event, match and key (the router's lookup).
    index('runs_waiting_event_idx')
      .on(
        t.workspaceId,
        sql`(${t.waitFor}->>'event')`,
        sql`(${t.waitFor}->>'match')`,
        sql`(${t.waitFor}->>'key')`,
      )
      .where(sql`${t.status} = 'waiting'`),
    // Overview (T6.4, D-146): active runs, and runs that finished in the last hour.
    index('runs_active_idx')
      .on(t.workspaceId, t.status)
      .where(sql`${t.status} in ('running', 'waiting')`),
    index('runs_workspace_ended_idx')
      .on(t.workspaceId, t.endedAt)
      .where(sql`${t.endedAt} is not null`),
    // D-244: a step's child runs (the advancer), and a run's children (the run page, cancel).
    index('runs_parent_step_idx')
      .on(t.parentStepId, t.parentAttempt, t.parentItem)
      .where(sql`${t.parentStepId} is not null`),
    index('runs_parent_run_idx').on(t.parentRunId).where(sql`${t.parentRunId} is not null`),
  ],
);

/**
 * Flows the router matched but did not start (D-15, D-103): one row per event and flow. RLS: rows
 * of `app.org_id` in `app.workspace_ids`.
 */
export const routeSkips = pgTable(
  'route_skips',
  {
    eventId: text('event_id')
      .$type<EventId>()
      .notNull()
      .references(() => events.id, { onDelete: 'restrict' }),
    flowId: text('flow_id').$type<FlowId>().notNull(),
    orgId: text('org_id')
      .$type<OrgId>()
      .notNull()
      .references(() => organisations.id, { onDelete: 'restrict' }),
    workspaceId: text('workspace_id').$type<WorkspaceId>().notNull(),
    flowVersion: integer('flow_version').notNull(),
    /** Why no run started. v1: `duplicate` (D-15). */
    reason: text('reason').$type<'duplicate'>().notNull(),
    /** The earlier run with the same idempotency key. */
    duplicateOf: text('duplicate_of')
      .$type<RunId>()
      .notNull()
      .references(() => runs.id, { onDelete: 'restrict' }),
    ...timestamps(),
  },
  (t) => [
    primaryKey({ name: 'route_skips_pkey', columns: [t.eventId, t.flowId] }),
    idCheck('route_skips_event_id_check', 'event_id', 'evt'),
    idCheck('route_skips_flow_id_check', 'flow_id', 'flw'),
    idCheck('route_skips_org_id_check', 'org_id', 'org'),
    idCheck('route_skips_workspace_id_check', 'workspace_id', 'ws'),
    idCheck('route_skips_duplicate_of_check', 'duplicate_of', 'run'),
    foreignKey({
      name: 'route_skips_workspace_fk',
      columns: [t.workspaceId, t.orgId],
      foreignColumns: [workspaces.id, workspaces.orgId],
    }).onDelete('restrict'),
    foreignKey({
      name: 'route_skips_flow_fk',
      columns: [t.flowId, t.workspaceId],
      foreignColumns: [flows.id, flows.workspaceId],
    }).onDelete('restrict'),
    index('route_skips_workspace_idx').on(t.workspaceId, t.createdAt.desc()),
    index('route_skips_org_id_idx').on(t.orgId),
    check('route_skips_reason_check', sql`${t.reason} in ('duplicate')`),
    check('route_skips_flow_version_check', sql`${t.flowVersion} >= 1`),
  ],
);
