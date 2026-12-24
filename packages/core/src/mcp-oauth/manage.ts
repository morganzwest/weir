// Developers > MCP: the OAuth clients people authorised for a workspace, and revoking one (SPEC
// FR-111, D-265, D-266). Owners and admins only, as API keys (`api_keys:manage`). Revoking writes
// `mcp_client.revoked` in the same transaction; the client gets 401 on its next request.

import { roleCan } from '@weir/auth/authz';
import {
  isId,
  members,
  oauthClients,
  oauthGrants,
  oauthTokens,
  schema,
  type TenantCtx,
  type UserId,
  type WorkspaceId,
  withTenant,
} from '@weir/db';
import {
  Conflict,
  Forbidden,
  MCP_OAUTH_COPY,
  type McpOAuthClientRow,
  NotFound,
  redirectHost,
  WEIR_CLI_CLIENT_ID,
} from '@weir/schemas';
import { span } from '@weir/telemetry';
import { and, desc, eq, exists, gt, isNotNull, ne } from 'drizzle-orm';
import { grantScopes, revokeGrant } from './grants';

const { users } = schema;

/** Who manages MCP clients: their tenant context and the role read from their membership. */
export interface McpOAuthManager {
  tenant: TenantCtx;
  role: string;
}

const FORBIDDEN =
  'Your role does not allow this action. Ask an owner or admin of your organisation for access.';

function assertManager(manager: McpOAuthManager, workspaceId: WorkspaceId): void {
  if (!roleCan(manager.role, 'api_keys:manage')) throw new Forbidden(FORBIDDEN);
  if (!manager.tenant.workspaceIds.includes(workspaceId)) {
    throw new NotFound('Workspace not found.');
  }
}

const rowColumns = {
  grantId: oauthGrants.id,
  clientId: oauthGrants.clientId,
  clientName: oauthClients.name,
  redirectUri: oauthGrants.redirectUri,
  scopes: oauthGrants.scopes,
  authorisedBy: oauthGrants.userId,
  authorisedByName: users.name,
  memberId: members.id,
  createdAt: oauthGrants.createdAt,
  lastUsedAt: oauthGrants.lastUsedAt,
};

interface Row {
  grantId: McpOAuthClientRow['grantId'];
  clientId: McpOAuthClientRow['clientId'];
  clientName: string;
  redirectUri: string;
  scopes: string[];
  authorisedBy: UserId;
  authorisedByName: string | null;
  memberId: string | null;
  createdAt: string;
  lastUsedAt: string | null;
}

const toRow = (row: Row): McpOAuthClientRow => ({
  grantId: row.grantId,
  clientId: row.clientId,
  clientName: row.clientName,
  redirectHost: redirectHost(row.redirectUri),
  scopes: grantScopes(row.scopes),
  authorisedBy: row.authorisedBy,
  // The name of someone who left the organisation is not shown to it any more.
  authorisedByName: row.memberId === null ? null : row.authorisedByName,
  createdAt: row.createdAt,
  lastUsedAt: row.lastUsedAt,
});

/**
 * The clients connected to the workspace through OAuth, newest first: active grants whose code was
 * exchanged and that still hold a refresh token that has not expired.
 */
export async function listMcpOAuthClients(
  manager: McpOAuthManager,
  workspaceId: WorkspaceId,
  deps: { now?: () => Date } = {},
): Promise<McpOAuthClientRow[]> {
  assertManager(manager, workspaceId);
  const now = (deps.now ?? (() => new Date()))().toISOString();
  return span('mcp_oauth.list', { orgId: manager.tenant.orgId, workspaceId }, () =>
    withTenant(manager.tenant, async (tx) => {
      const rows = await tx
        .select(rowColumns)
        .from(oauthGrants)
        .innerJoin(oauthClients, eq(oauthClients.id, oauthGrants.clientId))
        .leftJoin(users, eq(users.id, oauthGrants.userId))
        .leftJoin(
          members,
          and(
            eq(members.userId, oauthGrants.userId),
            eq(members.orgId, oauthGrants.orgId),
            eq(members.status, 'active'),
          ),
        )
        .where(
          and(
            eq(oauthGrants.workspaceId, workspaceId),
            eq(oauthGrants.status, 'active'),
            // Weir CLI sessions have their own list (D-345).
            ne(oauthGrants.clientId, WEIR_CLI_CLIENT_ID as never),
            isNotNull(oauthGrants.codeUsedAt),
            exists(
              tx
                .select({ id: oauthTokens.id })
                .from(oauthTokens)
                .where(
                  and(
                    eq(oauthTokens.grantId, oauthGrants.id),
                    eq(oauthTokens.workspaceId, oauthGrants.workspaceId),
                    eq(oauthTokens.kind, 'refresh'),
                    eq(oauthTokens.status, 'active'),
                    gt(oauthTokens.expiresAt, now),
                  ),
                ),
            ),
          ),
        )
        .orderBy(desc(oauthGrants.createdAt), desc(oauthGrants.id))
        .limit(200);
      return rows.map(toRow);
    }),
  );
}

/**
 * Revokes an authorised client's access to the workspace (D-266): the grant and every token it
 * issued. Throws NotFound for an unknown grant and Conflict when it was already revoked.
 */
export async function revokeMcpOAuthClient(
  manager: McpOAuthManager,
  workspaceId: WorkspaceId,
  grantId: string,
  deps: { now?: () => Date } = {},
): Promise<McpOAuthClientRow> {
  assertManager(manager, workspaceId);
  // Untrusted input (a form value): anything that is not a grant ID is simply not found.
  if (!isId('ogr', grantId)) throw new NotFound(MCP_OAUTH_COPY.grantNotFound);
  const now = (deps.now ?? (() => new Date()))();
  const { tenant } = manager;
  return span('mcp_oauth.revoke_client', { orgId: tenant.orgId, workspaceId }, () =>
    withTenant(tenant, async (tx) => {
      const [row] = await tx
        .select({ ...rowColumns, status: oauthGrants.status })
        .from(oauthGrants)
        .innerJoin(oauthClients, eq(oauthClients.id, oauthGrants.clientId))
        .leftJoin(users, eq(users.id, oauthGrants.userId))
        .leftJoin(
          members,
          and(
            eq(members.userId, oauthGrants.userId),
            eq(members.orgId, oauthGrants.orgId),
            eq(members.status, 'active'),
          ),
        )
        .where(and(eq(oauthGrants.id, grantId), eq(oauthGrants.workspaceId, workspaceId)))
        .for('update', { of: oauthGrants })
        .limit(1);
      if (!row) throw new NotFound(MCP_OAUTH_COPY.grantNotFound);
      if (row.status !== 'active') throw new Conflict(MCP_OAUTH_COPY.alreadyRevoked);
      await revokeGrant(
        tx,
        tenant,
        {
          id: row.grantId,
          workspaceId,
          clientId: row.clientId,
          clientName: row.clientName,
          redirectUri: row.redirectUri,
          scopes: row.scopes,
        },
        'person',
        tenant.userId ?? null,
        now,
      );
      return toRow(row);
    }),
  );
}
