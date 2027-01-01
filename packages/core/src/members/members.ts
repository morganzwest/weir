// Members and invitations (T7.5, SPEC FR-14, D-36, D-95, D-163; prototype gov-pages §4.3):
// Settings > Members lists active members and open invitations; Owners and Admins invite, resend,
// revoke, change roles, remove members and reset a member's two-factor. Every database access goes
// through withTenant() (golden rule 1). Organisation-level ledger entries go to the primary
// workspace's chain (D-09) and never name a person or an address (D-95): IDs and roles only.
//
// Invite links carry a random secret; only its SHA-256 is stored (D-163). Emails are sent after
// the transaction commits, through the injected mailer, so a failed send never rolls back a write
// and an address or body is never logged. An install without email has no mailer: the links go back
// to the Owner or Admin who asked, once, to pass on themselves.

import { createHash, randomBytes } from 'node:crypto';
import { authorize } from '@weir/auth/authz';
import { memberTwoFactor } from '@weir/auth/two-factor-policy';
import {
  type InvitationId,
  invitations,
  isId,
  type MemberId,
  members,
  newId,
  type OrgId,
  organisations,
  schema,
  type TenantCtx,
  type Tx,
  type UserId,
  type WorkspaceId,
  withTenant,
  workspaces,
} from '@weir/db';
import { append } from '@weir/ledger';
import {
  Conflict,
  changeMemberRoleSchema,
  Forbidden,
  INVITATION_TTL_DAYS,
  INVITE_RESEND_COOLDOWN_SECONDS,
  invitationRefSchema,
  inviteMembersSchema,
  MEMBERS_COPY,
  memberRefSchema,
  NotFound,
  nameFromEmail,
  ORG_ROLE_LABELS,
  type OrgRole,
} from '@weir/schemas';
import { span } from '@weir/telemetry';
import { and, asc, count, eq, inArray, max } from 'drizzle-orm';
import { parseInput } from '../flows/access';

const { sessions, ssoConnections, twoFactors, users, passkeys } = schema;

/** Who uses Settings > Members: the request's tenant, role and user (as SettingsActor). */
export interface MembersActor {
  tenant: TenantCtx;
  role: string;
  user: { id: string; name: string };
}

/** What an invite email says (D-163). The web app renders and sends it. */
export interface InvitationEmail {
  to: string;
  inviterName: string;
  organisationName: string;
  roleLabel: string;
  url: string;
  expiresAt: string;
}

export interface MembersDeps {
  /** Sends one invite email; throws on failure. Null when the install cannot send email. */
  sendInvitation: ((email: InvitationEmail) => Promise<void>) | null;
  /** Public console origin, for the link (BETTER_AUTH_URL). */
  baseUrl: string;
  clock?: { now(): Date };
}

/** A link to hand over by hand. Shown once: only the hash of its secret is stored. */
export interface InvitationLink {
  email: string;
  roleLabel: string;
  url: string;
}

const systemClock = { now: () => new Date() };
const DAY_MS = 86_400_000;

/** SHA-256 hex of a link secret: what `invitations.token_hash` stores. */
export function invitationTokenHash(token: string): string {
  return createHash('sha256').update(token, 'utf8').digest('hex');
}

/** A new link secret (32 random bytes, base64url, 43 characters) and its hash. */
function newInvitationToken(): { token: string; tokenHash: string } {
  const token = randomBytes(32).toString('base64url');
  return { token, tokenHash: invitationTokenHash(token) };
}

const invitationUrl = (baseUrl: string, token: string) =>
  `${baseUrl.replace(/\/+$/, '')}/invite/${token}`;

const roleLabel = (role: string) => ORG_ROLE_LABELS[role as OrgRole] ?? role;

interface OrgScope {
  ctx: TenantCtx;
  primaryWorkspaceId: WorkspaceId;
  organisationName: string;
}

/**
 * Every workspace of the organisation (members are organisation-wide) and the primary one, whose
 * chain holds organisation entries (D-09).
 */
export async function organisationScope(tenant: TenantCtx): Promise<OrgScope> {
  return withTenant({ ...tenant, workspaceIds: [] }, async (tx) => {
    const [org] = await tx
      .select({ primary: organisations.primaryWorkspaceId, name: organisations.name })
      .from(organisations)
      .where(eq(organisations.id, tenant.orgId));
    if (!org?.primary) throw new Error('The organisation has no primary workspace.');
    const rows = await tx
      .select({ id: workspaces.id })
      .from(workspaces)
      .where(eq(workspaces.orgId, tenant.orgId));
    return {
      ctx: { ...tenant, workspaceIds: rows.map((row) => row.id) },
      primaryWorkspaceId: org.primary,
      organisationName: org.name,
    };
  });
}

// --- Reading ---------------------------------------------------------------------------------

export interface MemberRow {
  memberId: MemberId;
  userId: UserId;
  name: string;
  email: string;
  role: OrgRole;
  /** `authenticator`, `passkey`, `both` or `off` (D-160). */
  twoFactor: ReturnType<typeof memberTwoFactor>;
  /** Start of the person's latest session, or null. */
  lastActiveAt: string | null;
  you: boolean;
}

export interface InvitationRow {
  invitationId: InvitationId;
  email: string;
  /** Placeholder display name from the address (prototype). */
  name: string;
  role: OrgRole;
  status: 'invited' | 'expired';
  expiresAt: string;
  sentAt: string | null;
}

export interface MembersView {
  members: MemberRow[];
  invitations: InvitationRow[];
}

const byName = new Intl.Collator('en-GB', { sensitivity: 'base' });

/** Active members and open invitations. Any member may read (the tab is visible to all). */
export async function listMembers(
  actor: MembersActor,
  deps: Pick<MembersDeps, 'clock'> = {},
): Promise<MembersView> {
  const now = (deps.clock ?? systemClock).now().getTime();
  const { tenant } = actor;
  return span('members.list', { orgId: tenant.orgId }, () =>
    withTenant(tenant, async (tx) => {
      const people = await tx
        .select({
          memberId: members.id,
          userId: members.userId,
          role: members.role,
          name: users.name,
          email: users.email,
          totpEnabled: users.twoFactorEnabled,
        })
        .from(members)
        .innerJoin(users, eq(users.id, members.userId))
        .where(and(eq(members.orgId, tenant.orgId), eq(members.status, 'active')))
        .orderBy(asc(members.createdAt), asc(members.id));
      const userIds = people.map((p) => p.userId);
      const [keys, seen] = userIds.length
        ? await Promise.all([
            tx
              .select({ userId: passkeys.userId, n: count() })
              .from(passkeys)
              .where(inArray(passkeys.userId, userIds))
              .groupBy(passkeys.userId),
            tx
              .select({ userId: sessions.userId, at: max(sessions.createdAt) })
              .from(sessions)
              .where(inArray(sessions.userId, userIds))
              .groupBy(sessions.userId),
          ])
        : [[], []];
      const passkeysByUser = new Map(keys.map((k) => [k.userId, Number(k.n)]));
      const lastSeen = new Map(seen.map((s) => [s.userId, s.at]));
      const open = await tx
        .select({
          id: invitations.id,
          email: invitations.email,
          role: invitations.role,
          expiresAt: invitations.expiresAt,
          sentAt: invitations.sentAt,
        })
        .from(invitations)
        .where(and(eq(invitations.orgId, tenant.orgId), eq(invitations.status, 'pending')))
        .orderBy(asc(invitations.createdAt), asc(invitations.id));
      return {
        members: people
          .map((p) => ({
            memberId: p.memberId,
            userId: p.userId,
            name: p.name,
            email: p.email,
            role: p.role as OrgRole,
            twoFactor: memberTwoFactor({
              totpEnabled: p.totpEnabled,
              passkeys: passkeysByUser.get(p.userId) ?? 0,
            }),
            lastActiveAt: toIso(lastSeen.get(p.userId)),
            you: p.userId === actor.user.id,
          }))
          .sort((a, b) => byName.compare(a.name, b.name)),
        invitations: open.map((row) => ({
          invitationId: row.id,
          email: row.email,
          name: nameFromEmail(row.email),
          role: row.role as OrgRole,
          status: Date.parse(row.expiresAt) <= now ? 'expired' : 'invited',
          expiresAt: row.expiresAt,
          sentAt: row.sentAt,
        })),
      };
    }),
  );
}

function toIso(value: unknown): string | null {
  if (value === null || value === undefined) return null;
  const date = value instanceof Date ? value : new Date(String(value));
  return Number.isNaN(date.getTime()) ? null : date.toISOString();
}

// --- Inviting --------------------------------------------------------------------------------

export interface InviteResult {
  /** Invitations created or refreshed and emailed. */
  sent: number;
  /** Addresses that already belong to an active member (skipped). */
  alreadyMembers: number;
  /** Emails that could not be sent; the invitations exist and can be resent. */
  failed: number;
  /** Without email: a link per invitation, for the inviter to pass on. */
  links: InvitationLink[];
}

interface PendingEmail {
  to: string;
  token: string;
  role: string;
  expiresAt: string;
}

/** Emails every link, or returns the links when the install cannot send email. */
async function deliver(
  emails: PendingEmail[],
  context: { inviterName: string; organisationName: string; orgId: OrgId },
  deps: MembersDeps,
): Promise<{ failed: number; links: InvitationLink[] }> {
  const { sendInvitation } = deps;
  if (!sendInvitation) {
    const links = emails.map((email) => ({
      email: email.to,
      roleLabel: roleLabel(email.role),
      url: invitationUrl(deps.baseUrl, email.token),
    }));
    return { failed: 0, links };
  }
  const results = await Promise.allSettled(
    emails.map((email) =>
      sendInvitation({
        to: email.to,
        inviterName: context.inviterName,
        organisationName: context.organisationName,
        roleLabel: roleLabel(email.role),
        url: invitationUrl(deps.baseUrl, email.token),
        expiresAt: email.expiresAt,
      }),
    ),
  );
  return { failed: results.filter((r) => r.status === 'rejected').length, links: [] };
}

/**
 * "Send invites" (FR-14): one invitation per new address with the chosen role (never Owner).
 * Active members are skipped; an open invitation for the same address gets the new role, a new
 * link and a new expiry. Writes `member.invited` per invitation, then emails each link, or returns
 * the links when the install cannot send email.
 */
export async function inviteMembers(
  actor: MembersActor,
  input: unknown,
  deps: MembersDeps,
): Promise<InviteResult> {
  authorize(actor, 'members:manage');
  const { emails, role } = parseInput(
    inviteMembersSchema,
    input,
    'The invites could not be sent. Fix the fields listed in errors.',
  );
  if (!isId('usr', actor.user.id)) throw new Error('The inviter is not a user.');
  const inviterId: UserId = actor.user.id;
  const now = (deps.clock ?? systemClock).now();
  const expiresAt = new Date(now.getTime() + INVITATION_TTL_DAYS * DAY_MS).toISOString();
  const scope = await organisationScope(actor.tenant);
  return span('members.invite', { orgId: actor.tenant.orgId }, async () => {
    const { toSend, alreadyMembers } = await withTenant(scope.ctx, async (tx) => {
      const existing = await tx
        .select({ email: users.email })
        .from(members)
        .innerJoin(users, eq(users.id, members.userId))
        .where(
          and(
            eq(members.orgId, actor.tenant.orgId),
            eq(members.status, 'active'),
            inArray(users.email, emails),
          ),
        );
      const memberEmails = new Set(existing.map((row) => row.email));
      const open = await tx
        .select({ id: invitations.id, email: invitations.email })
        .from(invitations)
        .where(
          and(
            eq(invitations.orgId, actor.tenant.orgId),
            eq(invitations.status, 'pending'),
            inArray(invitations.email, emails),
          ),
        )
        .for('update');
      const openByEmail = new Map(open.map((row) => [row.email, row.id]));
      const pending: PendingEmail[] = [];
      for (const email of emails) {
        if (memberEmails.has(email)) continue;
        const { token, tokenHash } = newInvitationToken();
        let id = openByEmail.get(email);
        if (id) {
          await tx
            .update(invitations)
            .set({ role, tokenHash, sentAt: now.toISOString(), expiresAt, inviterId })
            .where(eq(invitations.id, id));
        } else {
          id = newId('inv');
          await tx.insert(invitations).values({
            id,
            orgId: actor.tenant.orgId,
            email,
            role,
            status: 'pending',
            inviterId,
            expiresAt,
            tokenHash,
            sentAt: now.toISOString(),
          });
        }
        await append(tx, scope.ctx, {
          workspaceId: scope.primaryWorkspaceId,
          type: 'member.invited',
          actor: actor.tenant.actor,
          subject: { kind: 'invitation', id },
          summary: `Invitation ${deps.sendInvitation ? 'sent' : 'link created'} for the ${role} role`,
          payload: { invitationId: id, role, expiresAt },
        });
        pending.push({ to: email, token, role, expiresAt });
      }
      return { toSend: pending, alreadyMembers: memberEmails.size };
    });
    const { failed, links } = await deliver(
      toSend,
      {
        inviterName: actor.user.name,
        organisationName: scope.organisationName,
        orgId: actor.tenant.orgId,
      },
      deps,
    );
    return { sent: toSend.length - failed - links.length, alreadyMembers, failed, links };
  });
}

/**
 * "Resend invite", or "New link" when the install cannot send email: a new link (the old one stops
 * working) and a new 7-day expiry.
 */
export async function resendInvitation(
  actor: MembersActor,
  input: unknown,
  deps: MembersDeps,
): Promise<{ email: string; expiresAt: string; link: InvitationLink | null }> {
  authorize(actor, 'members:manage');
  const { invitationId } = parseInput(invitationRefSchema, input, MEMBERS_COPY.invitationNotFound);
  const now = (deps.clock ?? systemClock).now();
  const expiresAt = new Date(now.getTime() + INVITATION_TTL_DAYS * DAY_MS).toISOString();
  const scope = await organisationScope(actor.tenant);
  return span('members.resend', { orgId: actor.tenant.orgId }, async () => {
    const pending = await withTenant(scope.ctx, async (tx) => {
      const [row] = await tx
        .select({
          email: invitations.email,
          role: invitations.role,
          status: invitations.status,
          sentAt: invitations.sentAt,
        })
        .from(invitations)
        .where(
          and(
            eq(invitations.id, invitationId as InvitationId),
            eq(invitations.orgId, actor.tenant.orgId),
          ),
        )
        .for('update');
      if (row?.status !== 'pending') throw new NotFound(MEMBERS_COPY.invitationNotFound);
      // The cool-down keeps people from being emailed twice; a link to copy emails nobody.
      if (
        deps.sendInvitation &&
        row.sentAt &&
        now.getTime() - Date.parse(row.sentAt) < INVITE_RESEND_COOLDOWN_SECONDS * 1000
      ) {
        throw new Conflict(MEMBERS_COPY.resendTooSoon);
      }
      const { token, tokenHash } = newInvitationToken();
      await tx
        .update(invitations)
        .set({ tokenHash, sentAt: now.toISOString(), expiresAt })
        .where(eq(invitations.id, invitationId as InvitationId));
      return { to: row.email, token, role: row.role, expiresAt };
    });
    const { failed, links } = await deliver(
      [pending],
      {
        inviterName: actor.user.name,
        organisationName: scope.organisationName,
        orgId: actor.tenant.orgId,
      },
      deps,
    );
    if (failed) throw new Error('The invite email could not be sent.');
    return { email: pending.to, expiresAt, link: links[0] ?? null };
  });
}

/** "Revoke invite": the link stops working at once. Writes `member.removed` for the invitation. */
export async function revokeInvitation(
  actor: MembersActor,
  input: unknown,
): Promise<{ email: string }> {
  authorize(actor, 'members:manage');
  const { invitationId } = parseInput(invitationRefSchema, input, MEMBERS_COPY.invitationNotFound);
  const id = invitationId as InvitationId;
  const scope = await organisationScope(actor.tenant);
  return span('members.revoke_invitation', { orgId: actor.tenant.orgId }, () =>
    withTenant(scope.ctx, async (tx) => {
      const [row] = await tx
        .select({ email: invitations.email, role: invitations.role, status: invitations.status })
        .from(invitations)
        .where(and(eq(invitations.id, id), eq(invitations.orgId, actor.tenant.orgId)))
        .for('update');
      if (row?.status !== 'pending') throw new NotFound(MEMBERS_COPY.invitationNotFound);
      await tx
        .update(invitations)
        .set({ status: 'canceled', tokenHash: null })
        .where(eq(invitations.id, id));
      await append(tx, scope.ctx, {
        workspaceId: scope.primaryWorkspaceId,
        type: 'member.removed',
        actor: actor.tenant.actor,
        subject: { kind: 'invitation', id },
        summary: `Invitation for the ${row.role} role revoked`,
        payload: { invitationId: id, role: row.role, status: 'canceled' },
      });
      return { email: row.email };
    }),
  );
}

// --- Changing members ------------------------------------------------------------------------

interface TargetMember {
  id: MemberId;
  userId: UserId;
  role: string;
  name: string;
}

/** Locks and returns an active member, applying the self and owner rules (D-163). */
async function lockTarget(
  tx: Tx,
  actor: MembersActor,
  memberId: string,
  touchesOwner: (target: TargetMember) => boolean,
): Promise<TargetMember> {
  const [target] = await tx
    .select({ id: members.id, userId: members.userId, role: members.role, name: users.name })
    .from(members)
    .innerJoin(users, eq(users.id, members.userId))
    .where(
      and(
        eq(members.id, memberId as MemberId),
        eq(members.orgId, actor.tenant.orgId),
        eq(members.status, 'active'),
      ),
    )
    .for('update', { of: members });
  if (!target) throw new NotFound(MEMBERS_COPY.memberNotFound);
  if (target.userId === actor.user.id) throw new Forbidden(MEMBERS_COPY.notYourself);
  if (touchesOwner(target) && actor.role !== 'owner') throw new Forbidden(MEMBERS_COPY.ownerOnly);
  return target;
}

/**
 * Locks the organisation's active Owner rows in ID order. Called first by every change that can
 * remove an Owner, so two Owners demoting each other at once queue instead of deadlocking, and
 * the second sees the first's change (D-163).
 */
async function lockOwners(tx: Tx, orgId: OrgId): Promise<MemberId[]> {
  const owners = await tx
    .select({ id: members.id })
    .from(members)
    .where(and(eq(members.orgId, orgId), eq(members.role, 'owner'), eq(members.status, 'active')))
    .orderBy(asc(members.id))
    .for('update');
  return owners.map((row) => row.id);
}

/** Refuses when `leaving` is the organisation's last active Owner. */
async function assertAnotherOwner(tx: Tx, orgId: OrgId, leaving: MemberId): Promise<void> {
  const owners = await lockOwners(tx, orgId);
  if (!owners.some((id) => id !== leaving)) throw new Conflict(MEMBERS_COPY.lastOwner);
}

/**
 * Refuses to take the Owner role from the break-glass Owner while SSO is enforced (ADR 0003): they
 * are the organisation's way in when its identity provider is unavailable.
 */
async function assertNotBreakGlass(tx: Tx, orgId: OrgId, userId: UserId): Promise<void> {
  const [row] = await tx
    .select({ orgId: organisations.id })
    .from(organisations)
    .innerJoin(ssoConnections, eq(ssoConnections.orgId, organisations.id))
    .where(
      and(
        eq(organisations.id, orgId),
        eq(organisations.ssoEnforced, true),
        eq(ssoConnections.breakGlassUserId, userId),
      ),
    );
  if (row) throw new Conflict(MEMBERS_COPY.breakGlassOwner);
}

/** The row's role select: applies at once and writes `member.role`; unchanged writes nothing. */
export async function changeMemberRole(
  actor: MembersActor,
  input: unknown,
): Promise<{ name: string; role: OrgRole; changed: boolean }> {
  authorize(actor, 'members:manage');
  const { memberId, role } = parseInput(changeMemberRoleSchema, input, 'Choose a role.');
  const scope = await organisationScope(actor.tenant);
  return span('members.change_role', { orgId: actor.tenant.orgId }, () =>
    withTenant(scope.ctx, async (tx) => {
      await lockOwners(tx, actor.tenant.orgId);
      const target = await lockTarget(
        tx,
        actor,
        memberId,
        (t) => t.role === 'owner' || role === 'owner',
      );
      if (target.role === role) return { name: target.name, role, changed: false };
      if (target.role === 'owner') {
        await assertAnotherOwner(tx, actor.tenant.orgId, target.id);
        await assertNotBreakGlass(tx, actor.tenant.orgId, target.userId);
      }
      await tx.update(members).set({ role }).where(eq(members.id, target.id));
      await append(tx, scope.ctx, {
        workspaceId: scope.primaryWorkspaceId,
        type: 'member.role',
        actor: actor.tenant.actor,
        subject: { kind: 'member', id: target.id },
        summary: `Role changed from ${target.role} to ${role}`,
        payload: { memberId: target.id, userId: target.userId, before: target.role, after: role },
      });
      return { name: target.name, role, changed: true };
    }),
  );
}

/** "Remove from organisation": deletes the membership; the account and its other organisations stay. */
export async function removeMember(actor: MembersActor, input: unknown): Promise<{ name: string }> {
  authorize(actor, 'members:manage');
  const { memberId } = parseInput(memberRefSchema, input, MEMBERS_COPY.memberNotFound);
  const scope = await organisationScope(actor.tenant);
  return span('members.remove', { orgId: actor.tenant.orgId }, () =>
    withTenant(scope.ctx, async (tx) => {
      await lockOwners(tx, actor.tenant.orgId);
      const target = await lockTarget(tx, actor, memberId, (t) => t.role === 'owner');
      if (target.role === 'owner') {
        await assertAnotherOwner(tx, actor.tenant.orgId, target.id);
        await assertNotBreakGlass(tx, actor.tenant.orgId, target.userId);
      }
      await tx.delete(members).where(eq(members.id, target.id));
      await append(tx, scope.ctx, {
        workspaceId: scope.primaryWorkspaceId,
        type: 'member.removed',
        actor: actor.tenant.actor,
        subject: { kind: 'member', id: target.id },
        summary: 'Member removed',
        payload: { memberId: target.id, userId: target.userId, role: target.role },
      });
      return { name: target.name };
    }),
  );
}

/**
 * "Reset two-factor" (D-36): removes the member's authenticator and recovery codes and signs them
 * out everywhere, so their next sign-in starts set-up. Passkeys stay (D-160). Writes
 * `member.mfa_reset`.
 */
export async function resetMemberTwoFactor(
  actor: MembersActor,
  input: unknown,
): Promise<{ name: string }> {
  authorize(actor, 'members:manage');
  const { memberId } = parseInput(memberRefSchema, input, MEMBERS_COPY.memberNotFound);
  const scope = await organisationScope(actor.tenant);
  return span('members.reset_two_factor', { orgId: actor.tenant.orgId }, () =>
    withTenant(scope.ctx, async (tx) => {
      const target = await lockTarget(tx, actor, memberId, (t) => t.role === 'owner');
      await tx.delete(twoFactors).where(eq(twoFactors.userId, target.userId));
      await tx.update(users).set({ twoFactorEnabled: false }).where(eq(users.id, target.userId));
      await tx.delete(sessions).where(eq(sessions.userId, target.userId));
      await append(tx, scope.ctx, {
        workspaceId: scope.primaryWorkspaceId,
        type: 'member.mfa_reset',
        actor: actor.tenant.actor,
        subject: { kind: 'member', id: target.id },
        summary: 'Two-factor reset for a member',
        payload: { memberId: target.id, userId: target.userId },
      });
      return { name: target.name };
    }),
  );
}
