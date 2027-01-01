// The organisation "Require two-factor" policy (FR-10, FR-11, D-36, D-37, D-160): which of a
// person's organisations require it, each member's second factors for admins, and the setting
// itself. The rules are pure in @weir/auth (two-factor-policy.ts); this reads and writes them.
//
// users and passkeys are identity tables without RLS (D-81); members and organisations are read
// inside withTenant (or withUser for a person's own memberships), so an organisation only ever
// sees its own members.

import { roleCan } from '@weir/auth/authz';
import {
  isTwoFactorCompliant,
  type MemberTwoFactor,
  memberTwoFactor,
} from '@weir/auth/two-factor-policy';
import {
  isId,
  members,
  type OrgId,
  organisations,
  schema,
  type TenantCtx,
  type UserId,
  type WorkspaceId,
  withTenant,
  withUser,
  workspaces,
} from '@weir/db';
import { append } from '@weir/ledger';
import { Forbidden, ValidationFailed } from '@weir/schemas';
import { span } from '@weir/telemetry';
import { and, asc, count, eq, inArray } from 'drizzle-orm';
import { membershipQuery, type SessionUser, userActor } from './tenancy';

const FORBIDDEN =
  'Your role does not allow this action. Ask an owner or admin of your organisation for access.';

export interface RequiringOrganisation {
  slug: string;
  name: string;
}

/** The organisations that require two-factor from this person (membershipQuery()), by name. */
export async function organisationsRequiringTwoFactor(
  user: SessionUser,
): Promise<RequiringOrganisation[]> {
  if (!isId('usr', user.id)) return [];
  const userId: UserId = user.id;
  return span('identity.two_factor_orgs', {}, async () => {
    const rows = await withUser({ userId, actor: userActor(userId, user.name) }, (tx) =>
      membershipQuery(tx, userId),
    );
    return rows.filter((row) => row.requireMfa).map(({ slug, name }) => ({ slug, name }));
  });
}

export interface MemberTwoFactorRow {
  memberId: string;
  name: string;
  email: string;
  role: string;
  twoFactor: MemberTwoFactor;
}

export interface TwoFactorPolicyView {
  requireMfa: boolean;
  /** Active members without an authenticator app or a passkey, by name. */
  nonCompliant: MemberTwoFactorRow[];
  /** Every active member's second factors (Settings > Members "2FA", T7.5). */
  members: MemberTwoFactorRow[];
}

const byName = new Intl.Collator('en-GB', { sensitivity: 'base' });

/** The policy and each active member's second factors, for the organisation of `tenant`. */
export async function getTwoFactorPolicy(tenant: TenantCtx): Promise<TwoFactorPolicyView> {
  return span('identity.two_factor_policy', { orgId: tenant.orgId }, () =>
    withTenant(tenant, async (tx) => {
      const [org] = await tx
        .select({ requireMfa: organisations.requireMfa })
        .from(organisations)
        .where(eq(organisations.id, tenant.orgId));
      const people = await tx
        .select({
          memberId: members.id,
          userId: members.userId,
          role: members.role,
          name: schema.users.name,
          email: schema.users.email,
          totpEnabled: schema.users.twoFactorEnabled,
        })
        .from(members)
        .innerJoin(schema.users, eq(schema.users.id, members.userId))
        .where(and(eq(members.orgId, tenant.orgId), eq(members.status, 'active')))
        .orderBy(asc(members.createdAt), asc(members.id));
      const userIds = people.map((p) => p.userId);
      const keys = userIds.length
        ? await tx
            .select({ userId: schema.passkeys.userId, n: count() })
            .from(schema.passkeys)
            .where(inArray(schema.passkeys.userId, userIds))
            .groupBy(schema.passkeys.userId)
        : [];
      const passkeysByUser = new Map(keys.map((k) => [k.userId, Number(k.n)]));
      const rows: MemberTwoFactorRow[] = people
        .map((p) => ({
          memberId: p.memberId,
          name: p.name,
          email: p.email,
          role: p.role,
          twoFactor: memberTwoFactor({
            totpEnabled: p.totpEnabled,
            passkeys: passkeysByUser.get(p.userId) ?? 0,
          }),
        }))
        .sort((a, b) => byName.compare(a.name, b.name));
      return {
        requireMfa: org?.requireMfa ?? true,
        nonCompliant: rows.filter((row) => !isTwoFactorCompliant(row.twoFactor)),
        members: rows,
      };
    }),
  );
}

export interface TwoFactorPolicyManager {
  tenant: TenantCtx;
  role: string;
}

/**
 * Turns "Require two-factor authentication for all members" on or off (Owner and Admin,
 * `members:manage`). Writes `org.updated` with before and after in the primary workspace's chain
 * (D-09); an unchanged value writes nothing. Members without a second factor are sent to set-up
 * on their next page load once it is on.
 */
export async function setRequireTwoFactor(
  manager: TwoFactorPolicyManager,
  rawInput: unknown,
): Promise<{ requireMfa: boolean; changed: boolean }> {
  if (!roleCan(manager.role, 'members:manage')) throw new Forbidden(FORBIDDEN);
  const requireMfa =
    typeof rawInput === 'object' && rawInput !== null
      ? (rawInput as { requireMfa?: unknown }).requireMfa
      : undefined;
  if (typeof requireMfa !== 'boolean') {
    throw new ValidationFailed('The two-factor setting could not be saved.', [
      { path: 'requireMfa', message: 'Choose whether two-factor is required.' },
    ]);
  }
  const { tenant } = manager;
  const orgId: OrgId = tenant.orgId;
  return span('identity.two_factor_policy_set', { orgId }, async () => {
    // Every workspace of the organisation, so the ledger append to the primary one is in scope.
    const scope = await withTenant(tenant, async (tx) => {
      const [org] = await tx
        .select({ primary: organisations.primaryWorkspaceId })
        .from(organisations)
        .where(eq(organisations.id, orgId));
      const rows = await tx
        .select({ id: workspaces.id })
        .from(workspaces)
        .where(eq(workspaces.orgId, orgId));
      if (!org?.primary) throw new Error('The organisation has no primary workspace.');
      return {
        ctx: { ...tenant, workspaceIds: rows.map((row) => row.id) } satisfies TenantCtx,
        primary: org.primary as WorkspaceId,
      };
    });
    return withTenant(scope.ctx, async (tx) => {
      const [before] = await tx
        .select({ requireMfa: organisations.requireMfa })
        .from(organisations)
        .where(eq(organisations.id, orgId))
        .for('update');
      if (!before) throw new Error('The organisation was not found.');
      if (before.requireMfa === requireMfa) return { requireMfa, changed: false };
      await tx.update(organisations).set({ requireMfa }).where(eq(organisations.id, orgId));
      await append(tx, scope.ctx, {
        workspaceId: scope.primary,
        type: 'org.updated',
        actor: tenant.actor,
        subject: { kind: 'organisation', id: orgId },
        summary: requireMfa
          ? 'Two-factor required for all members'
          : 'Two-factor no longer required',
        payload: { before: { requireMfa: before.requireMfa }, after: { requireMfa } },
      });
      return { requireMfa, changed: true };
    });
  });
}
