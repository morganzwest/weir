// Which organisation and workspace a signed-in user may enter (T1.2, SEC-01, SEC-02, FR-03).
//
// The console URL names an organisation by slug and a workspace by TypeID (`/[org]/[ws]/…`, D-88).
// These services turn that pair into a verified tenant context, or null when the user may not see
// it. Unknown, malformed and foreign values all give the same null, so callers answer 404 and a
// URL never reveals whether another tenant's organisation or workspace exists.
//
// The organisation and membership are read in the user context (withUser: RLS shows only the
// user's own memberships and organisations), the workspace inside withTenant for that organisation.

import {
  isId,
  type MemberId,
  members,
  type OrgId,
  organisations,
  type TenantCtx,
  type Tx,
  type UserId,
  type WorkspaceId,
  withTenant,
  withUser,
  workspaces,
} from '@weir/db';
import { ORG_ROLES, ORG_SLUG_PATTERN, type OrgRole } from '@weir/schemas';
import { span } from '@weir/telemetry';
import { and, asc, eq, isNull, sql } from 'drizzle-orm';

export interface WorkspaceAccess {
  /** `timeZone` is the IANA zone times are shown in (NFR-09). */
  org: {
    id: OrgId;
    slug: string;
    name: string;
    timeZone: string;
    /**
     * Whether this person's session needs two-factor here (FR-10, D-36): the console sends
     * non-compliant sessions to set-up. See membershipQuery().
     */
    requireMfa: boolean;
  };
  workspace: { id: WorkspaceId; name: string };
  /** The membership read for this request: the only source of the role (SPEC §2.1). */
  member: { id: MemberId; role: OrgRole };
  /** For withTenant() in the services this request calls: this organisation and workspace only. */
  tenant: TenantCtx;
}

/** The signed-in user, as the session gives it. The ID is validated here, not trusted. */
export interface SessionUser {
  id: string;
  name: string;
}

export interface WorkspaceRef {
  orgSlug: string;
  workspaceId: WorkspaceId;
}

const isOrgRole = (role: string): role is OrgRole =>
  (ORG_ROLES as readonly string[]).includes(role);

const isOrgSlug = (slug: string): boolean => ORG_SLUG_PATTERN.test(slug);

/** FR-90 actor for what the user does; the label is their display name, as at sign-up. */
export const userActor = (userId: UserId, name: string) => ({
  kind: 'user',
  id: userId,
  label: name,
});

function tenantFor(
  orgId: OrgId,
  userId: UserId,
  name: string,
  workspaceIds: WorkspaceId[],
): TenantCtx {
  return { orgId, workspaceIds, userId, actor: userActor(userId, name) };
}

/**
 * The user's active memberships with their organisations, oldest first. `requireMfa` is the rule for
 * this person: the organisation's "Require two-factor", and always for an Owner while SSO is
 * enforced (ADR 0003), so that the break-glass Owner needs two-factor without SSO.
 */
export function membershipQuery(tx: Tx, userId: UserId, orgSlug?: string) {
  return tx
    .select({
      memberId: members.id,
      role: members.role,
      orgId: organisations.id,
      slug: organisations.slug,
      name: organisations.name,
      timeZone: organisations.timeZone,
      requireMfa: sql<boolean>`(${organisations.requireMfa} or (${organisations.ssoEnforced} and ${members.role} = 'owner'))`,
      primaryWorkspaceId: organisations.primaryWorkspaceId,
    })
    .from(members)
    .innerJoin(organisations, eq(organisations.id, members.orgId))
    .where(
      and(
        eq(members.userId, userId),
        eq(members.status, 'active'),
        orgSlug === undefined ? undefined : eq(organisations.slug, orgSlug),
      ),
    )
    .orderBy(asc(members.createdAt), asc(members.id));
}

/**
 * The organisation, workspace and role for `/[orgSlug]/[workspaceId]` if `userId` is an active
 * member of that organisation and the workspace belongs to it; otherwise null (answer 404).
 */
export async function resolveWorkspaceAccess(
  user: SessionUser,
  orgSlug: string,
  workspaceId: string,
): Promise<WorkspaceAccess | null> {
  const userId = user.id;
  if (!isId('usr', userId) || !isOrgSlug(orgSlug) || !isId('ws', workspaceId)) return null;

  return span('identity.resolve_workspace', {}, async () => {
    const [membership] = await withUser({ userId, actor: userActor(userId, user.name) }, (tx) =>
      membershipQuery(tx, userId, orgSlug).limit(1),
    );
    // Fail closed on a role outside the matrix (the check constraint should make this impossible).
    if (!membership || !isOrgRole(membership.role)) return null;

    const tenant = tenantFor(membership.orgId, userId, user.name, [workspaceId]);
    const [workspace] = await withTenant(tenant, (tx) =>
      tx
        .select({ id: workspaces.id, name: workspaces.name })
        .from(workspaces)
        // D-159: an archived workspace is closed to the console (restore it from Settings).
        .where(
          and(
            eq(workspaces.id, workspaceId),
            eq(workspaces.orgId, membership.orgId),
            isNull(workspaces.archivedAt),
          ),
        )
        .limit(1),
    );
    if (!workspace) return null;

    return {
      org: {
        id: membership.orgId,
        slug: membership.slug,
        name: membership.name,
        timeZone: membership.timeZone,
        requireMfa: membership.requireMfa,
      },
      workspace,
      member: { id: membership.memberId, role: membership.role },
      tenant,
    };
  });
}

/**
 * Where to send a signed-in user who opens `/` (or `/[orgSlug]`): the primary workspace (D-09) of
 * their oldest active membership, or of the given organisation. Null when they have none (D-88).
 */
export async function defaultWorkspace(
  user: SessionUser,
  orgSlug?: string,
): Promise<WorkspaceRef | null> {
  const userId = user.id;
  if (!isId('usr', userId)) return null;
  if (orgSlug !== undefined && !isOrgSlug(orgSlug)) return null;

  return span('identity.default_workspace', {}, async () => {
    const [membership] = await withUser({ userId, actor: userActor(userId, user.name) }, (tx) =>
      membershipQuery(tx, userId, orgSlug).limit(1),
    );
    if (!membership || !isOrgRole(membership.role)) return null;
    if (membership.primaryWorkspaceId) {
      return { orgSlug: membership.slug, workspaceId: membership.primaryWorkspaceId };
    }
    // Only possible mid sign-up (D-09); fall back to the oldest workspace.
    const [first] = await withTenant(tenantFor(membership.orgId, userId, user.name, []), (tx) =>
      tx
        .select({ id: workspaces.id })
        .from(workspaces)
        .where(eq(workspaces.orgId, membership.orgId))
        .orderBy(asc(workspaces.createdAt), asc(workspaces.id))
        .limit(1),
    );
    return first ? { orgSlug: membership.slug, workspaceId: first.id } : null;
  });
}
