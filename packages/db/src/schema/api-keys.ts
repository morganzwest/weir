// API keys (SPEC §10 `api_keys`, FR-110, SEC-04, D-39, D-41, D-86). Row level security, grants, the
// updated_at trigger and the pre-authentication lookup function are hand-written in the migration
// (migrations/0004_*.sql); see BUILD_PLAN §3.1.
//
// The secret itself is never stored: only `sha256(secret)` (hex) and its first 12 characters
// (`prefix`, unique across Weir) for lookup. weir_app may change only the lifecycle columns
// (status, revocation, last use); prefix, hash, scopes and expiry are fixed at creation.

import { sql } from 'drizzle-orm';
import { check, foreignKey, index, pgTable, text, uniqueIndex } from 'drizzle-orm/pg-core';
import type { ApiKeyId, OrgId, UserId, WorkspaceId } from '../ids';
import { users } from './auth';
import { typeIdCheck as idCheck, isoTimestamp, timestamps } from './columns';
import { organisations, workspaces } from './core';

const SCOPES =
  "'events:write', 'contracts:call', 'runs:read', 'runs:write', 'approvals:write', 'ledger:read', " +
  "'flows:read', 'flows:write', 'flows:publish'";

/** Workspace API keys. RLS: rows of `app.org_id` in `app.workspace_ids`. */
export const apiKeys = pgTable(
  'api_keys',
  {
    id: text('id').$type<ApiKeyId>().primaryKey(),
    orgId: text('org_id')
      .$type<OrgId>()
      .notNull()
      .references(() => organisations.id, { onDelete: 'restrict' }),
    workspaceId: text('workspace_id').$type<WorkspaceId>().notNull(),
    name: text('name').notNull(),
    /** First 12 characters of the secret (`cdt_` + 8), shown as "{prefix}…" (SEC-04, D-86). */
    prefix: text('prefix').notNull(),
    /** Lower-case hex SHA-256 of the whole secret (SEC-04). */
    secretHash: text('secret_hash').notNull(),
    /** API_KEY_SCOPES in @weir/schemas, canonical order, no duplicates. */
    scopes: text('scopes').array().notNull(),
    /** D-41: null means every active contract; a list restricts `contracts:call` (T7.6). */
    contractNames: text('contract_names').array(),
    /** Null means the key never expires (FR-110 "never with warning"). */
    expiresAt: isoTimestamp('expires_at'),
    /** Updated at most once a minute by the api (D-86). */
    lastUsedAt: isoTimestamp('last_used_at'),
    status: text('status').$type<'active' | 'revoked'>().notNull().default('active'),
    createdBy: text('created_by')
      .$type<UserId>()
      .references(() => users.id, { onDelete: 'set null' }),
    revokedAt: isoTimestamp('revoked_at'),
    revokedBy: text('revoked_by')
      .$type<UserId>()
      .references(() => users.id, { onDelete: 'set null' }),
    ...timestamps(),
  },
  (t) => [
    idCheck('api_keys_id_check', 'id', 'key'),
    idCheck('api_keys_org_id_check', 'org_id', 'org'),
    idCheck('api_keys_workspace_id_check', 'workspace_id', 'ws'),
    idCheck('api_keys_created_by_check', 'created_by', 'usr'),
    idCheck('api_keys_revoked_by_check', 'revoked_by', 'usr'),
    foreignKey({
      name: 'api_keys_workspace_fk',
      columns: [t.workspaceId, t.orgId],
      foreignColumns: [workspaces.id, workspaces.orgId],
    }).onDelete('restrict'),
    // Lookups by prefix happen before the tenant is known, so the prefix is unique across Weir.
    uniqueIndex('api_keys_prefix_unique').on(t.prefix),
    index('api_keys_workspace_idx').on(t.workspaceId, t.createdAt.desc()),
    index('api_keys_org_id_idx').on(t.orgId),
    check('api_keys_name_check', sql`length(${t.name}) between 1 and 100`),
    check('api_keys_prefix_check', sql.raw(`"prefix" ~ '^cdt_[0-9a-hjkmnp-tv-z]{8}$'`)),
    check('api_keys_secret_hash_check', sql.raw(`"secret_hash" ~ '^[0-9a-f]{64}$'`)),
    check(
      'api_keys_scopes_check',
      sql.raw(`cardinality("scopes") >= 1 and "scopes" <@ array[${SCOPES}]::text[]`),
    ),
    check(
      'api_keys_contract_names_check',
      sql`${t.contractNames} is null or cardinality(${t.contractNames}) >= 1`,
    ),
    check('api_keys_status_check', sql`${t.status} in ('active', 'revoked')`),
    // A revoked key always says when; an active one never does.
    check('api_keys_revoked_check', sql`(${t.status} = 'revoked') = (${t.revokedAt} is not null)`),
  ],
);
