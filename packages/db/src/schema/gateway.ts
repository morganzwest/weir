// Gateway tables (SPEC §10 `events` and `policies`, FR-22..24, FR-100, D-05, D-77). Row level
// security, grants, the updated_at trigger and the policy backfill are hand-written in the
// migration (migrations/0003_*.sql); see BUILD_PLAN §3.1.
//
// Only @weir/gateway writes `events` (CLAUDE.md golden rule 2): weir_app holds SELECT and
// INSERT on it, never UPDATE or DELETE. Events are immutable once stored.

import { sql } from 'drizzle-orm';
import {
  boolean,
  check,
  doublePrecision,
  foreignKey,
  index,
  integer,
  jsonb,
  pgTable,
  primaryKey,
  text,
  uniqueIndex,
} from 'drizzle-orm/pg-core';
import type { ContractId, CorrelationId, EventId, OrgId, PolicyId, WorkspaceId } from '../ids';
import { typeIdCheck as idCheck, isoTimestamp, timestamps } from './columns';
import { organisations, workspaces } from './core';

/** SPEC §6.2 `source`, as stored. Validated with `eventSourceSchema` from @weir/schemas. */
export interface EventSourceJson {
  kind: string;
  id?: string | undefined;
  label: string;
}

/** SPEC §6.2 `checks[]` item, as stored. `ok: null` means skipped. */
export interface EventCheckJson {
  k: string;
  ok: boolean | null;
  d: string;
}

/** SPEC §6.2 `meta`, as stored. Validated with `eventMetaSchema` from @weir/schemas. */
export interface EventMetaJson {
  replayOf?: string | undefined;
  fromRun?: string | undefined;
  viaTurn?: string | undefined;
  conversationId?: string | undefined;
  /** D-244: a Run flow or For each call (flow sources only). */
  call?:
    | {
        flowId: string;
        parentRunId: string;
        parentStepId: string;
        attempt: number;
        item?: number | undefined;
        wait: boolean;
      }
    | undefined;
}

/** D-05 retention block of a policy. */
export interface RetentionJson {
  ledgerYears: number;
  payloadDays: number;
  transcriptDays: number;
}

const SOURCE_KINDS = "'agent', 'flow', 'webhook', 'schedule', 'human', 'api', 'channel', 'mcp'";

/** Every event that reached the gateway, accepted or blocked (FR-22..24). */
export const events = pgTable(
  'events',
  {
    id: text('id').$type<EventId>().primaryKey(),
    orgId: text('org_id')
      .$type<OrgId>()
      .notNull()
      .references(() => organisations.id, { onDelete: 'restrict' }),
    workspaceId: text('workspace_id').$type<WorkspaceId>().notNull(),
    /** When the gateway received it (injected clock), ISO 8601 UTC with milliseconds. */
    ts: isoTimestamp('ts').notNull(),
    name: text('name').notNull(),
    data: jsonb('data').$type<Record<string, unknown>>().notNull(),
    source: jsonb('source').$type<EventSourceJson>().notNull(),
    correlationId: text('correlation_id').$type<CorrelationId>().notNull(),
    causationId: text('causation_id').$type<EventId>(),
    hop: integer('hop').notNull(),
    status: text('status').$type<'accepted' | 'blocked'>().notNull(),
    reason: text('reason'),
    checks: jsonb('checks').$type<EventCheckJson[]>().notNull(),
    contractId: text('contract_id').$type<ContractId>(),
    contractVersion: integer('contract_version'),
    idempotencyKey: text('idempotency_key'),
    test: boolean('test').notNull().default(false),
    meta: jsonb('meta').$type<EventMetaJson>().notNull().default({}),
    ...timestamps(),
  },
  (t) => [
    idCheck('events_id_check', 'id', 'evt'),
    idCheck('events_org_id_check', 'org_id', 'org'),
    idCheck('events_workspace_id_check', 'workspace_id', 'ws'),
    idCheck('events_correlation_id_check', 'correlation_id', 'cor'),
    idCheck('events_causation_id_check', 'causation_id', 'evt'),
    idCheck('events_contract_id_check', 'contract_id', 'ctr'),
    // The workspace must belong to the event's organisation.
    foreignKey({
      name: 'events_workspace_fk',
      columns: [t.workspaceId, t.orgId],
      foreignColumns: [workspaces.id, workspaces.orgId],
    }).onDelete('restrict'),
    check(
      'events_name_check',
      sql.raw(`length("name") <= 200 and "name" ~ '^[a-z0-9_]+(\\.[a-z0-9_]+)+$'`),
    ),
    check('events_ts_check', sql`${t.ts} = date_trunc('milliseconds', ${t.ts})`),
    check('events_data_check', sql`jsonb_typeof(${t.data}) = 'object'`),
    check(
      'events_source_check',
      sql.raw(
        `jsonb_typeof("source") = 'object' and "source"->>'kind' in (${SOURCE_KINDS}) and jsonb_typeof("source"->'label') = 'string'`,
      ),
    ),
    check('events_hop_check', sql`${t.hop} >= 0`),
    check('events_status_check', sql`${t.status} in ('accepted', 'blocked')`),
    // FR-24: a blocked event always says why; an accepted one never has a reason.
    check(
      'events_reason_check',
      sql`(${t.status} = 'blocked') = (${t.reason} is not null) and length(${t.reason}) <= 1000`,
    ),
    check('events_checks_check', sql`jsonb_typeof(${t.checks}) = 'array'`),
    check(
      'events_contract_version_check',
      sql`${t.contractVersion} is null or (${t.contractVersion} >= 1 and ${t.contractId} is not null)`,
    ),
    check('events_idempotency_key_check', sql`length(${t.idempotencyKey}) between 1 and 512`),
    check('events_meta_check', sql`jsonb_typeof(${t.meta}) = 'object'`),
    index('events_org_id_idx').on(t.orgId),
    // SPEC §10 indexes: the live list, the causation trace and the per-name filter.
    index('events_workspace_ts_idx').on(t.workspaceId, t.ts.desc(), t.id.desc()),
    index('events_correlation_idx').on(t.workspaceId, t.correlationId),
    index('events_name_ts_idx').on(t.workspaceId, t.name, t.ts.desc()),
    // Rate limit check (FR-22 #5): accepted events in the last minute.
    index('events_accepted_ts_idx').on(t.workspaceId, t.ts).where(sql`${t.status} = 'accepted'`),
    // Idempotency check (FR-22 #8): not unique, because a key may be reused once its window has
    // passed. The gateway's per-workspace lock makes the check race-free (D-77).
    index('events_idempotency_idx')
      .on(t.workspaceId, t.idempotencyKey, t.ts.desc())
      .where(sql`${t.status} = 'accepted' and ${t.idempotencyKey} is not null`),
    // Channel conversations (T3.10, D-124): the correlation and the owner of a conversation.
    index('events_conversation_idx')
      .on(t.workspaceId, sql`(${t.meta}->>'conversationId')`, t.ts)
      .where(sql`${t.meta} ? 'conversationId'`),
    // Overview (T6.4, D-146): the latest guardrail interventions per workspace.
    index('events_blocked_ts_idx')
      .on(t.workspaceId, t.ts.desc())
      .where(sql`${t.status} = 'blocked'`),
  ],
);

/** One guardrail policy per workspace (FR-100, FR-96, D-05). Column defaults equal DEFAULT_POLICY. */
export const policies = pgTable(
  'policies',
  {
    id: text('id').$type<PolicyId>().primaryKey(),
    orgId: text('org_id')
      .$type<OrgId>()
      .notNull()
      .references(() => organisations.id, { onDelete: 'restrict' }),
    workspaceId: text('workspace_id').$type<WorkspaceId>().notNull(),
    loopDetect: boolean('loop_detect').notNull().default(true),
    maxHops: integer('max_hops').notNull().default(8),
    maxAgents: integer('max_agents').notNull().default(4),
    runTokenBudget: integer('run_token_budget').notNull().default(60000),
    rateLimit: integer('rate_limit').notNull().default(600),
    /** Events per minute for each API key, agent or webhook (FR-22 #5, D-131). */
    sourceRateLimit: integer('source_rate_limit').notNull().default(300),
    idemWindowMin: integer('idem_window_min').notNull().default(60),
    approvalTier: text('approval_tier').notNull().default('high'),
    redactPii: boolean('redact_pii').notNull().default(true),
    piiFields: text('pii_fields')
      .array()
      .notNull()
      .default(sql`array['name', 'guestName', 'email', 'phone']::text[]`),
    /** D-268: also mask personal data a local detector finds in free text (with redactPii). */
    piiDetect: boolean('pii_detect').notNull().default(false),
    retention: jsonb('retention')
      .$type<RetentionJson>()
      .notNull()
      .default({ ledgerYears: 6, payloadDays: 400, transcriptDays: 90 }),
    legalHold: boolean('legal_hold').notNull().default(false),
    ...timestamps(),
  },
  (t) => [
    idCheck('policies_id_check', 'id', 'pol'),
    idCheck('policies_org_id_check', 'org_id', 'org'),
    idCheck('policies_workspace_id_check', 'workspace_id', 'ws'),
    uniqueIndex('policies_workspace_id_unique').on(t.workspaceId),
    foreignKey({
      name: 'policies_workspace_fk',
      columns: [t.workspaceId, t.orgId],
      foreignColumns: [workspaces.id, workspaces.orgId],
    }).onDelete('cascade'),
    index('policies_org_id_idx').on(t.orgId),
    // D-05 ranges; the zod policySchema in @weir/schemas gives the user-facing messages.
    check('policies_max_hops_check', sql`${t.maxHops} between 2 and 50`),
    check('policies_max_agents_check', sql`${t.maxAgents} between 1 and 20`),
    check('policies_run_token_budget_check', sql`${t.runTokenBudget} between 1000 and 10000000`),
    check('policies_rate_limit_check', sql`${t.rateLimit} between 1 and 6000`),
    check('policies_source_rate_limit_check', sql`${t.sourceRateLimit} between 1 and 6000`),
    check('policies_idem_window_min_check', sql`${t.idemWindowMin} between 1 and 1440`),
    check('policies_approval_tier_check', sql`${t.approvalTier} in ('high', 'medium', 'low')`),
    check('policies_retention_check', sql`jsonb_typeof(${t.retention}) = 'object'`),
  ],
);

/**
 * Token buckets of the Rate limit check (FR-22 #5, D-131): one for the workspace and one per API
 * key, agent, webhook or channel that publishes into it. The gateway takes a token with a single atomic
 * upsert (`insert ... on conflict do update ... where ... returning`), so concurrent publishes can
 * never take more tokens than a bucket holds. Buckets refill continuously at `limit / 60` tokens
 * per second up to `limit`; the limit comes from the policy at each publish and is not stored.
 */
export const rateBuckets = pgTable(
  'rate_buckets',
  {
    orgId: text('org_id')
      .$type<OrgId>()
      .notNull()
      .references(() => organisations.id, { onDelete: 'restrict' }),
    workspaceId: text('workspace_id').$type<WorkspaceId>().notNull(),
    /**
     * `workspace`, or `api_key:<key id>`, `agent:<agent id>`, `webhook:<webhook id>`,
     * `channel:<channel source id>` (D-139), or a connector tool's call limits
     * `mcp_minute:<contract id>` and `mcp_day:<contract id>` (D-227).
     */
    key: text('key').notNull(),
    /** Tokens left at `refilled_at`; fractional while refilling. */
    tokens: doublePrecision('tokens').notNull(),
    /** When `tokens` was last brought up to date (gateway clock). */
    refilledAt: isoTimestamp('refilled_at').notNull(),
  },
  (t) => [
    primaryKey({ name: 'rate_buckets_pkey', columns: [t.workspaceId, t.key] }),
    idCheck('rate_buckets_org_id_check', 'org_id', 'org'),
    idCheck('rate_buckets_workspace_id_check', 'workspace_id', 'ws'),
    foreignKey({
      name: 'rate_buckets_workspace_fk',
      columns: [t.workspaceId, t.orgId],
      foreignColumns: [workspaces.id, workspaces.orgId],
    }).onDelete('cascade'),
    index('rate_buckets_org_id_idx').on(t.orgId),
    check(
      'rate_buckets_key_check',
      sql.raw(
        `"key" ~ '^(workspace|(api_key|agent|webhook|channel|mcp_minute|mcp_day):[a-z]+_[0-7][0-9a-hjkmnp-tv-z]{25})$'`,
      ),
    ),
    check('rate_buckets_tokens_check', sql`${t.tokens} >= 0 and ${t.tokens} <= 100000`),
  ],
);
