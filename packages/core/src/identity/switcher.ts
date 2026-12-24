// What the console's organisation and workspace switcher lists (T1.3, FR-03, D-02, D-56).
//
// Organisations come only from the user's own active memberships (D-02: "memberships only"), read
// in the user context (withUser: RLS shows only the user's memberships and their organisations).
// Workspaces are those of the request's organisation, read inside withTenant for it.

import {
  isId,
  type OrgId,
  type TenantCtx,
  type UserId,
  type WorkspaceId,
  withTenant,
  withUser,
  workspaces,
} from '@weir/db';
import { span } from '@weir/telemetry';
import { and, asc, eq, isNull } from 'drizzle-orm';
import { membershipQuery, type SessionUser, userActor } from './tenancy';

export interface SwitcherOrganisation {
  id: OrgId;
  slug: string;
  name: string;
  plan: string;
}

export interface SwitcherWorkspace {
  id: WorkspaceId;
  name: string;
}

const byName = new Intl.Collator('en-GB', { sensitivity: 'base', numeric: true });

/**
 * The organisations the user is an active member of, sorted by name. Invited and suspended
 * memberships are left out, exactly as resolveWorkspaceAccess refuses them.
 */
export async function listMemberOrganisations(user: SessionUser): Promise<SwitcherOrganisation[]> {
  if (!isId('usr', user.id)) return [];
  const userId: UserId = user.id;
  return span('identity.list_organisations', {}, async () => {
    const rows = await withUser({ userId, actor: userActor(userId, user.name) }, (tx) =>
      membershipQuery(tx, userId),
    );
    return rows
      .map(({ orgId, slug, name, plan }) => ({ id: orgId, slug, name, plan }))
      .sort((a, b) => byName.compare(a.name, b.name) || a.slug.localeCompare(b.slug));
  });
}

/** Every active workspace of the tenant's organisation (D-56), oldest first; archived ones are left out (D-159). */
export async function listOrganisationWorkspaces(tenant: TenantCtx): Promise<SwitcherWorkspace[]> {
  return span('identity.list_workspaces', {}, () =>
    withTenant(tenant, (tx) =>
      tx
        .select({ id: workspaces.id, name: workspaces.name })
        .from(workspaces)
        .where(and(eq(workspaces.orgId, tenant.orgId), isNull(workspaces.archivedAt)))
        .orderBy(asc(workspaces.createdAt), asc(workspaces.id)),
    ),
  );
}
