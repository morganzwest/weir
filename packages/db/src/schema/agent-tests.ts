// Agent test suites (D-287 to D-290). Row level security, grants and the updated_at triggers are
// hand-written in the migration (migrations/0050_agent_tests.sql).
//
// - `agent_test_suites` holds an agent's suite settings: run after each change (off by default)
//   and the judge (on). One row per agent, created on the first save.
// - `agent_test_cases` are the saved test conversations: a name and a definition
//   (`agentTestCaseInputSchema` without the name). Deleted for real; results keep a copy.
// - `agent_test_runs` are runs of an agent's tests, by hand or after a change, with counts and
//   cost. `agent_version` names the agent version tested once versions exist (null until then).
// - `agent_test_results` are one test in one run: a copy of the case as it ran, what the agent did
//   (reply, captured contract call), each check and the cost, which counts toward the agent's
//   daily budget (D-288). Runs and results are deleted after the workspace's transcript days.
//
// The definition, reply and call hold test data the team wrote; they are kept inside the tenant
// and never reach the ledger, logs or spans.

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
  uniqueIndex,
} from 'drizzle-orm/pg-core';
import type { AgentId, AgentTestCaseId, AgentTestRunId, OrgId, UserId, WorkspaceId } from '../ids';
import { agents } from './agents';
import { users } from './auth';
import { typeIdCheck as idCheck, isoTimestamp, timestamps } from './columns';
import { organisations, workspaces } from './core';

export const AGENT_TEST_RUN_STATUS_VALUES = ['queued', 'running', 'completed', 'failed'] as const;
export const AGENT_TEST_RUN_TRIGGER_VALUES = ['manual', 'change'] as const;
export const AGENT_TEST_RESULT_STATUS_VALUES = ['pending', 'passed', 'failed', 'errored'] as const;
export const AGENT_TEST_OBSERVED_ACTION_VALUES = [
  'answered',
  'called_contract',
  'blocked',
  'handed_off',
  'no_action',
] as const;

const list = (values: readonly string[]) => values.map((v) => `'${v}'`).join(', ');

/** An agent's suite settings (D-290). RLS: rows of `app.org_id` in `app.workspace_ids`. */
export const agentTestSuites = pgTable(
  'agent_test_suites',
  {
    agentId: text('agent_id').$type<AgentId>().primaryKey(),
    orgId: text('org_id')
      .$type<OrgId>()
      .notNull()
      .references(() => organisations.id, { onDelete: 'restrict' }),
    workspaceId: text('workspace_id').$type<WorkspaceId>().notNull(),
    runAfterChange: boolean('run_after_change').notNull().default(false),
    judge: boolean('judge').notNull().default(true),
    updatedBy: text('updated_by')
      .$type<UserId>()
      .references(() => users.id, { onDelete: 'set null' }),
    ...timestamps(),
  },
  (t) => [
    idCheck('agent_test_suites_agent_id_check', 'agent_id', 'ag'),
    idCheck('agent_test_suites_org_id_check', 'org_id', 'org'),
    idCheck('agent_test_suites_workspace_id_check', 'workspace_id', 'ws'),
    idCheck('agent_test_suites_updated_by_check', 'updated_by', 'usr'),
    foreignKey({
      name: 'agent_test_suites_agent_fk',
      columns: [t.agentId, t.workspaceId],
      foreignColumns: [agents.id, agents.workspaceId],
    }).onDelete('restrict'),
    foreignKey({
      name: 'agent_test_suites_workspace_fk',
      columns: [t.workspaceId, t.orgId],
      foreignColumns: [workspaces.id, workspaces.orgId],
    }).onDelete('restrict'),
    index('agent_test_suites_org_id_idx').on(t.orgId),
  ],
);

/** Saved test conversations of an agent (D-287). RLS as above. */
export const agentTestCases = pgTable(
  'agent_test_cases',
  {
    id: text('id').$type<AgentTestCaseId>().primaryKey(),
    orgId: text('org_id')
      .$type<OrgId>()
      .notNull()
      .references(() => organisations.id, { onDelete: 'restrict' }),
    workspaceId: text('workspace_id').$type<WorkspaceId>().notNull(),
    agentId: text('agent_id').$type<AgentId>().notNull(),
    name: text('name').notNull(),
    /** `agentTestCaseInputSchema` without the name. Test data the team wrote. */
    definition: jsonb('definition').$type<Record<string, unknown>>().notNull(),
    createdBy: text('created_by')
      .$type<UserId>()
      .references(() => users.id, { onDelete: 'set null' }),
    updatedBy: text('updated_by')
      .$type<UserId>()
      .references(() => users.id, { onDelete: 'set null' }),
    ...timestamps(),
  },
  (t) => [
    idCheck('agent_test_cases_id_check', 'id', 'atc'),
    idCheck('agent_test_cases_org_id_check', 'org_id', 'org'),
    idCheck('agent_test_cases_workspace_id_check', 'workspace_id', 'ws'),
    idCheck('agent_test_cases_agent_id_check', 'agent_id', 'ag'),
    idCheck('agent_test_cases_created_by_check', 'created_by', 'usr'),
    idCheck('agent_test_cases_updated_by_check', 'updated_by', 'usr'),
    foreignKey({
      name: 'agent_test_cases_agent_fk',
      columns: [t.agentId, t.workspaceId],
      foreignColumns: [agents.id, agents.workspaceId],
    }).onDelete('restrict'),
    foreignKey({
      name: 'agent_test_cases_workspace_fk',
      columns: [t.workspaceId, t.orgId],
      foreignColumns: [workspaces.id, workspaces.orgId],
    }).onDelete('restrict'),
    // Names are unique among an agent's tests, ignoring case.
    uniqueIndex('agent_test_cases_agent_name_unique').on(t.agentId, sql`lower(${t.name})`),
    index('agent_test_cases_agent_idx').on(t.workspaceId, t.agentId, t.createdAt),
    index('agent_test_cases_org_id_idx').on(t.orgId),
    check('agent_test_cases_name_check', sql`length(${t.name}) between 3 and 120`),
    check(
      'agent_test_cases_definition_check',
      sql`jsonb_typeof(${t.definition}) = 'object' and length(${t.definition}::text) <= 65536`,
    ),
  ],
);

/** Runs of an agent's tests (D-290). RLS as above. */
export const agentTestRuns = pgTable(
  'agent_test_runs',
  {
    id: text('id').$type<AgentTestRunId>().primaryKey(),
    orgId: text('org_id')
      .$type<OrgId>()
      .notNull()
      .references(() => organisations.id, { onDelete: 'restrict' }),
    workspaceId: text('workspace_id').$type<WorkspaceId>().notNull(),
    agentId: text('agent_id').$type<AgentId>().notNull(),
    /** The agent version tested, once agent versions exist; null for the live configuration. */
    agentVersion: integer('agent_version'),
    trigger: text('trigger').$type<(typeof AGENT_TEST_RUN_TRIGGER_VALUES)[number]>().notNull(),
    status: text('status')
      .$type<(typeof AGENT_TEST_RUN_STATUS_VALUES)[number]>()
      .notNull()
      .default('queued'),
    /** Who started it (a manual run, or the person whose change started it). */
    requestedBy: text('requested_by')
      .$type<UserId>()
      .references(() => users.id, { onDelete: 'set null' }),
    /** System copy only: why a run failed. */
    reason: text('reason'),
    total: integer('total').notNull(),
    passed: integer('passed').notNull().default(0),
    failed: integer('failed').notNull().default(0),
    errored: integer('errored').notNull().default(0),
    tokensIn: integer('tokens_in').notNull().default(0),
    tokensOut: integer('tokens_out').notNull().default(0),
    /** Integer micro-pence (D-118), the sum of the results'. */
    costMicroPence: bigint('cost_micro_pence', { mode: 'number' }).notNull().default(0),
    attempts: integer('attempts').notNull().default(0),
    startedAt: isoTimestamp('started_at'),
    endedAt: isoTimestamp('ended_at'),
    ...timestamps(),
  },
  (t) => [
    idCheck('agent_test_runs_id_check', 'id', 'atr'),
    idCheck('agent_test_runs_org_id_check', 'org_id', 'org'),
    idCheck('agent_test_runs_workspace_id_check', 'workspace_id', 'ws'),
    idCheck('agent_test_runs_agent_id_check', 'agent_id', 'ag'),
    idCheck('agent_test_runs_requested_by_check', 'requested_by', 'usr'),
    foreignKey({
      name: 'agent_test_runs_agent_fk',
      columns: [t.agentId, t.workspaceId],
      foreignColumns: [agents.id, agents.workspaceId],
    }).onDelete('restrict'),
    foreignKey({
      name: 'agent_test_runs_workspace_fk',
      columns: [t.workspaceId, t.orgId],
      foreignColumns: [workspaces.id, workspaces.orgId],
    }).onDelete('restrict'),
    // Target of the results' tenant-preserving foreign key.
    unique('agent_test_runs_id_workspace_unique').on(t.id, t.workspaceId),
    // The Tests tab lists an agent's newest runs; one active run per agent is looked up here.
    index('agent_test_runs_agent_idx').on(t.workspaceId, t.agentId, t.createdAt),
    // Retention: runs older than the transcript days.
    index('agent_test_runs_workspace_created_idx').on(t.workspaceId, t.createdAt),
    index('agent_test_runs_org_id_idx').on(t.orgId),
    check(
      'agent_test_runs_trigger_check',
      sql.raw(`"trigger" in (${list(AGENT_TEST_RUN_TRIGGER_VALUES)})`),
    ),
    check(
      'agent_test_runs_status_check',
      sql.raw(`"status" in (${list(AGENT_TEST_RUN_STATUS_VALUES)})`),
    ),
    check(
      'agent_test_runs_agent_version_check',
      sql`${t.agentVersion} is null or ${t.agentVersion} >= 1`,
    ),
    check('agent_test_runs_reason_check', sql`coalesce(length(${t.reason}), 0) <= 1000`),
    check(
      'agent_test_runs_counts_check',
      sql`${t.total} between 0 and 1000 and ${t.passed} >= 0 and ${t.failed} >= 0 and ${t.errored} >= 0 and ${t.passed} + ${t.failed} + ${t.errored} <= ${t.total}`,
    ),
    check(
      'agent_test_runs_usage_check',
      sql`${t.tokensIn} >= 0 and ${t.tokensOut} >= 0 and ${t.costMicroPence} >= 0 and ${t.attempts} >= 0`,
    ),
  ],
);

/** One test in one run (D-287, D-288). RLS as above. */
export const agentTestResults = pgTable(
  'agent_test_results',
  {
    testRunId: text('test_run_id').$type<AgentTestRunId>().notNull(),
    /** The case as it was; it may have been deleted since. */
    caseId: text('case_id').$type<AgentTestCaseId>().notNull(),
    orgId: text('org_id')
      .$type<OrgId>()
      .notNull()
      .references(() => organisations.id, { onDelete: 'restrict' }),
    workspaceId: text('workspace_id').$type<WorkspaceId>().notNull(),
    agentId: text('agent_id').$type<AgentId>().notNull(),
    /** Order in the run. */
    position: integer('position').notNull(),
    name: text('name').notNull(),
    /** A copy of the case's definition when the run was queued. */
    definition: jsonb('definition').$type<Record<string, unknown>>().notNull(),
    status: text('status')
      .$type<(typeof AGENT_TEST_RESULT_STATUS_VALUES)[number]>()
      .notNull()
      .default('pending'),
    /** What the agent did. */
    action: text('action').$type<(typeof AGENT_TEST_OBSERVED_ACTION_VALUES)[number]>(),
    /** What the guest would have read. Test data. */
    reply: text('reply'),
    /** The contract call, captured instead of published: `{ contract, args }`. */
    call: jsonb('call').$type<Record<string, unknown>>(),
    /** `agentTestCheckSchema[]`. */
    checks: jsonb('checks').$type<unknown[]>().notNull().default([]),
    /** System copy only: why the test could not run, or why a call would be blocked. */
    reason: text('reason'),
    latencyMs: integer('latency_ms'),
    provider: text('provider'),
    model: text('model'),
    tokensIn: integer('tokens_in').notNull().default(0),
    tokensOut: integer('tokens_out').notNull().default(0),
    /** Integer micro-pence (D-118), the judge's included; counts toward the daily budget. */
    costMicroPence: bigint('cost_micro_pence', { mode: 'number' }).notNull().default(0),
    costUnknown: boolean('cost_unknown').notNull().default(false),
    startedAt: isoTimestamp('started_at'),
    endedAt: isoTimestamp('ended_at'),
    ...timestamps(),
  },
  (t) => [
    primaryKey({ name: 'agent_test_results_pkey', columns: [t.testRunId, t.caseId] }),
    idCheck('agent_test_results_test_run_id_check', 'test_run_id', 'atr'),
    idCheck('agent_test_results_case_id_check', 'case_id', 'atc'),
    idCheck('agent_test_results_org_id_check', 'org_id', 'org'),
    idCheck('agent_test_results_workspace_id_check', 'workspace_id', 'ws'),
    idCheck('agent_test_results_agent_id_check', 'agent_id', 'ag'),
    foreignKey({
      name: 'agent_test_results_run_fk',
      columns: [t.testRunId, t.workspaceId],
      foreignColumns: [agentTestRuns.id, agentTestRuns.workspaceId],
    }).onDelete('cascade'),
    foreignKey({
      name: 'agent_test_results_workspace_fk',
      columns: [t.workspaceId, t.orgId],
      foreignColumns: [workspaces.id, workspaces.orgId],
    }).onDelete('restrict'),
    // A test's latest results (Tests tab) and the spend of an agent's tests today (D-288).
    index('agent_test_results_case_idx').on(t.workspaceId, t.caseId, t.createdAt),
    index('agent_test_results_agent_ended_idx')
      .on(t.workspaceId, t.agentId, t.endedAt)
      .where(sql`${t.endedAt} is not null`),
    index('agent_test_results_org_id_idx').on(t.orgId),
    check('agent_test_results_position_check', sql`${t.position} between 0 and 999`),
    check('agent_test_results_name_check', sql`length(${t.name}) between 3 and 120`),
    check(
      'agent_test_results_definition_check',
      sql`jsonb_typeof(${t.definition}) = 'object' and length(${t.definition}::text) <= 65536`,
    ),
    check(
      'agent_test_results_status_check',
      sql.raw(`"status" in (${list(AGENT_TEST_RESULT_STATUS_VALUES)})`),
    ),
    check(
      'agent_test_results_action_check',
      sql.raw(`"action" is null or "action" in (${list(AGENT_TEST_OBSERVED_ACTION_VALUES)})`),
    ),
    check('agent_test_results_reply_check', sql`coalesce(length(${t.reply}), 0) <= 4000`),
    check(
      'agent_test_results_call_check',
      sql`${t.call} is null or (jsonb_typeof(${t.call}) = 'object' and length(${t.call}::text) <= 65536)`,
    ),
    check(
      'agent_test_results_checks_check',
      sql`jsonb_typeof(${t.checks}) = 'array' and jsonb_array_length(${t.checks}) <= 50`,
    ),
    check('agent_test_results_reason_check', sql`coalesce(length(${t.reason}), 0) <= 1000`),
    check(
      'agent_test_results_provider_check',
      sql`${t.provider} is null or ${t.provider} in ('anthropic', 'openai', 'google', 'mistral', 'azure')`,
    ),
    check(
      'agent_test_results_model_check',
      sql`${t.model} is null or length(${t.model}) between 1 and 200`,
    ),
    check(
      'agent_test_results_usage_check',
      sql`${t.tokensIn} >= 0 and ${t.tokensOut} >= 0 and ${t.costMicroPence} >= 0 and coalesce(${t.latencyMs}, 0) >= 0`,
    ),
  ],
);
