// OAuth 2.1 for the workspace MCP server (SPEC FR-111, SEC-04, D-263, D-264). Row level security,
// grants, the updated_at triggers and the pre-authentication lookup functions are hand-written in
// the migration (migrations/0044_mcp_oauth.sql); see BUILD_PLAN §3.1.
//
// - oauth_clients: MCP clients that registered themselves (RFC 7591) before any tenant is known.
//   Global, no tenant data: a name, redirect URIs and, for confidential clients, the SHA-256 of the
//   client secret. weir_app may only insert; reads go through oauth_client_lookup(id).
// - The Weir CLI (D-345) is one more client, seeded by migration 0069 with a fixed ID; its grants
//   scope API v1 instead of /mcp.
// - oauth_grants: one person's consent for one client in one workspace, with the authorization
//   code it was issued (hash only), and its lifecycle. Workspace-scoped.
// - oauth_tokens: access and refresh tokens of a grant (hash and 12-character prefix only).
//   Workspace-scoped. Rotated refresh tokens stay until they expire so reuse is detected.

import { sql } from 'drizzle-orm';
import { check, foreignKey, index, pgTable, text, unique, uniqueIndex } from 'drizzle-orm/pg-core';
import type { OAuthClientId, OAuthGrantId, OAuthTokenId, OrgId, UserId, WorkspaceId } from '../ids';
import { users } from './auth';
import { typeIdCheck as idCheck, isoTimestamp, timestamps } from './columns';
import { organisations, workspaces } from './core';

export const OAUTH_AUTH_METHOD_VALUES = [
  'none',
  'client_secret_post',
  'client_secret_basic',
] as const;
export const OAUTH_GRANT_STATUS_VALUES = ['active', 'revoked'] as const;
export const OAUTH_TOKEN_KIND_VALUES = ['access', 'refresh'] as const;
export const OAUTH_TOKEN_STATUS_VALUES = ['active', 'rotated', 'revoked'] as const;

const HASH = `'^[0-9a-f]{64}$'`;

/** Registered MCP clients (RFC 7591). Global: no org_id, no RLS; insert-only for weir_app. */
export const oauthClients = pgTable(
  'oauth_clients',
  {
    /** Also the public `client_id`. */
    id: text('id').$type<OAuthClientId>().primaryKey(),
    name: text('name').notNull(),
    redirectUris: text('redirect_uris').array().notNull(),
    authMethod: text('auth_method').$type<(typeof OAUTH_AUTH_METHOD_VALUES)[number]>().notNull(),
    /** Lower-case hex SHA-256 of the client secret; null for public clients (`none`). */
    secretHash: text('secret_hash'),
    grantTypes: text('grant_types').array().notNull(),
    ...timestamps(),
  },
  (t) => [
    idCheck('oauth_clients_id_check', 'id', 'ocl'),
    check('oauth_clients_name_check', sql`length(${t.name}) between 1 and 100`),
    check(
      'oauth_clients_redirect_uris_check',
      sql`cardinality(${t.redirectUris}) between 1 and 10 and length(array_to_string(${t.redirectUris}, ' ')) <= 20000`,
    ),
    check(
      'oauth_clients_auth_method_check',
      sql`${t.authMethod} in ('none', 'client_secret_post', 'client_secret_basic')`,
    ),
    // A public client has no secret; a confidential one always has one.
    check(
      'oauth_clients_secret_check',
      sql.raw(
        `("auth_method" = 'none') = ("secret_hash" is null) and ("secret_hash" is null or "secret_hash" ~ ${HASH})`,
      ),
    ),
    check(
      'oauth_clients_grant_types_check',
      sql`${t.grantTypes} <@ array['authorization_code', 'refresh_token']::text[] and 'authorization_code' = any(${t.grantTypes})`,
    ),
  ],
);

/** One consent: a person let a client call contracts in one workspace (D-265). */
export const oauthGrants = pgTable(
  'oauth_grants',
  {
    id: text('id').$type<OAuthGrantId>().primaryKey(),
    orgId: text('org_id')
      .$type<OrgId>()
      .notNull()
      .references(() => organisations.id, { onDelete: 'restrict' }),
    workspaceId: text('workspace_id').$type<WorkspaceId>().notNull(),
    clientId: text('client_id')
      .$type<OAuthClientId>()
      .notNull()
      .references(() => oauthClients.id, { onDelete: 'restrict' }),
    /** The person the client acts as. */
    userId: text('user_id')
      .$type<UserId>()
      .notNull()
      .references(() => users.id, { onDelete: 'cascade' }),
    /** MCP_OAUTH_SCOPES, canonical order. */
    scopes: text('scopes').array().notNull(),
    status: text('status')
      .$type<(typeof OAUTH_GRANT_STATUS_VALUES)[number]>()
      .notNull()
      .default('active'),
    /** First 12 characters of the authorization code, unique across Weir (SEC-04 style). */
    codePrefix: text('code_prefix').notNull(),
    /** Lower-case hex SHA-256 of the whole code. Never readable by weir_app. */
    codeHash: text('code_hash').notNull(),
    /** PKCE S256 challenge (RFC 7636): base64url SHA-256 of the client's verifier. */
    codeChallenge: text('code_challenge').notNull(),
    /** The registered redirect URI the code was sent to; the token request must repeat it. */
    redirectUri: text('redirect_uri').notNull(),
    codeExpiresAt: isoTimestamp('code_expires_at').notNull(),
    /** Set when the code was exchanged; a second exchange revokes the grant (RFC 6749 §4.1.2). */
    codeUsedAt: isoTimestamp('code_used_at'),
    /** Updated at most once a minute by the api (as API keys, D-86). */
    lastUsedAt: isoTimestamp('last_used_at'),
    revokedAt: isoTimestamp('revoked_at'),
    revokedBy: text('revoked_by')
      .$type<UserId>()
      .references(() => users.id, { onDelete: 'set null' }),
    /** Weir CLI grants only (D-345): the OS family and CLI version it reported at sign-in. */
    cliOs: text('cli_os'),
    cliVersion: text('cli_version'),
    ...timestamps(),
  },
  (t) => [
    idCheck('oauth_grants_id_check', 'id', 'ogr'),
    idCheck('oauth_grants_org_id_check', 'org_id', 'org'),
    idCheck('oauth_grants_workspace_id_check', 'workspace_id', 'ws'),
    idCheck('oauth_grants_client_id_check', 'client_id', 'ocl'),
    idCheck('oauth_grants_user_id_check', 'user_id', 'usr'),
    idCheck('oauth_grants_revoked_by_check', 'revoked_by', 'usr'),
    foreignKey({
      name: 'oauth_grants_workspace_fk',
      columns: [t.workspaceId, t.orgId],
      foreignColumns: [workspaces.id, workspaces.orgId],
    }).onDelete('restrict'),
    // Codes are looked up before the tenant is known, so the prefix is unique across Weir.
    uniqueIndex('oauth_grants_code_prefix_unique').on(t.codePrefix),
    unique('oauth_grants_id_workspace_id_unique').on(t.id, t.workspaceId),
    index('oauth_grants_workspace_idx').on(t.workspaceId, t.status, t.createdAt.desc()),
    index('oauth_grants_org_id_idx').on(t.orgId),
    index('oauth_grants_client_idx').on(t.clientId),
    check(
      'oauth_grants_scopes_check',
      sql`cardinality(${t.scopes}) >= 1 and ${t.scopes} <@ array['events:write', 'contracts:call', 'runs:read', 'runs:write', 'approvals:write', 'ledger:read', 'flows:read', 'flows:write', 'flows:publish']::text[]`,
    ),
    check(
      'oauth_grants_cli_os_check',
      sql`${t.cliOs} is null or ${t.cliOs} in ('macos', 'windows', 'linux', 'other')`,
    ),
    check(
      'oauth_grants_cli_version_check',
      sql`${t.cliVersion} is null or length(${t.cliVersion}) between 1 and 32`,
    ),
    check('oauth_grants_status_check', sql`${t.status} in ('active', 'revoked')`),
    check(
      'oauth_grants_revoked_check',
      sql`(${t.status} = 'revoked') = (${t.revokedAt} is not null)`,
    ),
    check(
      'oauth_grants_code_prefix_check',
      sql.raw(`"code_prefix" ~ '^wac_[0-9a-hjkmnp-tv-z]{8}$'`),
    ),
    check('oauth_grants_code_hash_check', sql.raw(`"code_hash" ~ ${HASH}`)),
    check('oauth_grants_code_challenge_check', sql.raw(`"code_challenge" ~ '^[A-Za-z0-9_-]{43}$'`)),
    check('oauth_grants_redirect_uri_check', sql`length(${t.redirectUri}) between 1 and 2000`),
  ],
);

/** Access and refresh tokens of a grant (D-264). */
export const oauthTokens = pgTable(
  'oauth_tokens',
  {
    id: text('id').$type<OAuthTokenId>().primaryKey(),
    orgId: text('org_id')
      .$type<OrgId>()
      .notNull()
      .references(() => organisations.id, { onDelete: 'restrict' }),
    workspaceId: text('workspace_id').$type<WorkspaceId>().notNull(),
    grantId: text('grant_id').$type<OAuthGrantId>().notNull(),
    kind: text('kind').$type<(typeof OAUTH_TOKEN_KIND_VALUES)[number]>().notNull(),
    /** First 12 characters of the token (`wat_` or `wrt_` and 8 more), unique across Weir. */
    prefix: text('prefix').notNull(),
    /** Lower-case hex SHA-256 of the whole token. Never readable by weir_app. */
    secretHash: text('secret_hash').notNull(),
    status: text('status')
      .$type<(typeof OAUTH_TOKEN_STATUS_VALUES)[number]>()
      .notNull()
      .default('active'),
    expiresAt: isoTimestamp('expires_at').notNull(),
    ...timestamps(),
  },
  (t) => [
    idCheck('oauth_tokens_id_check', 'id', 'otk'),
    idCheck('oauth_tokens_org_id_check', 'org_id', 'org'),
    idCheck('oauth_tokens_workspace_id_check', 'workspace_id', 'ws'),
    idCheck('oauth_tokens_grant_id_check', 'grant_id', 'ogr'),
    foreignKey({
      name: 'oauth_tokens_workspace_fk',
      columns: [t.workspaceId, t.orgId],
      foreignColumns: [workspaces.id, workspaces.orgId],
    }).onDelete('restrict'),
    // A token lives in its grant's workspace; removing a grant removes its tokens.
    foreignKey({
      name: 'oauth_tokens_grant_fk',
      columns: [t.grantId, t.workspaceId],
      foreignColumns: [oauthGrants.id, oauthGrants.workspaceId],
    }).onDelete('cascade'),
    uniqueIndex('oauth_tokens_prefix_unique').on(t.prefix),
    index('oauth_tokens_grant_idx').on(t.grantId, t.kind, t.status),
    index('oauth_tokens_org_id_idx').on(t.orgId),
    check('oauth_tokens_kind_check', sql`${t.kind} in ('access', 'refresh')`),
    check(
      'oauth_tokens_prefix_check',
      sql.raw(
        `("kind" = 'access' and "prefix" ~ '^wat_[0-9a-hjkmnp-tv-z]{8}$') or ("kind" = 'refresh' and "prefix" ~ '^wrt_[0-9a-hjkmnp-tv-z]{8}$')`,
      ),
    ),
    check('oauth_tokens_secret_hash_check', sql.raw(`"secret_hash" ~ ${HASH}`)),
    check('oauth_tokens_status_check', sql`${t.status} in ('active', 'rotated', 'revoked')`),
    // Only refresh tokens are rotated.
    check('oauth_tokens_rotated_check', sql`${t.status} <> 'rotated' or ${t.kind} = 'refresh'`),
  ],
);
