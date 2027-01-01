// Steps (SPEC §6.4, §10 `steps`, FR-71, FR-72, FR-75; D-99, D-104): the checkpoint of one node in a
// run. One row per (run, node): flows have no cycles (D-10), so a node runs at most once per run;
// retries update the row in place (`attempt`), and a manual retry from the failed step starts a new
// retry series on the same row (`first_attempt`). Row level security, grants and the updated_at
// trigger are hand-written in the migration (migrations/0007_*.sql).
//
// Only the engine (packages/engine) and the run actions in packages/core write steps; step handlers
// never touch the database (CLAUDE.md golden rule 4). `input`, `output`, `agent` and `logs` are
// parsed with the zod schemas of packages/schemas/src/flow-step.ts at the service boundary.

import { sql } from 'drizzle-orm';
import {
  boolean,
  check,
  foreignKey,
  index,
  integer,
  jsonb,
  pgTable,
  text,
  unique,
} from 'drizzle-orm/pg-core';
import type { OrgId, RunId, StepId, WorkspaceId } from '../ids';
import { typeIdCheck as idCheck, isoTimestamp, timestamps } from './columns';
import { organisations } from './core';
import { runs } from './runs';

/** SPEC §6.4 step statuses. */
export const STEP_STATUS_VALUES = [
  'running',
  'retrying',
  'waiting',
  'completed',
  'failed',
  'skipped',
] as const;
export type StepStatusValue = (typeof STEP_STATUS_VALUES)[number];

/** SPEC FR-61 node types (packages/schemas `NODE_TYPES`). */
const NODE_TYPE_VALUES = [
  'trigger',
  'record',
  'http',
  'message',
  'code',
  'agent',
  'knowledge',
  'condition',
  'delay',
  'wait',
  'approval',
  'emit',
  // T7.10 MCP steps; D-244: Run flow and For each; D-278: hand off.
  'mcp',
  'subflow',
  'foreach',
  'handoff',
  // D-309: Jev decision.
  'jev',
] as const;

/**
 * SPEC FR-61 ports (packages/schemas `EDGE_PORTS`); D-309 adds `yes`, `no`, `other` and the
 * `choice:<option>` ports of a Jev step that routes on a choice.
 */
const PORT_VALUES = ['out', 'true', 'false', 'approved', 'rejected', 'yes', 'no', 'other'] as const;
type PortValue = (typeof PORT_VALUES)[number] | `choice:${string}`;

const list = (values: readonly string[]) => values.map((v) => `'${v}'`).join(', ');

export interface StepLogJson {
  ts: string;
  level: 'debug' | 'info' | 'warn' | 'error';
  msg: string;
}

/** One node of a run (SPEC §6.4). RLS: rows of `app.org_id` in `app.workspace_ids`. */
export const steps = pgTable(
  'steps',
  {
    id: text('id').$type<StepId>().primaryKey(),
    orgId: text('org_id')
      .$type<OrgId>()
      .notNull()
      .references(() => organisations.id, { onDelete: 'restrict' }),
    workspaceId: text('workspace_id').$type<WorkspaceId>().notNull(),
    runId: text('run_id').$type<RunId>().notNull(),
    nodeId: text('node_id').notNull(),
    /** The node name when the step started: the checkpoint key of `steps["…"]` templates. */
    name: text('name').notNull(),
    type: text('type').$type<(typeof NODE_TYPE_VALUES)[number]>().notNull(),
    status: text('status').$type<StepStatusValue>().notNull(),
    /** The attempt running now, or the last one that ran (FR-72). */
    attempt: integer('attempt').notNull().default(1),
    /** First attempt of the current retry series: 1, or the attempt a manual retry started. */
    firstAttempt: integer('first_attempt').notNull().default(1),
    /**
     * The latest attempt whose request may have reached the service without a usable answer (ADR
     * 0007), or null. It counts only from `first_attempt` on: a manual retry sends a new key.
     */
    maybeAppliedAttempt: integer('maybe_applied_attempt'),
    input: jsonb('input').$type<unknown>(),
    /** Handler output; null until the step completes. */
    output: jsonb('output').$type<unknown>(),
    /** The output port the run left through (FR-61), set when the step completes. */
    port: text('port').$type<PortValue>(),
    /** Message of the last failed attempt (D-99), or null. */
    error: text('error'),
    /** FR-75: a manual retry reused this completed step instead of running it again. */
    memoised: boolean('memoised').notNull().default(false),
    /** SPEC §6.4 `agent` (D-99), agent steps only. */
    agent: jsonb('agent').$type<Record<string, unknown>>(),
    logs: jsonb('logs').$type<StepLogJson[]>().notNull().default(sql`'[]'::jsonb`),
    /**
     * While an attempt executes: until when the worker that claimed it owns it (D-104). Another
     * worker re-executes the same attempt (same idempotency key) only after this time.
     */
    leaseUntil: isoTimestamp('lease_until'),
    /** A `retrying` step's next attempt, or when a sleeping delay step wakes (D-104). */
    resumeAt: isoTimestamp('resume_at'),
    startedAt: isoTimestamp('started_at').notNull(),
    endedAt: isoTimestamp('ended_at'),
    ...timestamps(),
  },
  (t) => [
    idCheck('steps_id_check', 'id', 'stp'),
    idCheck('steps_org_id_check', 'org_id', 'org'),
    idCheck('steps_workspace_id_check', 'workspace_id', 'ws'),
    idCheck('steps_run_id_check', 'run_id', 'run'),
    // The run must be in the step's tenant.
    foreignKey({
      name: 'steps_run_fk',
      columns: [t.runId, t.orgId, t.workspaceId],
      foreignColumns: [runs.id, runs.orgId, runs.workspaceId],
    }).onDelete('restrict'),
    unique('steps_run_node_unique').on(t.runId, t.nodeId),
    check('steps_status_check', sql.raw(`"status" in (${list(STEP_STATUS_VALUES)})`)),
    check('steps_type_check', sql.raw(`"type" in (${list(NODE_TYPE_VALUES)})`)),
    check(
      'steps_port_check',
      sql.raw(
        `"port" is null or "port" in (${list(PORT_VALUES)}) or "port" ~ '^choice:[a-z][a-z0-9_]{0,39}$'`,
      ),
    ),
    check('steps_node_id_check', sql`${t.nodeId} ~ '^[A-Za-z0-9_-]{1,64}$'`),
    check('steps_name_check', sql`length(${t.name}) between 1 and 80`),
    check(
      'steps_attempt_check',
      sql`${t.firstAttempt} >= 1 and ${t.attempt} >= ${t.firstAttempt} - 1 and ${t.attempt} >= 1`,
    ),
    check(
      'steps_maybe_applied_attempt_check',
      sql`${t.maybeAppliedAttempt} is null or ${t.maybeAppliedAttempt} between 1 and ${t.attempt}`,
    ),
    check('steps_error_check', sql`${t.error} is null or length(${t.error}) <= 2000`),
    check(
      'steps_logs_check',
      sql`jsonb_typeof(${t.logs}) = 'array' and jsonb_array_length(${t.logs}) <= 500`,
    ),
    check('steps_agent_check', sql`${t.agent} is null or jsonb_typeof(${t.agent}) = 'object'`),
    check('steps_ended_check', sql`${t.endedAt} is null or ${t.endedAt} >= ${t.startedAt}`),
    index('steps_org_id_idx').on(t.orgId),
    index('steps_workspace_idx').on(t.workspaceId, t.createdAt.desc()),
    // Run page timeline: a run's steps in start order.
    index('steps_run_started_idx').on(t.runId, t.startedAt, t.id),
  ],
);
