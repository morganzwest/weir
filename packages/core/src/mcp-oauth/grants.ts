// Shared steps of the MCP OAuth services (D-264, D-265, D-266): the tenant a grant's work runs in,
// whether the person behind a grant may still authorise clients, revoking a grant with its tokens
// (with the ledger entry), and issuing a token pair.

import { roleCan } from '@weir/auth/authz';
import {
  members,
  newId,
  type OAuthClientId,
  type OAuthGrantId,
  type OrgId,
  oauthGrants,
  oauthTokens,
  type TenantCtx,
  type Tx,
  type UserId,
  type WorkspaceId,
  workspaces,
} from '@weir/db';
import { append, type LedgerInput } from '@weir/ledger';
import {
  CLI_OAUTH_SCOPES,
  type CliOAuthScope,
  isWeirCliClient,
  MCP_OAUTH_LIFETIMES,
  type McpOAuthScope,
  mcpOAuthPrefix,
  redirectHost,
} from '@weir/schemas';
import { and, eq, isNull, lt, ne } from 'drizzle-orm';
import type { RandomBytes } from '../api-keys/secret';
import { generateMcpOAuthSecret, hashMcpOAuthSecret } from './secret';

/** Who the ledger names when Weir revokes a grant by itself (a reused code or refresh token). */
export const MCP_OAUTH_SYSTEM_ACTOR = { kind: 'system', id: 'mcp-oauth', label: 'Weir' } as const;

/** The tenant of one grant's workspace, acting as `actor`. */
export function grantTenant(
  grant: { orgId: OrgId; workspaceId: WorkspaceId; userId?: UserId },
  actor: TenantCtx['actor'],
): TenantCtx {
  return {
    orgId: grant.orgId,
    workspaceIds: [grant.workspaceId],
    ...(grant.userId ? { userId: grant.userId } : {}),
    actor,
  };
}

/** The ledger actor for what a client does through the token or revocation endpoint. */
export const clientActor = (client: { id: OAuthClientId; name: string }) => ({
  kind: 'mcp_client',
  id: client.id,
  label: client.name,
});

/**
 * The role of `userId` in this workspace's organisation while they are an active member and the
 * workspace is not archived, else null.
 */
export async function activeMemberRole(
  tx: Tx,
  orgId: OrgId,
  workspaceId: WorkspaceId,
  userId: UserId,
): Promise<string | null> {
  const [member] = await tx
    .select({ role: members.role })
    .from(members)
    .where(and(eq(members.orgId, orgId), eq(members.userId, userId), eq(members.status, 'active')))
    .limit(1);
  if (!member) return null;
  const [workspace] = await tx
    .select({ id: workspaces.id })
    .from(workspaces)
    .where(
      and(
        eq(workspaces.id, workspaceId),
        eq(workspaces.orgId, orgId),
        isNull(workspaces.archivedAt),
      ),
    )
    .limit(1);
  return workspace ? member.role : null;
}

/**
 * Whether `userId` may still use a grant of `clientId` in this workspace. MCP clients: an active
 * member whose role may create API keys (D-265). The Weir CLI: any active member (D-346), whose
 * role then limits each request. A grant whose person was removed, demoted or whose workspace was
 * archived stops working at once.
 */
export async function personMayAuthorise(
  tx: Tx,
  orgId: OrgId,
  workspaceId: WorkspaceId,
  userId: UserId,
  clientId?: OAuthClientId,
): Promise<boolean> {
  const role = await activeMemberRole(tx, orgId, workspaceId, userId);
  if (role === null) return false;
  return clientId !== undefined && isWeirCliClient(clientId)
    ? roleCan(role, 'runs:read')
    : roleCan(role, 'api_keys:manage');
}

/** Why a grant was revoked, as `mcp_client.revoked` records it (D-266). */
export type McpGrantRevokeReason =
  | 'person'
  | 'client'
  | 'code_reused'
  | 'refresh_token_reused'
  | 'admin'
  | 'expired';

/** What the ledger says about the client. Never a secret. */
export interface GrantLedgerFacts {
  id: OAuthGrantId;
  workspaceId: WorkspaceId;
  clientId: OAuthClientId;
  clientName: string;
  redirectUri: string;
  scopes: readonly string[];
}

/** What a CLI session's ledger entries add (D-345): how it signed in and from what. */
export interface CliLedgerFacts {
  os: string;
  cliVersion: string | null;
}

/** CLI revocation reasons as the plan names them: the CLI's own revoke is a logout. */
const cliReason = (reason: McpGrantRevokeReason): string =>
  reason === 'client' ? 'logout' : reason === 'code_reused' ? 'refresh_token_reused' : reason;

/**
 * The `mcp_client.authorized` and `mcp_client.revoked` entries (D-266), or for the Weir CLI
 * `cli_session.authorized` and `cli_session.revoked` (D-345): method, scopes, CLI version and OS
 * family, never a host name or address.
 */
export function grantLedgerEntry(
  type: 'mcp_client.authorized' | 'mcp_client.revoked',
  grant: GrantLedgerFacts,
  actor: LedgerInput['actor'],
  reason?: McpGrantRevokeReason,
  cli?: CliLedgerFacts,
): LedgerInput {
  if (isWeirCliClient(grant.clientId)) {
    const authorized = type === 'mcp_client.authorized';
    return {
      workspaceId: grant.workspaceId,
      type: authorized ? 'cli_session.authorized' : 'cli_session.revoked',
      actor,
      subject: { kind: 'cli_session', id: grant.id },
      summary: authorized
        ? `Signed in to the Weir CLI with ${grant.scopes.join(', ')}`
        : 'Weir CLI session ended',
      payload: {
        method: 'browser',
        scopes: [...grant.scopes],
        ...(cli ? { os: cli.os, cliVersion: cli.cliVersion } : {}),
        ...(reason ? { reason: cliReason(reason) } : {}),
      },
    };
  }
  return {
    workspaceId: grant.workspaceId,
    type,
    actor,
    subject: { kind: 'mcp_client', id: grant.id },
    summary:
      type === 'mcp_client.authorized'
        ? `MCP client authorised with ${grant.scopes.join(', ')}`
        : 'MCP client access revoked',
    payload: {
      clientId: grant.clientId,
      clientName: grant.clientName,
      redirectHost: redirectHost(grant.redirectUri),
      scopes: [...grant.scopes],
      ...(reason ? { reason } : {}),
    },
  };
}

/**
 * Revokes an active grant and every token it issued, and writes `mcp_client.revoked`. Returns
 * false when the grant was already revoked (nothing is written then).
 */
export async function revokeGrant(
  tx: Tx,
  tenant: TenantCtx,
  grant: GrantLedgerFacts,
  reason: McpGrantRevokeReason,
  revokedBy: UserId | null,
  now: Date,
): Promise<boolean> {
  const revoked = await tx
    .update(oauthGrants)
    .set({ status: 'revoked', revokedAt: now.toISOString(), revokedBy })
    .where(
      and(
        eq(oauthGrants.id, grant.id),
        eq(oauthGrants.workspaceId, grant.workspaceId),
        eq(oauthGrants.status, 'active'),
      ),
    )
    .returning({ id: oauthGrants.id });
  if (revoked.length === 0) return false;
  await tx
    .update(oauthTokens)
    .set({ status: 'revoked' })
    .where(
      and(
        eq(oauthTokens.grantId, grant.id),
        eq(oauthTokens.workspaceId, grant.workspaceId),
        ne(oauthTokens.status, 'revoked'),
      ),
    );
  await append(tx, tenant, grantLedgerEntry('mcp_client.revoked', grant, tenant.actor, reason));
  return true;
}

export interface IssuedTokens {
  accessToken: string;
  refreshToken: string;
  /** Seconds the access token lives. */
  expiresIn: number;
}

/**
 * Issues an access token and a refresh token for the grant (D-264) and deletes its tokens that
 * expired, so a grant keeps only what can still be used or must be recognised as reused.
 */
export async function issueTokens(
  tx: Tx,
  grant: { id: OAuthGrantId; orgId: OrgId; workspaceId: WorkspaceId },
  now: Date,
  random?: RandomBytes,
): Promise<IssuedTokens> {
  await tx
    .delete(oauthTokens)
    .where(
      and(
        eq(oauthTokens.grantId, grant.id),
        eq(oauthTokens.workspaceId, grant.workspaceId),
        lt(oauthTokens.expiresAt, now.toISOString()),
      ),
    );
  const at = (seconds: number) => new Date(now.getTime() + seconds * 1000).toISOString();
  const row = (kind: 'access' | 'refresh', token: string) => ({
    id: newId('otk'),
    orgId: grant.orgId,
    workspaceId: grant.workspaceId,
    grantId: grant.id,
    kind,
    prefix: mcpOAuthPrefix(token),
    secretHash: hashMcpOAuthSecret(token),
    expiresAt: at(MCP_OAUTH_LIFETIMES[kind]),
  });
  for (let attempt = 1; ; attempt++) {
    const accessToken = generateMcpOAuthSecret('access', random);
    const refreshToken = generateMcpOAuthSecret('refresh', random);
    try {
      // A savepoint, so a prefix collision (1 in 2^40) can be retried with fresh tokens.
      await tx.transaction((sp) =>
        sp.insert(oauthTokens).values([row('access', accessToken), row('refresh', refreshToken)]),
      );
      return { accessToken, refreshToken, expiresIn: MCP_OAUTH_LIFETIMES.access };
    } catch (error) {
      if (attempt < PREFIX_ATTEMPTS && isUniqueViolation(error)) continue;
      throw error;
    }
  }
}

const PREFIX_ATTEMPTS = 5;

/** True for a unique violation (SQLSTATE 23505) anywhere in the error's cause chain. */
export function isUniqueViolation(error: unknown): boolean {
  let current: unknown = error;
  while (current instanceof Error) {
    if ((current as { code?: unknown }).code === '23505') return true;
    current = current.cause;
  }
  return false;
}

/** The scopes of an MCP grant in canonical order. */
export const grantScopes = (scopes: readonly string[]): McpOAuthScope[] =>
  (['contracts:call'] as const).filter((scope) => scopes.includes(scope));

/** The scopes of a Weir CLI grant in canonical order. */
export const cliGrantScopes = (scopes: readonly string[]): CliOAuthScope[] =>
  CLI_OAUTH_SCOPES.filter((scope) => scopes.includes(scope));

/** A grant's scopes in canonical order, for its client. */
export const scopesForClient = (clientId: OAuthClientId, scopes: readonly string[]): string[] =>
  isWeirCliClient(clientId) ? cliGrantScopes(scopes) : grantScopes(scopes);
