// Invitation acceptance and the sign-up wizard's invitations (T7.5, FR-01, FR-14, D-03, D-36,
// D-163). The accept page is anonymous until the person signs in, so the invitation is found by
// its link secret through findInvitationByTokenHash() (SECURITY DEFINER, migration 0032); every
// other read and write runs under withTenant() for the invitation's organisation, with the row
// locked and the hash, status and expiry checked again.

import { randomBytes } from 'node:crypto';
import {
  findInvitationByTokenHash,
  type InvitationId,
  invitations,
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
  withUser,
} from '@weir/db';
import { append } from '@weir/ledger';
import {
  acceptInvitationNewSchema,
  Conflict,
  Forbidden,
  INVITATION_TTL_DAYS,
  invitationTokenSchema,
  MEMBERS_COPY,
  NotFound,
  ORG_ROLE_LABELS,
  type OrgRole,
  passwordIssue,
  ValidationFailed,
} from '@weir/schemas';
import { span } from '@weir/telemetry';
import { and, eq, isNull } from 'drizzle-orm';
import { parseInput } from '../flows/access';
import type { SignUpCreated } from '../identity/sign-up';
import { membershipQuery, userActor } from '../identity/tenancy';
import {
  type InvitationEmail,
  invitationTokenHash,
  invitationUrl,
  newInvitationToken,
  organisationScope,
} from './members';

const { users, accounts } = schema;
const DAY_MS = 86_400_000;
const systemClock = { now: () => new Date() };
const systemActor = { kind: 'system', id: 'invitations', label: 'Invitations' };

export interface InvitationView {
  state: 'valid' | 'expired';
  invitationId: InvitationId;
  organisationName: string;
  inviterName: string;
  role: OrgRole;
  roleLabel: string;
  /** The invited address (shown to whoever holds the link, who received it there). */
  email: string;
  /** The address already has a Weir account: accept by signing in. */
  hasAccount: boolean;
}

interface LockedInvitation {
  id: InvitationId;
  orgId: OrgId;
  email: string;
  role: string;
  inviterId: UserId;
  expiresAt: string;
}

async function lookup(token: string) {
  const parsed = invitationTokenSchema.safeParse(token);
  if (!parsed.success) return null;
  const tokenHash = invitationTokenHash(parsed.data);
  const ref = await findInvitationByTokenHash(tokenHash);
  return ref ? { ...ref, tokenHash } : null;
}

/** Locks the pending invitation with this hash; throws the page's copy when it cannot be used. */
async function lockPending(
  tx: Tx,
  ref: { id: InvitationId; orgId: OrgId; tokenHash: string },
  now: Date,
): Promise<LockedInvitation> {
  const [row] = await tx
    .select({
      id: invitations.id,
      orgId: invitations.orgId,
      email: invitations.email,
      role: invitations.role,
      inviterId: invitations.inviterId,
      expiresAt: invitations.expiresAt,
    })
    .from(invitations)
    .where(
      and(
        eq(invitations.id, ref.id),
        eq(invitations.orgId, ref.orgId),
        eq(invitations.status, 'pending'),
        eq(invitations.tokenHash, ref.tokenHash),
      ),
    )
    .for('update');
  if (!row) throw new NotFound(MEMBERS_COPY.invitationUsed);
  if (Date.parse(row.expiresAt) <= now.getTime())
    throw new Conflict(MEMBERS_COPY.invitationExpired);
  return row;
}

/** What the accept page shows for a link, or null when the link is unknown, used or revoked. */
export async function viewInvitation(
  token: string,
  deps: { clock?: { now(): Date } } = {},
): Promise<InvitationView | null> {
  const ref = await lookup(token);
  if (!ref) return null;
  const now = (deps.clock ?? systemClock).now();
  return span('invitations.view', { orgId: ref.orgId }, () =>
    withTenant({ orgId: ref.orgId, workspaceIds: [], actor: systemActor }, async (tx) => {
      const [row] = await tx
        .select({
          email: invitations.email,
          role: invitations.role,
          status: invitations.status,
          expiresAt: invitations.expiresAt,
          organisationName: organisations.name,
          inviterName: users.name,
        })
        .from(invitations)
        .innerJoin(organisations, eq(organisations.id, invitations.orgId))
        .innerJoin(users, eq(users.id, invitations.inviterId))
        .where(and(eq(invitations.id, ref.id), eq(invitations.tokenHash, ref.tokenHash)));
      if (row?.status !== 'pending') return null;
      const [account] = await tx
        .select({ id: users.id })
        .from(users)
        .where(eq(users.email, row.email))
        .limit(1);
      const role = row.role as OrgRole;
      return {
        state: Date.parse(row.expiresAt) <= now.getTime() ? 'expired' : 'valid',
        invitationId: ref.id,
        organisationName: row.organisationName,
        inviterName: row.inviterName,
        role,
        roleLabel: ORG_ROLE_LABELS[role] ?? row.role,
        email: row.email,
        hasAccount: Boolean(account),
      };
    }),
  );
}

export interface AcceptedInvitation {
  orgId: OrgId;
  orgSlug: string;
  userId: UserId;
  email: string;
  /** The person was already an active member; nothing but the invitation changed. */
  alreadyMember: boolean;
}

async function join(
  tx: Tx,
  ctx: TenantCtx,
  primaryWorkspaceId: WorkspaceId,
  invitation: LockedInvitation,
  userId: UserId,
): Promise<boolean> {
  const [existing] = await tx
    .select({ id: members.id, status: members.status })
    .from(members)
    .where(and(eq(members.orgId, invitation.orgId), eq(members.userId, userId)))
    .for('update');
  await tx
    .update(invitations)
    .set({ status: 'accepted', tokenHash: null })
    .where(eq(invitations.id, invitation.id));
  if (existing?.status === 'active') return true;
  let memberId = existing?.id;
  if (memberId) {
    await tx
      .update(members)
      .set({ status: 'active', role: invitation.role })
      .where(eq(members.id, memberId));
  } else {
    memberId = newId('mem');
    await tx.insert(members).values({
      id: memberId,
      orgId: invitation.orgId,
      userId,
      role: invitation.role,
      status: 'active',
      invitedBy: invitation.inviterId,
    });
  }
  await append(tx, ctx, {
    workspaceId: primaryWorkspaceId,
    type: 'member.joined',
    actor: ctx.actor,
    subject: { kind: 'member', id: memberId },
    summary: `Member joined with the ${invitation.role} role`,
    payload: { userId, invitationId: invitation.id, role: invitation.role, via: 'invitation' },
  });
  return false;
}

async function orgSlug(tx: Tx, orgId: OrgId): Promise<string> {
  const [org] = await tx
    .select({ slug: organisations.slug })
    .from(organisations)
    .where(eq(organisations.id, orgId));
  return org?.slug ?? '';
}

/**
 * Accepting as a new person (no account for the invited address): creates the user with the
 * email verified (D-03: the link proves the inbox), their password credential and the membership,
 * and writes `member.joined`, in one transaction. The caller signs them in afterwards.
 */
export async function acceptInvitationAsNewUser(
  input: unknown,
  deps: { hashPassword: (password: string) => Promise<string>; clock?: { now(): Date } },
): Promise<AcceptedInvitation> {
  const { token, name, password } = parseInput(
    acceptInvitationNewSchema,
    input,
    'The invitation could not be accepted. Fix the fields listed in errors.',
  );
  const ref = await lookup(token);
  if (!ref) throw new NotFound(MEMBERS_COPY.invitationUsed);
  const now = (deps.clock ?? systemClock).now();
  const passwordHash = await deps.hashPassword(password);
  const userId: UserId = newId('usr');
  const actor = userActor(userId, name);
  const scope = await organisationScope({ orgId: ref.orgId, workspaceIds: [], actor });
  const ctx: TenantCtx = { ...scope.ctx, userId };
  return span('invitations.accept_new', { orgId: ref.orgId }, () =>
    withTenant(ctx, async (tx) => {
      const invitation = await lockPending(tx, ref, now);
      const [existing] = await tx
        .select({ id: users.id })
        .from(users)
        .where(eq(users.email, invitation.email))
        .limit(1);
      if (existing) throw new Conflict(MEMBERS_COPY.invitationHasAccount);
      const issue = passwordIssue(password, invitation.email);
      if (issue) {
        throw new ValidationFailed('The invitation could not be accepted.', [
          { path: 'password', message: issue },
        ]);
      }
      await tx
        .insert(users)
        .values({ id: userId, name, email: invitation.email, emailVerified: true });
      await tx.insert(accounts).values({
        id: randomBytes(24).toString('base64url'),
        userId,
        accountId: userId,
        providerId: 'credential',
        password: passwordHash,
      });
      await join(tx, ctx, scope.primaryWorkspaceId, invitation, userId);
      return {
        orgId: ref.orgId,
        orgSlug: await orgSlug(tx, ref.orgId),
        userId,
        email: invitation.email,
        alreadyMember: false,
      };
    }),
  );
}

/** Accepting while signed in: the session's address must be the invited one. */
export async function acceptInvitationAsUser(
  token: string,
  user: { id: string; name: string; email: string },
  deps: { clock?: { now(): Date } } = {},
): Promise<AcceptedInvitation> {
  const ref = await lookup(token);
  if (!ref) throw new NotFound(MEMBERS_COPY.invitationUsed);
  const now = (deps.clock ?? systemClock).now();
  const userId = user.id as UserId;
  const actor = userActor(userId, user.name);
  const scope = await organisationScope({ orgId: ref.orgId, workspaceIds: [], actor });
  const ctx: TenantCtx = { ...scope.ctx, userId };
  return span('invitations.accept', { orgId: ref.orgId }, () =>
    withTenant(ctx, async (tx) => {
      const invitation = await lockPending(tx, ref, now);
      if (invitation.email !== user.email.trim().toLowerCase()) {
        throw new Forbidden(MEMBERS_COPY.invitationWrongUser);
      }
      const alreadyMember = await join(tx, ctx, scope.primaryWorkspaceId, invitation, userId);
      return {
        orgId: ref.orgId,
        orgSlug: await orgSlug(tx, ref.orgId),
        userId,
        email: invitation.email,
        alreadyMember,
      };
    }),
  );
}

// --- Sign-up wizard (auth.md §7 step 4) ------------------------------------------------------

/**
 * Step 4's teammates, inside the sign-up transaction (`afterProvision`): one pending invitation
 * per address with the Builder role and `member.invited`. No link and no email yet: they go out
 * when the owner verifies their address (`sendPendingInvitations`, D-163).
 */
export async function createSignUpInvitations(
  tx: Tx,
  created: SignUpCreated,
  owner: { name: string; email: string },
  emails: readonly string[],
  deps: { clock?: { now(): Date } } = {},
): Promise<number> {
  const now = (deps.clock ?? systemClock).now();
  const expiresAt = new Date(now.getTime() + INVITATION_TTL_DAYS * DAY_MS).toISOString();
  const ctx: TenantCtx = {
    orgId: created.orgId,
    workspaceIds: [created.workspaceId],
    userId: created.userId,
    actor: userActor(created.userId, owner.name),
  };
  let count = 0;
  for (const email of new Set(emails)) {
    if (email === owner.email) continue;
    const id: InvitationId = newId('inv');
    await tx.insert(invitations).values({
      id,
      orgId: created.orgId,
      email,
      role: 'builder',
      status: 'pending',
      inviterId: created.userId,
      expiresAt,
    });
    await append(tx, ctx, {
      workspaceId: created.workspaceId,
      type: 'member.invited',
      actor: ctx.actor,
      subject: { kind: 'invitation', id },
      summary: 'Invitation sent for the builder role',
      payload: { invitationId: id, role: 'builder', expiresAt, via: 'sign_up' },
    });
    count += 1;
  }
  return count;
}

/**
 * Emails the invitations a newly verified owner made in the sign-up wizard (never sent, inviter
 * is them), in every organisation they own. Safe to call again: sent invitations are skipped.
 * Returns how many emails went out.
 */
export async function sendPendingInvitations(
  user: { id: string; name: string },
  deps: {
    sendInvitation: (email: InvitationEmail) => Promise<void>;
    baseUrl: string;
    clock?: { now(): Date };
  },
): Promise<number> {
  const userId = user.id as UserId;
  const actor = userActor(userId, user.name);
  const now = (deps.clock ?? systemClock).now();
  const expiresAt = new Date(now.getTime() + INVITATION_TTL_DAYS * DAY_MS).toISOString();
  const owned = (await withUser({ userId, actor }, (tx) => membershipQuery(tx, userId))).filter(
    (row) => row.role === 'owner',
  );
  let sent = 0;
  for (const org of owned) {
    const toSend = await withTenant(
      { orgId: org.orgId, workspaceIds: [], userId, actor },
      async (tx) => {
        const rows = await tx
          .select({ id: invitations.id, email: invitations.email, role: invitations.role })
          .from(invitations)
          .where(
            and(
              eq(invitations.orgId, org.orgId),
              eq(invitations.status, 'pending'),
              eq(invitations.inviterId, userId),
              isNull(invitations.sentAt),
            ),
          )
          .for('update');
        const out: { to: string; token: string; role: string }[] = [];
        for (const row of rows) {
          const { token, tokenHash } = newInvitationToken();
          await tx
            .update(invitations)
            .set({ tokenHash, sentAt: now.toISOString(), expiresAt })
            .where(eq(invitations.id, row.id));
          out.push({ to: row.email, token, role: row.role });
        }
        return out;
      },
    );
    const results = await Promise.allSettled(
      toSend.map((item) =>
        deps.sendInvitation({
          to: item.to,
          inviterName: user.name,
          organisationName: org.name,
          roleLabel: ORG_ROLE_LABELS[item.role as OrgRole] ?? item.role,
          url: invitationUrl(deps.baseUrl, item.token),
          expiresAt,
        }),
      ),
    );
    sent += results.filter((r) => r.status === 'fulfilled').length;
  }
  return sent;
}
