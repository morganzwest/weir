// Outbound MCP connectors (T7.10, owner request). Row level
// security, grants and the updated_at triggers are hand-written in the migration
// (migrations/0033_*.sql); see BUILD_PLAN §3.1.
//
// - `mcp_connections`: a remote MCP server a workspace connects to (Streamable HTTP URL plus
//   credentials). The bearer token or OAuth client secret exists only inside `config_enc`, sealed
//   by @weir/vault for the purpose `mcp-connection:<id>`; the OAuth token URL and client ID are
//   not secret and sit inside it too, so a connection's credentials move as one sealed value.
//   OAuth (sign in, D-300, D-301) keeps the discovered endpoints, the client and the access and
//   refresh tokens in it as well; `signed_in_at` says, without opening it, whether Weir holds a
//   sign-in. `mcp_sync_targets()` (migration 0043) lists connected connections, IDs only, for the
//   engine's re-sync cron (D-302).
// - `mcp_tools`: the tools the server listed at the last test. An admin enables a tool; enabling
//   makes (or reactivates) its connector contract, so agents and flows only ever call it as a
//   contract (golden rule 5). `contract_id` stays set when the tool is disabled again (the contract
//   is deprecated, never deleted).
// - `mcp_tools.policy` (D-223 to D-227): the tool's response redaction, locked arguments, cache
//   time and call limits, as `mcpToolPolicySchema` JSON; `{}` is none.
// - `mcp_tools.summary` (D-305, migration 0058): a model-written summary of at most 10 words for the
//   builder palette, made once after the tool is first enabled, with the call's provider, model and
//   usage (counted in the organisation's token usage). Never rewritten.
// - `redaction_keys` (D-223): one random key per workspace, sealed by the vault for the purpose
//   `redaction-key:<workspace id>`, that redaction hashes are keyed with. Created by core when a
//   policy first needs it; the engine only reads it.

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
import type { ContractId, McpConnectionId, OrgId, UserId, WorkspaceId } from '../ids';
import { users } from './auth';
import { typeIdCheck as idCheck, isoTimestamp, timestamps } from './columns';
import { contracts } from './contracts';
import { organisations, workspaces } from './core';

export const MCP_AUTH_KIND_VALUES = [
  'none',
  'bearer',
  'oauth_client_credentials',
  'oauth_authorization_code',
] as const;
export const MCP_CONNECTION_STATUS_VALUES = ['untested', 'connected', 'failed'] as const;
export const MCP_RISK_VALUES = ['low', 'medium', 'high'] as const;

/** Remote MCP servers of a workspace. RLS: rows of `app.org_id` in `app.workspace_ids`. */
export const mcpConnections = pgTable(
  'mcp_connections',
  {
    id: text('id').$type<McpConnectionId>().primaryKey(),
    orgId: text('org_id')
      .$type<OrgId>()
      .notNull()
      .references(() => organisations.id, { onDelete: 'restrict' }),
    workspaceId: text('workspace_id').$type<WorkspaceId>().notNull(),
    name: text('name').notNull(),
    /** Names the connection's contracts: `<prefix>.<tool>`. Fixed at creation. */
    prefix: text('prefix').notNull(),
    /** Streamable HTTP endpoint, checked by the SSRF guard. Fixed at creation. */
    url: text('url').notNull(),
    authKind: text('auth_kind').$type<(typeof MCP_AUTH_KIND_VALUES)[number]>().notNull(),
    /** `mcpCredentialsSchema` JSON sealed by the vault. Never selected for display. */
    configEnc: text('config_enc').notNull(),
    status: text('status')
      .$type<(typeof MCP_CONNECTION_STATUS_VALUES)[number]>()
      .notNull()
      .default('untested'),
    serverName: text('server_name'),
    serverVersion: text('server_version'),
    protocolVersion: text('protocol_version'),
    lastTestedAt: isoTimestamp('last_tested_at'),
    /** Fixed copy of the last failure (never the server's words). */
    lastError: text('last_error'),
    /**
     * OAuth (sign in) only: when an admin last signed in; null before the first sign-in and once
     * Weir's sign-in expired or was withdrawn (D-301).
     */
    signedInAt: isoTimestamp('signed_in_at'),
    createdBy: text('created_by')
      .$type<UserId>()
      .references(() => users.id, { onDelete: 'set null' }),
    ...timestamps(),
  },
  (t) => [
    idCheck('mcp_connections_id_check', 'id', 'mcp'),
    idCheck('mcp_connections_org_id_check', 'org_id', 'org'),
    idCheck('mcp_connections_workspace_id_check', 'workspace_id', 'ws'),
    idCheck('mcp_connections_created_by_check', 'created_by', 'usr'),
    foreignKey({
      name: 'mcp_connections_workspace_fk',
      columns: [t.workspaceId, t.orgId],
      foreignColumns: [workspaces.id, workspaces.orgId],
    }).onDelete('restrict'),
    unique('mcp_connections_id_workspace_id_unique').on(t.id, t.workspaceId),
    uniqueIndex('mcp_connections_workspace_prefix_unique').on(t.workspaceId, t.prefix),
    index('mcp_connections_org_id_idx').on(t.orgId),
    check('mcp_connections_name_check', sql`length(${t.name}) between 3 and 100`),
    check('mcp_connections_prefix_check', sql.raw(`"prefix" ~ '^[a-z][a-z0-9_]{1,30}$'`)),
    check(
      'mcp_connections_url_check',
      sql.raw(`"url" ~ '^https?://[^/?#@]+(/[^#]*)?$' and length("url") <= 2000`),
    ),
    check(
      'mcp_connections_auth_kind_check',
      sql`${t.authKind} in ('none', 'bearer', 'oauth_client_credentials', 'oauth_authorization_code')`,
    ),
    check(
      'mcp_connections_config_enc_check',
      sql.raw(`"config_enc" ~ '^cv[0-9]+\\.[A-Za-z0-9_-]+$' and length("config_enc") <= 65536`),
    ),
    check('mcp_connections_status_check', sql`${t.status} in ('untested', 'connected', 'failed')`),
    check(
      'mcp_connections_server_check',
      sql`coalesce(length(${t.serverName}), 0) <= 200 and coalesce(length(${t.serverVersion}), 0) <= 50 and coalesce(length(${t.protocolVersion}), 0) <= 20`,
    ),
    check('mcp_connections_last_error_check', sql`coalesce(length(${t.lastError}), 0) <= 300`),
  ],
);

/** Tools of a connection. RLS: rows of `app.org_id` in `app.workspace_ids`. */
export const mcpTools = pgTable(
  'mcp_tools',
  {
    connectionId: text('connection_id').$type<McpConnectionId>().notNull(),
    /** The tool's name on the server. */
    name: text('name').notNull(),
    orgId: text('org_id')
      .$type<OrgId>()
      .notNull()
      .references(() => organisations.id, { onDelete: 'restrict' }),
    workspaceId: text('workspace_id').$type<WorkspaceId>().notNull(),
    title: text('title').notNull(),
    description: text('description').notNull().default(''),
    inputSchema: jsonb('input_schema').$type<Record<string, unknown>>().notNull(),
    outputSchema: jsonb('output_schema').$type<Record<string, unknown>>(),
    annotations: jsonb('annotations').$type<Record<string, unknown>>().notNull().default({}),
    /** Still listed by the server at the last test. */
    available: boolean('available').notNull().default(true),
    enabled: boolean('enabled').notNull().default(false),
    /** The connector contract, once the tool was enabled. */
    contractId: text('contract_id').$type<ContractId>(),
    /** The admin's tier; null means the tier from the annotations. */
    riskOverride: text('risk_override').$type<(typeof MCP_RISK_VALUES)[number]>(),
    /** Agents' calls wait for a person (a flow with an approval step) instead of running. */
    requireApproval: boolean('require_approval').notNull().default(false),
    /** D-223 to D-227: `mcpToolPolicySchema` JSON (redaction, locks, cache, limits). */
    policy: jsonb('policy').$type<Record<string, unknown>>().notNull().default({}),
    /**
     * D-305: a model-written summary of what the tool does (at most 10 words), made once after the
     * tool is first enabled and never rewritten. Null until then, or when the model's answer was
     * unusable; the palette then shortens the description instead.
     */
    summary: text('summary'),
    /** D-305: the provider and model the summary call used, and its usage (counted in usage.ts). */
    summaryProvider: text('summary_provider'),
    summaryModel: text('summary_model'),
    summaryTokensIn: integer('summary_tokens_in').notNull().default(0),
    summaryTokensOut: integer('summary_tokens_out').notNull().default(0),
    /** Integer micro-pence (D-118). */
    summaryCostMicroPence: bigint('summary_cost_micro_pence', { mode: 'number' })
      .notNull()
      .default(0),
    /** D-305: when the summary call answered; once set the tool is never summarised again. */
    summarisedAt: isoTimestamp('summarised_at'),
    ...timestamps(),
  },
  (t) => [
    primaryKey({ name: 'mcp_tools_pkey', columns: [t.connectionId, t.name] }),
    idCheck('mcp_tools_connection_id_check', 'connection_id', 'mcp'),
    idCheck('mcp_tools_org_id_check', 'org_id', 'org'),
    idCheck('mcp_tools_workspace_id_check', 'workspace_id', 'ws'),
    idCheck('mcp_tools_contract_id_check', 'contract_id', 'ctr'),
    foreignKey({
      name: 'mcp_tools_connection_fk',
      columns: [t.connectionId, t.workspaceId],
      foreignColumns: [mcpConnections.id, mcpConnections.workspaceId],
    }).onDelete('cascade'),
    foreignKey({
      name: 'mcp_tools_contract_fk',
      columns: [t.contractId, t.workspaceId],
      foreignColumns: [contracts.id, contracts.workspaceId],
    }).onDelete('restrict'),
    foreignKey({
      name: 'mcp_tools_workspace_fk',
      columns: [t.workspaceId, t.orgId],
      foreignColumns: [workspaces.id, workspaces.orgId],
    }).onDelete('restrict'),
    // The engine finds a connector contract's tool by contract.
    uniqueIndex('mcp_tools_contract_unique').on(t.contractId),
    index('mcp_tools_org_id_idx').on(t.orgId),
    check('mcp_tools_name_check', sql`length(${t.name}) between 1 and 128`),
    check('mcp_tools_title_check', sql`length(${t.title}) between 1 and 200`),
    check('mcp_tools_description_check', sql`length(${t.description}) <= 2000`),
    check(
      'mcp_tools_schemas_check',
      sql`jsonb_typeof(${t.inputSchema}) = 'object' and (${t.outputSchema} is null or jsonb_typeof(${t.outputSchema}) = 'object') and jsonb_typeof(${t.annotations}) = 'object'`,
    ),
    check(
      'mcp_tools_risk_override_check',
      sql`${t.riskOverride} is null or ${t.riskOverride} in ('low', 'medium', 'high')`,
    ),
    check('mcp_tools_enabled_check', sql`not ${t.enabled} or ${t.contractId} is not null`),
    check(
      'mcp_tools_policy_check',
      sql`jsonb_typeof(${t.policy}) = 'object' and length(${t.policy}::text) <= 65536`,
    ),
    check(
      'mcp_tools_summary_check',
      sql`coalesce(length(${t.summary}), 0) <= 80 and coalesce(length(${t.summaryModel}), 1) between 1 and 200 and ${t.summaryTokensIn} >= 0 and ${t.summaryTokensOut} >= 0 and ${t.summaryCostMicroPence} >= 0`,
    ),
    check(
      'mcp_tools_summary_provider_check',
      sql`${t.summaryProvider} is null or ${t.summaryProvider} in ('anthropic', 'openai', 'google', 'mistral', 'azure')`,
    ),
    // Nothing of a summary call is stored without the time it answered.
    check(
      'mcp_tools_summarised_check',
      sql`${t.summarisedAt} is not null or (${t.summary} is null and ${t.summaryProvider} is null and ${t.summaryModel} is null and ${t.summaryTokensIn} = 0 and ${t.summaryTokensOut} = 0 and ${t.summaryCostMicroPence} = 0)`,
    ),
  ],
);

/**
 * The key redaction hashes are keyed with, one per workspace (D-223). RLS: rows of `app.org_id`
 * in `app.workspace_ids`. Inserted once, never updated or deleted by the application.
 */
export const redactionKeys = pgTable(
  'redaction_keys',
  {
    workspaceId: text('workspace_id').$type<WorkspaceId>().primaryKey(),
    orgId: text('org_id')
      .$type<OrgId>()
      .notNull()
      .references(() => organisations.id, { onDelete: 'restrict' }),
    /** 32 random bytes (base64url) sealed by the vault. Never selected for display. */
    keyEnc: text('key_enc').notNull(),
    createdAt: isoTimestamp('created_at').notNull().default(sql`now()`),
  },
  (t) => [
    idCheck('redaction_keys_org_id_check', 'org_id', 'org'),
    idCheck('redaction_keys_workspace_id_check', 'workspace_id', 'ws'),
    foreignKey({
      name: 'redaction_keys_workspace_fk',
      columns: [t.workspaceId, t.orgId],
      foreignColumns: [workspaces.id, workspaces.orgId],
    }).onDelete('restrict'),
    index('redaction_keys_org_id_idx').on(t.orgId),
    check(
      'redaction_keys_key_enc_check',
      sql.raw(`"key_enc" ~ '^cv[0-9]+\\.[A-Za-z0-9_-]+$' and length("key_enc") <= 4096`),
    ),
  ],
);
