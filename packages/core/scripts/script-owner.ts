// Shared by the Arvel scripts: the Owner or Admin running a script, resolved from their email,
// and the workspace it works in, as a tenant context the core services accept.

import {
  newId,
  type OrgId,
  schema,
  type TenantCtx,
  type UserId,
  type WorkspaceId,
  withTenant,
  withUser,
} from '@weir/db';
import { and, eq, isNull } from 'drizzle-orm';

/** A problem the person running the script can fix; printed without a stack. */
export class ScriptError extends Error {}

const SCRIPT_ACTOR = { kind: 'system', id: 'arvel-script', label: 'Arvel script' };

export async function resolveOwner(
  email: string,
  orgSlug: string | undefined,
  workspaceName: string,
) {
  const probe: TenantCtx = { orgId: newId('org'), workspaceIds: [], actor: SCRIPT_ACTOR };
  const [user] = await withTenant(probe, (tx) =>
    tx
      .select({ id: schema.users.id, name: schema.users.name })
      .from(schema.users)
      .where(eq(schema.users.email, email.trim().toLowerCase()))
      .limit(1),
  );
  if (!user) throw new ScriptError(`No account has the email ${email}.`);
  const actor = { kind: 'user', id: user.id, label: user.name };
  const memberships = await withUser({ userId: user.id as UserId, actor }, (tx) =>
    tx
      .select({
        role: schema.members.role,
        orgId: schema.organisations.id,
        slug: schema.organisations.slug,
      })
      .from(schema.members)
      .innerJoin(schema.organisations, eq(schema.organisations.id, schema.members.orgId))
      .where(and(eq(schema.members.userId, user.id), eq(schema.members.status, 'active'))),
  );
  const owned = memberships.filter(
    (m) => ['owner', 'admin'].includes(m.role) && (!orgSlug || m.slug === orgSlug),
  );
  const [membership, ...others] = owned;
  if (!membership) {
    throw new ScriptError('That account is not an Owner or Admin of that organisation.');
  }
  if (others.length > 0) {
    throw new ScriptError(`Pass --org with one of: ${owned.map((m) => m.slug).join(', ')}.`);
  }
  const orgCtx: TenantCtx = {
    orgId: membership.orgId as OrgId,
    workspaceIds: [],
    userId: user.id as UserId,
    actor,
  };
  const [workspace] = await withTenant(orgCtx, (tx) =>
    tx
      .select({ id: schema.workspaces.id })
      .from(schema.workspaces)
      .where(
        and(
          eq(schema.workspaces.orgId, membership.orgId),
          eq(schema.workspaces.name, workspaceName),
          isNull(schema.workspaces.archivedAt),
        ),
      )
      .limit(1),
  );
  if (!workspace) throw new ScriptError(`No workspace is called ${workspaceName}.`);
  const tenant: TenantCtx = { ...orgCtx, workspaceIds: [workspace.id as WorkspaceId] };
  return { actor: { tenant, role: membership.role }, workspaceId: workspace.id as WorkspaceId };
}
