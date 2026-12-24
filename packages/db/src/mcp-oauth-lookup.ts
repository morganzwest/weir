// Pre-authentication reads and the one global write of the workspace MCP server's OAuth (SPEC
// FR-111, SEC-04, D-86 pattern, D-263, D-264). They happen before any tenant is known:
//
// - registering a client (RFC 7591) inserts into oauth_clients, a global table with no tenant data
//   (weir_app may insert it and read everything but the secret hash);
// - the token and revocation endpoints look up a client, an authorization code or a token by its
//   public ID or 12-character prefix through the oauth_client_lookup(), oauth_code_lookup() and
//   oauth_token_lookup() SECURITY DEFINER functions (migration 0044), which return at most the one
//   row with that exact ID or prefix, hash included for a constant-time comparison.
//
// Every other query on these tables goes through withTenant().

import { appDatabase } from './client';
import type { OAuthClientId, OAuthGrantId, OAuthTokenId, OrgId, UserId, WorkspaceId } from './ids';
import { toIsoUtc } from './schema/columns';

/** A registered MCP client, with the hash of its secret (null for public clients). */
export interface OAuthClientCredential {
  id: OAuthClientId;
  name: string;
  redirectUris: string[];
  authMethod: string;
  secretHash: string | null;
  grantTypes: string[];
}

/** What a new client registration stores (the secret only as its hash). */
export interface NewOAuthClient {
  id: OAuthClientId;
  name: string;
  redirectUris: string[];
  authMethod: string;
  secretHash: string | null;
  grantTypes: string[];
}

/** The grant an authorization code names, with the code's hash and PKCE challenge. */
export interface OAuthCodeCredential {
  grantId: OAuthGrantId;
  orgId: OrgId;
  workspaceId: WorkspaceId;
  clientId: OAuthClientId;
  userId: UserId;
  scopes: string[];
  status: string;
  codeHash: string;
  codeChallenge: string;
  redirectUri: string;
  /** ISO 8601 UTC. */
  codeExpiresAt: string;
  /** ISO 8601 UTC, or null while the code is unused. */
  codeUsedAt: string | null;
}

/** An access or refresh token with its grant's state. */
export interface OAuthTokenCredential {
  id: OAuthTokenId;
  orgId: OrgId;
  workspaceId: WorkspaceId;
  grantId: OAuthGrantId;
  kind: string;
  secretHash: string;
  status: string;
  /** ISO 8601 UTC. */
  expiresAt: string;
  grantStatus: string;
  clientId: OAuthClientId;
  userId: UserId;
  scopes: string[];
}

/** Registers a client (RFC 7591). The only write that happens before any tenant is known. */
export async function insertOAuthClient(client: NewOAuthClient): Promise<void> {
  const db = await appDatabase();
  // No RETURNING: weir_app cannot read the secret hash back.
  await db.$client.query(
    `insert into oauth_clients (id, name, redirect_uris, auth_method, secret_hash, grant_types)
     values ($1, $2, $3, $4, $5, $6)`,
    [
      client.id,
      client.name,
      client.redirectUris,
      client.authMethod,
      client.secretHash,
      client.grantTypes,
    ],
  );
}

interface ClientRow {
  id: string;
  name: string;
  redirect_uris: string[];
  auth_method: string;
  secret_hash: string | null;
  grant_types: string[];
}

/** The client with this ID, or null. Malformed IDs give null without touching the table. */
export async function findOAuthClient(id: string): Promise<OAuthClientCredential | null> {
  const db = await appDatabase();
  const result = await db.$client.query<ClientRow>(
    'select id, name, redirect_uris, auth_method, secret_hash, grant_types from oauth_client_lookup($1)',
    [id],
  );
  const row = result.rows[0];
  if (!row) return null;
  return {
    id: row.id as OAuthClientId,
    name: row.name,
    redirectUris: row.redirect_uris,
    authMethod: row.auth_method,
    secretHash: row.secret_hash,
    grantTypes: row.grant_types,
  };
}

interface CodeRow {
  id: string;
  org_id: string;
  workspace_id: string;
  client_id: string;
  user_id: string;
  scopes: string[];
  status: string;
  code_hash: string;
  code_challenge: string;
  redirect_uri: string;
  code_expires_at: Date | string;
  code_used_at: Date | string | null;
}

/** The grant whose authorization code has this prefix, in any tenant, or null. */
export async function findOAuthCodeByPrefix(prefix: string): Promise<OAuthCodeCredential | null> {
  const db = await appDatabase();
  const result = await db.$client.query<CodeRow>(
    `select id, org_id, workspace_id, client_id, user_id, scopes, status, code_hash,
            code_challenge, redirect_uri, code_expires_at, code_used_at
       from oauth_code_lookup($1)`,
    [prefix],
  );
  const row = result.rows[0];
  if (!row) return null;
  return {
    grantId: row.id as OAuthGrantId,
    orgId: row.org_id as OrgId,
    workspaceId: row.workspace_id as WorkspaceId,
    clientId: row.client_id as OAuthClientId,
    userId: row.user_id as UserId,
    scopes: row.scopes,
    status: row.status,
    codeHash: row.code_hash,
    codeChallenge: row.code_challenge,
    redirectUri: row.redirect_uri,
    codeExpiresAt: toIsoUtc(row.code_expires_at),
    codeUsedAt: row.code_used_at === null ? null : toIsoUtc(row.code_used_at),
  };
}

interface TokenRow {
  id: string;
  org_id: string;
  workspace_id: string;
  grant_id: string;
  kind: string;
  secret_hash: string;
  status: string;
  expires_at: Date | string;
  grant_status: string;
  client_id: string;
  user_id: string;
  scopes: string[];
}

/** The access or refresh token with this prefix and its grant, in any tenant, or null. */
export async function findOAuthTokenByPrefix(prefix: string): Promise<OAuthTokenCredential | null> {
  const db = await appDatabase();
  const result = await db.$client.query<TokenRow>(
    `select id, org_id, workspace_id, grant_id, kind, secret_hash, status, expires_at,
            grant_status, client_id, user_id, scopes
       from oauth_token_lookup($1)`,
    [prefix],
  );
  const row = result.rows[0];
  if (!row) return null;
  return {
    id: row.id as OAuthTokenId,
    orgId: row.org_id as OrgId,
    workspaceId: row.workspace_id as WorkspaceId,
    grantId: row.grant_id as OAuthGrantId,
    kind: row.kind,
    secretHash: row.secret_hash,
    status: row.status,
    expiresAt: toIsoUtc(row.expires_at),
    grantStatus: row.grant_status,
    clientId: row.client_id as OAuthClientId,
    userId: row.user_id as UserId,
    scopes: row.scopes,
  };
}
