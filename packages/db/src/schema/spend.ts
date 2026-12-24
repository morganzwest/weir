// Spend (SPEC FR-47, FR-102, FR-120; D-283, D-284). Row level security, grants, the updated_at
// trigger and spend_alert_orgs() are hand-written in the migration (migrations/0054_spend.sql).
//
// - `spend_daily`: model spend per workspace, calendar day (organisation time zone), agent,
//   source (agent turn, flow agent step, voice preview or agent test), provider and model.
//   Derived data: the nightly `usage.rollup_org` job recounts the most recent days from
//   `agent_turns`, `steps`, `agent_previews` and `agent_test_results` and rewrites their rows,
//   so the dashboard keeps flow step spend after the retention sweep has scrubbed step payloads
//   (D-151). Older days are never rewritten.
// - `spend_alert_rules`: "tell owners and admins when this workspace or agent spends this much"
//   (an amount a day or a month, or a share of an agent's daily budget). `last_period` records the
//   day or month a rule last fired, so it fires at most once per period.

import { sql } from 'drizzle-orm';
import {
  bigint,
  check,
  date,
  foreignKey,
  index,
  integer,
  pgTable,
  primaryKey,
  text,
} from 'drizzle-orm/pg-core';
import type { AgentId, OrgId, SpendAlertRuleId, UserId, WorkspaceId } from '../ids';
import { agents } from './agents';
import { users } from './auth';
import { typeIdCheck as idCheck, isoTimestamp, timestamps } from './columns';
import { organisations, workspaces } from './core';

export const SPEND_SOURCE_VALUES = ['turn', 'step', 'preview', 'test'] as const;
export const SPEND_ALERT_KIND_VALUES = ['daily', 'monthly', 'budget_percent'] as const;
export const SPEND_ALERT_STATUS_VALUES = ['active', 'paused'] as const;

/** Spend per workspace, day, agent, source and model. RLS: `app.org_id` in `app.workspace_ids`. */
export const spendDaily = pgTable(
  'spend_daily',
  {
    orgId: text('org_id')
      .$type<OrgId>()
      .notNull()
      .references(() => organisations.id, { onDelete: 'cascade' }),
    workspaceId: text('workspace_id').$type<WorkspaceId>().notNull(),
    /** Calendar day in the organisation's time zone when the roll-up ran. */
    day: date('day', { mode: 'string' }).notNull(),
    agentId: text('agent_id').$type<AgentId>().notNull(),
    source: text('source').$type<(typeof SPEND_SOURCE_VALUES)[number]>().notNull(),
    /** Empty when the model call recorded none. */
    provider: text('provider').notNull().default(''),
    model: text('model').notNull().default(''),
    /** Turns that ran (skipped turns excluded) or agent steps. */
    calls: integer('calls').notNull().default(0),
    tokensIn: bigint('tokens_in', { mode: 'number' }).notNull().default(0),
    tokensOut: bigint('tokens_out', { mode: 'number' }).notNull().default(0),
    /** Integer micro-pence (D-118). */
    costMicroPence: bigint('cost_micro_pence', { mode: 'number' }).notNull().default(0),
    computedAt: isoTimestamp('computed_at').notNull(),
  },
  (t) => [
    primaryKey({
      name: 'spend_daily_pkey',
      columns: [t.workspaceId, t.day, t.agentId, t.source, t.provider, t.model],
    }),
    idCheck('spend_daily_org_id_check', 'org_id', 'org'),
    idCheck('spend_daily_workspace_id_check', 'workspace_id', 'ws'),
    idCheck('spend_daily_agent_id_check', 'agent_id', 'ag'),
    foreignKey({
      name: 'spend_daily_workspace_fk',
      columns: [t.workspaceId, t.orgId],
      foreignColumns: [workspaces.id, workspaces.orgId],
    }).onDelete('cascade'),
    // Agents are soft-deleted (D-12), so spend keeps naming its agent.
    foreignKey({
      name: 'spend_daily_agent_fk',
      columns: [t.agentId, t.workspaceId],
      foreignColumns: [agents.id, agents.workspaceId],
    }).onDelete('restrict'),
    // The organisation-wide dashboard and monthly alerts read a range of days.
    index('spend_daily_org_day_idx').on(t.orgId, t.day),
    check('spend_daily_source_check', sql`${t.source} in ('turn', 'step', 'preview', 'test')`),
    check('spend_daily_provider_check', sql`length(${t.provider}) <= 50`),
    check('spend_daily_model_check', sql`length(${t.model}) <= 200`),
    check(
      'spend_daily_values_check',
      sql`${t.calls} >= 0 and ${t.tokensIn} >= 0 and ${t.tokensOut} >= 0 and ${t.costMicroPence} >= 0`,
    ),
  ],
);

/** Spend alert rules of a workspace. RLS: rows of `app.org_id` in `app.workspace_ids`. */
export const spendAlertRules = pgTable(
  'spend_alert_rules',
  {
    id: text('id').$type<SpendAlertRuleId>().primaryKey(),
    orgId: text('org_id')
      .$type<OrgId>()
      .notNull()
      .references(() => organisations.id, { onDelete: 'restrict' }),
    workspaceId: text('workspace_id').$type<WorkspaceId>().notNull(),
    /** The agent it watches; null watches every agent of the workspace. Fixed at creation. */
    agentId: text('agent_id').$type<AgentId>(),
    kind: text('kind').$type<(typeof SPEND_ALERT_KIND_VALUES)[number]>().notNull(),
    /** The amount, for `daily` and `monthly`. */
    thresholdPence: bigint('threshold_pence', { mode: 'number' }),
    /** The share of the agent's daily budget, for `budget_percent`. */
    percent: integer('percent'),
    status: text('status')
      .$type<(typeof SPEND_ALERT_STATUS_VALUES)[number]>()
      .notNull()
      .default('active'),
    /** The day (`YYYY-MM-DD`) or month (`YYYY-MM`) it last fired for. */
    lastPeriod: text('last_period'),
    lastFiredAt: isoTimestamp('last_fired_at'),
    createdBy: text('created_by')
      .$type<UserId>()
      .references(() => users.id, { onDelete: 'set null' }),
    ...timestamps(),
  },
  (t) => [
    idCheck('spend_alert_rules_id_check', 'id', 'spa'),
    idCheck('spend_alert_rules_org_id_check', 'org_id', 'org'),
    idCheck('spend_alert_rules_workspace_id_check', 'workspace_id', 'ws'),
    idCheck('spend_alert_rules_agent_id_check', 'agent_id', 'ag'),
    idCheck('spend_alert_rules_created_by_check', 'created_by', 'usr'),
    foreignKey({
      name: 'spend_alert_rules_workspace_fk',
      columns: [t.workspaceId, t.orgId],
      foreignColumns: [workspaces.id, workspaces.orgId],
    }).onDelete('restrict'),
    // A rule watches an agent of its own workspace (checked only when `agent_id` is set).
    foreignKey({
      name: 'spend_alert_rules_agent_fk',
      columns: [t.agentId, t.workspaceId],
      foreignColumns: [agents.id, agents.workspaceId],
    }).onDelete('restrict'),
    index('spend_alert_rules_workspace_idx').on(t.workspaceId, t.status),
    index('spend_alert_rules_org_id_idx').on(t.orgId),
    check('spend_alert_rules_kind_check', sql`${t.kind} in ('daily', 'monthly', 'budget_percent')`),
    // An amount for daily and monthly rules; a share of an agent's budget otherwise. The
    // `is not null` tests keep a missing value from passing as unknown.
    check(
      'spend_alert_rules_condition_check',
      sql`(${t.kind} in ('daily', 'monthly') and ${t.thresholdPence} is not null and ${t.thresholdPence} between 1 and 100000000 and ${t.percent} is null)
        or (${t.kind} = 'budget_percent' and ${t.agentId} is not null and ${t.percent} is not null and ${t.percent} between 1 and 100 and ${t.thresholdPence} is null)`,
    ),
    check('spend_alert_rules_status_check', sql`${t.status} in ('active', 'paused')`),
    check(
      'spend_alert_rules_last_period_check',
      sql.raw(`"last_period" is null or "last_period" ~ '^[0-9]{4}-[0-9]{2}(-[0-9]{2})?$'`),
    ),
  ],
);
