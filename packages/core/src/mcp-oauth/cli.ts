// The Weir CLI's OAuth sessions (D-345, D-346): authenticating its access tokens on API v1 and the
// live stream, the scopes a role can use, and the sessions people see and revoke in the console
// (their own in account settings; everyone's in Developers for owners and admins).
//
// A CLI grant acts as its person in one workspace. Effective access on every request is the
// scopes they allowed, intersected with what their current role can do; demoting someone takes
// effect on their next command, and removing them ends the session.

import { type Permission, roleCan } from '@weir/auth/authz';
import {
  findOAuthTokenByPrefix,
  isId,
  type OAuthGrantId,
  oauthGrants,
  schema,
  type TenantCtx,
  type UserId,
  type WorkspaceId,
  withTenant,
  withUser,
} from '@weir/db';
import {
  API_KEY_SCOPES,
  type ApiKeyScope,
  CLI_OAUTH_COPY,
  CLI_SESSION_MAX_DAYS,
  type CliSessionRow,
  Conflict,
  cliOsFamily,
  cliSessionEndsAt,
  Forbidden,
  isWeirCliClient,
  MCP_OAUTH_SECRET_PATTERNS,
  mcpOAuthPrefix,
  NotFound,
  WEIR_CLI_CLIENT_ID,
} from '@weir/schemas';
import { span } from '@weir/telemetry';
import { and, desc, eq, gt, inArray, isNotNull, isNull, lt, or } from 'drizzle-orm';
import type { AuthenticatedCliSession } from '../api-keys/authenticate';
import { LAST_USED_RESOLUTION_MS } from '../api-keys/authenticate';
import { listOrganisationWorkspaces } from '../identity/switcher';
import { membershipQuery, type SessionUser, userActor } from '../identity/tenancy';
import { evaluateMcpAccessToken, type McpAccessTokenFailure } from './authenticate';
import { activeMemberRole, cliGrantScopes, grantTenant, revokeGrant } from './grants';

const { users, organisations, workspaces } = schema;

/** What each scope lets a person do, as a SPEC §2.1 permission their role must hold (D-346). */
export const CLI_SCOPE_PERMISSION: Readonly<Record<ApiKeyScope, Permission>> = {
  'events:write': 'events:send',
  'contracts:call': 'events:send',
  'runs:read': 'runs:read',
  'runs:write': 'runs:operate',
  'approvals:write': 'approvals:decide',
  'ledger:read': 'ledger:read',
  'flows:read': 'runs:read',
  'flows:write': 'flows:write',
  'flows:publish': 'flows:publish',
};

/** The scopes `role` can use, in canonical order. */
export const cliScopesForRole = (role: string): ApiKeyScope[] =>
  API_KEY_SCOPES.filter((scope) => roleCan(role, CLI_SCOPE_PERMISSION[scope]));

export type CliAccessTokenResult =
  | { ok: true; session: AuthenticatedCliSession }
  | { ok: false; reason: McpAccessTokenFailure | 'mcp_token' };

/**
 * Authenticates a `wat_` bearer token on API v1 (D-345). MCP client tokens are refused with
 * `mcp_token`; a session whose person left, whose workspace was archived or that passed its
 * 90 days is `revoked` or `expired`.
 */
export async function authenticateCliAccessToken(
  token: string,
  deps: { now: () => Date },
): Promise<CliAccessTokenResult> {
  return span('cli_oauth.authenticate', {}, async (s) => {
    if (!MCP_OAUTH_SECRET_PATTERNS.access.test(token)) return { ok: false, reason: 'invalid' };
    const now = deps.now();
    const decided = evaluateMcpAccessToken(
      token,
      await findOAuthTokenByPrefix(mcpOAuthPrefix(token)),
      now,
    );
    if (!decided.ok) {
      s.setAttribute('weir.oauth.result', decided.reason);
      return decided;
    }
    const credential = decided.credential;
    if (!isWeirCliClient(credential.clientId)) {
      s.setAttribute('weir.oauth.result', 'mcp_token');
      return { ok: false, reason: 'mcp_token' };
    }
    const tenant = grantTenant(credential, { kind: 'system', id: 'cli-oauth', label: 'Weir' });
    const found = await withTenant(tenant, async (tx) => {
      const role = await activeMemberRole(
        tx,
        credential.orgId,
        credential.workspaceId,
        credential.userId,
      );
      if (role === null || !roleCan(role, 'runs:read')) return null;
      const [row] = await tx
        .select({ createdAt: oauthGrants.createdAt, userName: users.name })
        .from(oauthGrants)
        .innerJoin(users, eq(users.id, oauthGrants.userId))
        .where(
          and(
            eq(oauthGrants.id, credential.grantId),
            eq(oauthGrants.workspaceId, credential.workspaceId),
          ),
        )
        .limit(1);
      return row ? { role, ...row } : null;
    });
    if (!found) {
      s.setAttribute('weir.oauth.result', 'revoked');
      return { ok: false, reason: 'revoked' };
    }
    const sessionEndsAt = cliSessionEndsAt(found.createdAt);
    if (Date.parse(sessionEndsAt) <= now.getTime()) {
      s.setAttribute('weir.oauth.result', 'expired');
      return { ok: false, reason: 'expired' };
    }
    const allowed = new Set(cliScopesForRole(found.role));
    s.setAttributes({
      'weir.oauth.result': 'ok',
      'weir.org_id': credential.orgId,
      'weir.workspace_id': credential.workspaceId,
    });
    return {
      ok: true,
      session: {
        kind: 'cli',
        id: credential.grantId,
        orgId: credential.orgId,
        workspaceId: credential.workspaceId,
        prefix: mcpOAuthPrefix(token),
        scopes: cliGrantScopes(credential.scopes).filter((scope) => allowed.has(scope)),
        expiresAt: credential.expiresAt,
        userId: credential.userId,
        userName: found.userName,
        role: found.role,
        sessionEndsAt,
      },
    };
  });
}

/** Records that a CLI session was used, at most once a minute (as API keys, D-86). */
export async function recordCliSessionUse(
  session: AuthenticatedCliSession,
  now: Date,
): Promise<boolean> {
  const tenant = grantTenant(session, userActor(session.userId, session.userName));
  const threshold = new Date(now.getTime() - LAST_USED_RESOLUTION_MS).toISOString();
  const updated = await withTenant(tenant, (tx) =>
    tx
      .update(oauthGrants)
      .set({ lastUsedAt: now.toISOString() })
      .where(
        and(
          eq(oauthGrants.id, session.id),
          eq(oauthGrants.workspaceId, session.workspaceId),
          or(isNull(oauthGrants.lastUsedAt), lt(oauthGrants.lastUsedAt, threshold)),
        ),
      )
      .returning({ id: oauthGrants.id }),
  );
  return updated.length === 1;
}

/** True while the session can still be used (re-checked by open streams, as keys are). */
export async function isCliSessionUsable(
  session: AuthenticatedCliSession,
  now: Date,
): Promise<boolean> {
  if (Date.parse(session.sessionEndsAt) <= now.getTime()) return false;
  const tenant = grantTenant(session, userActor(session.userId, session.userName));
  return withTenant(tenant, async (tx) => {
    const [grant] = await tx
      .select({ status: oauthGrants.status })
      .from(oauthGrants)
      .where(and(eq(oauthGrants.id, session.id), eq(oauthGrants.workspaceId, session.workspaceId)))
      .limit(1);
    if (grant?.status !== 'active') return false;
    const role = await activeMemberRole(tx, session.orgId, session.workspaceId, session.userId);
    return role !== null && roleCan(role, 'runs:read');
  });
}

// ---------------------------------------------------------------------------------------------
// Sessions in the console

const sessionColumns = {
  grantId: oauthGrants.id,
  workspaceId: oauthGrants.workspaceId,
  userId: oauthGrants.userId,
  userName: users.name,
  cliOs: oauthGrants.cliOs,
  cliVersion: oauthGrants.cliVersion,
  scopes: oauthGrants.scopes,
  redirectUri: oauthGrants.redirectUri,
  status: oauthGrants.status,
  createdAt: oauthGrants.createdAt,
  lastUsedAt: oauthGrants.lastUsedAt,
};

/** Active CLI grants whose code was exchanged and that have not passed their 90 days. */
const liveSession = (now: Date) =>
  and(
    eq(oauthGrants.clientId, WEIR_CLI_CLIENT_ID as never),
    eq(oauthGrants.status, 'active'),
    isNotNull(oauthGrants.codeUsedAt),
    gt(
      oauthGrants.createdAt,
      new Date(now.getTime() - CLI_SESSION_MAX_DAYS * 86_400_000).toISOString(),
    ),
  );

/** One workspace's live CLI sessions, newest first, with the person's name. Owners and admins. */
export interface CliSessionAdminRow extends CliSessionRow {
  userName: string;
}

export async function listWorkspaceCliSessions(
  manager: { tenant: TenantCtx; role: string },
  workspaceId: WorkspaceId,
  deps: { now?: () => Date } = {},
): Promise<CliSessionAdminRow[]> {
  if (!roleCan(manager.role, 'api_keys:manage')) {
    throw new Forbidden(
      'Your role does not allow this action. Ask an owner or admin of your organisation for access.',
    );
  }
  if (!manager.tenant.workspaceIds.includes(workspaceId))
    throw new NotFound('Workspace not found.');
  const now = (deps.now ?? (() => new Date()))();
  return span('cli_oauth.list_workspace', { orgId: manager.tenant.orgId, workspaceId }, () =>
    withTenant(manager.tenant, async (tx) => {
      const rows = await tx
        .select({ ...sessionColumns, workspaceName: workspaces.name })
        .from(oauthGrants)
        .innerJoin(users, eq(users.id, oauthGrants.userId))
        .innerJoin(workspaces, eq(workspaces.id, oauthGrants.workspaceId))
        .where(and(eq(oauthGrants.workspaceId, workspaceId), liveSession(now)))
        .orderBy(desc(oauthGrants.createdAt))
        .limit(200);
      return rows.map((row) => ({
        ...toSessionRow(row, '', row.workspaceName),
        userName: row.userName,
      }));
    }),
  );
}

function toSessionRow(
  row: {
    grantId: OAuthGrantId;
    cliOs: string | null;
    cliVersion: string | null;
    scopes: string[];
    createdAt: string;
    lastUsedAt: string | null;
  },
  orgName: string,
  workspaceName: string,
): CliSessionRow {
  return {
    grantId: row.grantId,
    orgName,
    workspaceName,
    os: cliOsFamily(row.cliOs ?? undefined),
    cliVersion: row.cliVersion,
    scopes: cliGrantScopes(row.scopes),
    createdAt: row.createdAt,
    lastUsedAt: row.lastUsedAt,
    endsAt: cliSessionEndsAt(row.createdAt),
  };
}

/** The tenant of every workspace the person can open in one organisation. */
async function personOrgTenant(
  person: SessionUser & { id: UserId },
  orgId: TenantCtx['orgId'],
): Promise<TenantCtx> {
  const base: TenantCtx = {
    orgId,
    workspaceIds: [],
    userId: person.id,
    actor: userActor(person.id, person.name),
  };
  const list = await listOrganisationWorkspaces(base);
  return { ...base, workspaceIds: list.map((workspace) => workspace.id) };
}

/** The person's own live CLI sessions in every organisation, newest first (account settings). */
export async function listOwnCliSessions(
  person: SessionUser,
  deps: { now?: () => Date } = {},
): Promise<CliSessionRow[]> {
  if (!isId('usr', person.id)) return [];
  const me = { ...person, id: person.id as UserId };
  const now = (deps.now ?? (() => new Date()))();
  return span('cli_oauth.list_own', {}, async () => {
    const memberships = await withUser({ userId: me.id, actor: userActor(me.id, me.name) }, (tx) =>
      membershipQuery(tx, me.id),
    );
    const out: CliSessionRow[] = [];
    for (const membership of memberships) {
      const tenant = await personOrgTenant(me, membership.orgId);
      if (tenant.workspaceIds.length === 0) continue;
      const rows = await withTenant(tenant, (tx) =>
        tx
          .select({ ...sessionColumns, workspaceName: workspaces.name })
          .from(oauthGrants)
          .innerJoin(users, eq(users.id, oauthGrants.userId))
          .innerJoin(workspaces, eq(workspaces.id, oauthGrants.workspaceId))
          .where(
            and(
              inArray(oauthGrants.workspaceId, tenant.workspaceIds),
              eq(oauthGrants.userId, me.id),
              liveSession(now),
            ),
          )
          .limit(200),
      );
      for (const row of rows) out.push(toSessionRow(row, membership.name, row.workspaceName));
    }
    return out.sort((a, b) => b.createdAt.localeCompare(a.createdAt));
  });
}

/**
 * Signs out one CLI session: the grant and its tokens are revoked and `cli_session.revoked` is
 * written. A person may revoke their own sessions; owners and admins (`api_keys:manage`) any
 * session in their workspaces (reason `admin`). Throws NotFound or Conflict.
 */
export async function revokeCliSession(
  person: SessionUser,
  grantId: string,
  deps: { now?: () => Date } = {},
): Promise<void> {
  if (!isId('ogr', grantId) || !isId('usr', person.id)) {
    throw new NotFound(CLI_OAUTH_COPY.notFound);
  }
  const me = { ...person, id: person.id as UserId };
  const now = (deps.now ?? (() => new Date()))();
  await span('cli_oauth.revoke', {}, async () => {
    const memberships = await withUser({ userId: me.id, actor: userActor(me.id, me.name) }, (tx) =>
      membershipQuery(tx, me.id),
    );
    for (const membership of memberships) {
      const tenant = await personOrgTenant(me, membership.orgId);
      if (tenant.workspaceIds.length === 0) continue;
      const done = await withTenant(tenant, async (tx) => {
        const [row] = await tx
          .select(sessionColumns)
          .from(oauthGrants)
          .innerJoin(users, eq(users.id, oauthGrants.userId))
          .where(
            and(
              eq(oauthGrants.id, grantId as OAuthGrantId),
              inArray(oauthGrants.workspaceId, tenant.workspaceIds),
              eq(oauthGrants.clientId, WEIR_CLI_CLIENT_ID as never),
            ),
          )
          .for('update', { of: oauthGrants })
          .limit(1);
        if (!row) return false;
        const own = row.userId === me.id;
        if (!own && !roleCan(membership.role, 'api_keys:manage')) {
          throw new NotFound(CLI_OAUTH_COPY.notFound);
        }
        if (row.status !== 'active') throw new Conflict(CLI_OAUTH_COPY.alreadyRevoked);
        await revokeGrant(
          tx,
          tenant,
          {
            id: row.grantId,
            workspaceId: row.workspaceId,
            clientId: WEIR_CLI_CLIENT_ID as never,
            clientName: 'Weir CLI',
            redirectUri: row.redirectUri,
            scopes: row.scopes,
          },
          own ? 'person' : 'admin',
          me.id,
          now,
        );
        return true;
      });
      if (done) return;
    }
    throw new NotFound(CLI_OAUTH_COPY.notFound);
  });
}

/** The organisation and workspace names /v1/me shows, read in the caller's tenant. */
export async function workspaceNames(
  tenant: TenantCtx,
  workspaceId: WorkspaceId,
): Promise<{
  org: { id: string; name: string; slug: string };
  workspace: { id: string; name: string };
} | null> {
  return withTenant(tenant, async (tx) => {
    const [row] = await tx
      .select({
        orgId: organisations.id,
        orgName: organisations.name,
        orgSlug: organisations.slug,
        wsId: workspaces.id,
        wsName: workspaces.name,
      })
      .from(workspaces)
      .innerJoin(organisations, eq(organisations.id, workspaces.orgId))
      .where(eq(workspaces.id, workspaceId))
      .limit(1);
    return row
      ? {
          org: { id: row.orgId, name: row.orgName, slug: row.orgSlug },
          workspace: { id: row.wsId, name: row.wsName },
        }
      : null;
  });
}
