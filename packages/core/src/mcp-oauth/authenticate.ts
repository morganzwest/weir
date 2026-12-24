// Authenticating a workspace MCP server request by OAuth access token (SPEC FR-111, SEC-04, D-264,
// D-265). The api calls authenticateMcpAccessToken() with the bearer token, runs the request in
// mcpOAuthRequestContext() (as the person who authorised the client, in the grant's workspace
// only) and records the use.

import {
  findOAuthTokenByPrefix,
  type OAuthClientId,
  type OAuthGrantId,
  type OAuthTokenCredential,
  type OrgId,
  oauthClients,
  oauthGrants,
  schema,
  type TenantCtx,
  type UserId,
  type WorkspaceId,
  withTenant,
} from '@weir/db';
import type { Principal } from '@weir/gateway';
import {
  type EventSource,
  isWeirCliClient,
  MCP_OAUTH_SECRET_PATTERNS,
  type McpOAuthScope,
  mcpOAuthPrefix,
} from '@weir/schemas';
import { span } from '@weir/telemetry';
import { and, eq, isNull, lt, or } from 'drizzle-orm';
import { LAST_USED_RESOLUTION_MS } from '../api-keys/authenticate';
import { userActor } from '../identity/tenancy';
import { grantScopes, grantTenant, personMayAuthorise } from './grants';
import { mcpOAuthSecretMatches } from './secret';

const { users } = schema;

/** A grant whose access token passed authentication. Carries no secret or hash. */
export interface AuthenticatedMcpGrant {
  grantId: OAuthGrantId;
  orgId: OrgId;
  workspaceId: WorkspaceId;
  clientId: OAuthClientId;
  clientName: string;
  userId: UserId;
  userName: string;
  scopes: McpOAuthScope[];
}

/**
 * `invalid`: malformed, unknown or wrong token (never told apart). `expired` and `revoked` are
 * reported only when the token matched. `revoked` also covers a person who may no longer authorise
 * clients in that workspace (removed, demoted, or the workspace archived).
 */
export type McpAccessTokenFailure = 'invalid' | 'expired' | 'revoked';

export type McpAccessTokenResult =
  | { ok: true; grant: AuthenticatedMcpGrant }
  | { ok: false; reason: McpAccessTokenFailure };

/** Compared against when no token has the presented prefix, so every failure costs the same. */
const DUMMY_HASH = '0'.repeat(64);

/** Decides a presented token against the stored credential for its prefix (or null). Pure. */
export function evaluateMcpAccessToken(
  token: string,
  credential: OAuthTokenCredential | null,
  now: Date,
): { ok: true; credential: OAuthTokenCredential } | { ok: false; reason: McpAccessTokenFailure } {
  const matches = mcpOAuthSecretMatches(token, credential?.secretHash ?? DUMMY_HASH);
  if (!credential || !matches || credential.kind !== 'access')
    return { ok: false, reason: 'invalid' };
  if (credential.status !== 'active' || credential.grantStatus !== 'active') {
    return { ok: false, reason: 'revoked' };
  }
  if (Date.parse(credential.expiresAt) <= now.getTime()) return { ok: false, reason: 'expired' };
  return { ok: true, credential };
}

/** Looks up the access token named by its prefix and decides it (D-264, D-265). */
export async function authenticateMcpAccessToken(
  token: string,
  deps: { now: () => Date },
): Promise<McpAccessTokenResult> {
  return span('mcp_oauth.authenticate', {}, async (s) => {
    // The format is public, so refusing malformed tokens early reveals nothing.
    if (!MCP_OAUTH_SECRET_PATTERNS.access.test(token)) return { ok: false, reason: 'invalid' };
    const decided = evaluateMcpAccessToken(
      token,
      await findOAuthTokenByPrefix(mcpOAuthPrefix(token)),
      deps.now(),
    );
    if (!decided.ok) {
      s.setAttribute('weir.oauth.result', decided.reason);
      return decided;
    }
    const credential = decided.credential;
    // D-345: a Weir CLI token acts on API v1 only, never on the MCP server.
    if (isWeirCliClient(credential.clientId)) {
      s.setAttribute('weir.oauth.result', 'cli_token');
      return { ok: false, reason: 'invalid' };
    }
    const tenant = grantTenant(credential, { kind: 'system', id: 'mcp-oauth', label: 'Weir' });
    const grant = await withTenant(tenant, async (tx) => {
      if (
        !(await personMayAuthorise(tx, credential.orgId, credential.workspaceId, credential.userId))
      ) {
        return null;
      }
      const [row] = await tx
        .select({ clientName: oauthClients.name, userName: users.name })
        .from(oauthGrants)
        .innerJoin(oauthClients, eq(oauthClients.id, oauthGrants.clientId))
        .innerJoin(users, eq(users.id, oauthGrants.userId))
        .where(
          and(
            eq(oauthGrants.id, credential.grantId),
            eq(oauthGrants.workspaceId, credential.workspaceId),
          ),
        )
        .limit(1);
      return row ?? null;
    });
    if (!grant) {
      s.setAttribute('weir.oauth.result', 'revoked');
      return { ok: false, reason: 'revoked' };
    }
    s.setAttributes({
      'weir.oauth.result': 'ok',
      'weir.org_id': credential.orgId,
      'weir.workspace_id': credential.workspaceId,
    });
    return {
      ok: true,
      grant: {
        grantId: credential.grantId,
        orgId: credential.orgId,
        workspaceId: credential.workspaceId,
        clientId: credential.clientId,
        clientName: grant.clientName,
        userId: credential.userId,
        userName: grant.userName,
        scopes: grantScopes(credential.scopes),
      },
    };
  });
}

export interface McpOAuthRequestContext {
  /** The grant's workspace only, as the person who authorised the client. */
  tenant: TenantCtx;
  /** What the gateway's Authentication check binds to the source (D-265). */
  principal: Extract<Principal, { kind: 'oauth' }>;
  /** Event source for the contract events the client publishes: the grant, named for people. */
  source: EventSource & { kind: 'mcp'; id: OAuthGrantId };
}

/** How a request authenticated by an OAuth access token acts (D-265). */
export function mcpOAuthRequestContext(grant: AuthenticatedMcpGrant): McpOAuthRequestContext {
  return {
    tenant: {
      orgId: grant.orgId,
      workspaceIds: [grant.workspaceId],
      userId: grant.userId,
      actor: userActor(grant.userId, grant.userName),
    },
    principal: {
      kind: 'oauth',
      grantId: grant.grantId,
      userId: grant.userId,
      workspaceId: grant.workspaceId,
    },
    source: {
      kind: 'mcp',
      id: grant.grantId,
      label: `${grant.clientName} for ${grant.userName}`.slice(0, 200),
    },
  };
}

/**
 * Records that the grant was just used, unless that was already recorded in the last minute
 * (as API keys, D-86). Returns whether a row was updated.
 */
export async function recordMcpGrantUse(grant: AuthenticatedMcpGrant, now: Date): Promise<boolean> {
  const { tenant } = mcpOAuthRequestContext(grant);
  const threshold = new Date(now.getTime() - LAST_USED_RESOLUTION_MS).toISOString();
  const updated = await withTenant(tenant, (tx) =>
    tx
      .update(oauthGrants)
      .set({ lastUsedAt: now.toISOString() })
      .where(
        and(
          eq(oauthGrants.id, grant.grantId),
          eq(oauthGrants.workspaceId, grant.workspaceId),
          or(isNull(oauthGrants.lastUsedAt), lt(oauthGrants.lastUsedAt, threshold)),
        ),
      )
      .returning({ id: oauthGrants.id }),
  );
  return updated.length === 1;
}
