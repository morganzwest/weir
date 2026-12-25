// Members and invitations against the real migrations and roles (T7.5, FR-14, D-36, D-163):
// owner rules (at least one owner, Owner-only changes to owners, nothing to oneself), invites
// with skipping and refreshing, resend and revoke, acceptance for new and existing people with
// expiry, removal, the admin two-factor reset, the sign-up wizard's deferred invitations, the
// ledger entries and organisation isolation.

import {
  closeDatabase,
  configureDatabase,
  newId,
  runMigrations,
  schema,
  type TenantCtx,
  type Tx,
  type UserId,
  withTenant,
} from '@weir/db';
import { Conflict, Forbidden, NotFound, signUpSchema, ValidationFailed } from '@weir/schemas';
import { startPostgres, type TestPostgres } from '@weir/testing';
import { and, eq } from 'drizzle-orm';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { type SignUpCreated, signUpOwner } from '../identity/sign-up';
import { acceptInvitationAsNewUser, acceptInvitationAsUser, viewInvitation } from './accept';
import {
  changeMemberRole,
  type InvitationEmail,
  inviteMembers,
  listMembers,
  type MembersActor,
  removeMember,
  resendInvitation,
  resetMemberTwoFactor,
  revokeInvitation,
} from './members';

const hashPassword = async (password: string) => `test-hash:${password.length}`;
let counter = 0;

interface Org extends SignUpCreated {
  ownerName: string;
}

async function newOrg(): Promise<Org> {
  counter += 1;
  const ownerName = `Owner ${counter}`;
  const email = `owner${counter}-${Date.now()}@nqg.example`;
  const result = await signUpOwner(
    signUpSchema.parse({
      name: ownerName,
      email,
      password: 'correct horse battery staple',
      organisationName: `Org ${counter}`,
    }),
    { hashPassword },
  );
  if (result.kind !== 'created') throw new Error('expected a new organisation');
  return { ...result, ownerName };
}

const tenantOf = (org: SignUpCreated, userId: UserId, name: string): TenantCtx => ({
  orgId: org.orgId,
  workspaceIds: [org.workspaceId],
  userId,
  actor: { kind: 'user', id: userId, label: name },
});

const actorFor = (org: SignUpCreated, userId: UserId, role: string, name = 'Someone') =>
  ({
    tenant: tenantOf(org, userId, name),
    role,
    user: { id: userId, name },
  }) satisfies MembersActor;

const ownerOf = (org: Org) => actorFor(org, org.userId, 'owner', org.ownerName);

async function identity<T>(write: (tx: Tx) => Promise<T>): Promise<T> {
  return withTenant(
    { orgId: newId('org'), workspaceIds: [], actor: { kind: 'system', id: 't', label: 't' } },
    write,
  );
}

async function addMember(org: SignUpCreated, role: string) {
  const userId = newId('usr');
  await identity(async (tx) => {
    await tx.insert(schema.users).values({
      id: userId,
      name: `Person ${userId.slice(-4)}`,
      email: `${userId}@nqg.example`,
      emailVerified: true,
    });
  });
  const memberId = newId('mem');
  await withTenant(tenantOf(org, org.userId, 'Owner'), async (tx) => {
    await tx
      .insert(schema.members)
      .values({ id: memberId, orgId: org.orgId, userId, role, status: 'active' });
  });
  return { userId, memberId, email: `${userId}@nqg.example` };
}

async function ownerMemberId(org: SignUpCreated) {
  return org.memberId;
}

function mailbox() {
  const sent: InvitationEmail[] = [];
  return {
    sent,
    deps: {
      baseUrl: 'https://console.test/',
      sendInvitation: async (email: InvitationEmail) => {
        sent.push(email);
      },
    },
    tokenOf: (to: string) => {
      const mail = [...sent].reverse().find((m) => m.to === to);
      return mail?.url.split('/invite/')[1] ?? '';
    },
  };
}

async function ledgerTypes(org: SignUpCreated) {
  const rows = await withTenant(tenantOf(org, org.userId, 'Owner'), (tx) =>
    tx
      .select({ type: schema.ledgerEntries.type, summary: schema.ledgerEntries.summary })
      .from(schema.ledgerEntries)
      .where(eq(schema.ledgerEntries.workspaceId, org.workspaceId)),
  );
  return rows;
}

async function rejects<T>(promise: Promise<unknown>, type: new (...args: never[]) => T) {
  await expect(promise).rejects.toBeInstanceOf(type);
}

describe('members and invitations (T7.5)', () => {
  let pg: TestPostgres;

  beforeAll(async () => {
    pg = await startPostgres({ migrate: runMigrations });
    await configureDatabase({ appUrl: pg.appUrl, ownerUrl: pg.ownerUrl });
  });

  afterAll(async () => {
    await closeDatabase();
    await pg?.stop();
  });

  it('keeps at least one owner and lets only owners touch owners', async () => {
    const org = await newOrg();
    const owner = ownerOf(org);
    const admin = await addMember(org, 'admin');
    const adminActor = actorFor(org, admin.userId, 'admin');
    const second = await addMember(org, 'builder');

    // Nobody changes their own membership; the sole owner cannot be demoted by anyone.
    await rejects(
      changeMemberRole(owner, { memberId: await ownerMemberId(org), role: 'admin' }),
      Forbidden,
    );
    // Admins may not make owners or touch owners.
    await rejects(
      changeMemberRole(adminActor, { memberId: second.memberId, role: 'owner' }),
      Forbidden,
    );
    await rejects(removeMember(adminActor, { memberId: org.memberId }), Forbidden);
    await rejects(resetMemberTwoFactor(adminActor, { memberId: org.memberId }), Forbidden);
    // Admins manage everyone else.
    expect(
      await changeMemberRole(adminActor, { memberId: second.memberId, role: 'approver' }),
    ).toMatchObject({ role: 'approver', changed: true });
    // Builders manage nobody.
    const builder = await addMember(org, 'builder');
    await rejects(
      changeMemberRole(actorFor(org, builder.userId, 'builder'), {
        memberId: second.memberId,
        role: 'viewer',
      }),
      Forbidden,
    );

    // A second owner: then the first may be demoted by the second, but not the last one.
    await changeMemberRole(owner, { memberId: second.memberId, role: 'owner' });
    const secondOwner = actorFor(org, second.userId, 'owner');
    expect(
      await changeMemberRole(secondOwner, { memberId: org.memberId, role: 'admin' }),
    ).toMatchObject({ changed: true });
    const demoted = actorFor(org, org.userId, 'admin');
    await rejects(removeMember(demoted, { memberId: second.memberId }), Forbidden);
    // Concurrency: two owners demoting each other at once leaves exactly one owner.
    await changeMemberRole(secondOwner, { memberId: org.memberId, role: 'owner' });
    const results = await Promise.allSettled([
      changeMemberRole(owner, { memberId: second.memberId, role: 'admin' }),
      changeMemberRole(secondOwner, { memberId: org.memberId, role: 'admin' }),
    ]);
    expect(results.filter((r) => r.status === 'fulfilled')).toHaveLength(1);
    const rejected = results.find((r) => r.status === 'rejected') as PromiseRejectedResult;
    expect(rejected.reason).toBeInstanceOf(Conflict);
    const owners = await withTenant(owner.tenant, (tx) =>
      tx
        .select({ id: schema.members.id })
        .from(schema.members)
        .where(and(eq(schema.members.orgId, org.orgId), eq(schema.members.role, 'owner'))),
    );
    expect(owners).toHaveLength(1);

    const entries = await ledgerTypes(org);
    const roles = entries.filter((e) => e.type === 'member.role');
    expect(roles.length).toBeGreaterThanOrEqual(4);
    expect(roles[0]?.summary).toBe('Role changed from builder to approver');
  });

  it('invites, skips members, refreshes open invitations, resends and revokes', async () => {
    const org = await newOrg();
    const owner = ownerOf(org);
    const member = await addMember(org, 'viewer');
    const mail = mailbox();

    await rejects(
      inviteMembers(owner, { emails: 'bad, also@', role: 'builder' }, mail.deps),
      ValidationFailed,
    );
    const first = await inviteMembers(
      owner,
      { emails: `new.person@acme.test, ${member.email}`, role: 'approver' },
      mail.deps,
    );
    expect(first).toEqual({ sent: 1, alreadyMembers: 1, failed: 0, links: [] });
    expect(mail.sent[0]).toMatchObject({
      to: 'new.person@acme.test',
      inviterName: org.ownerName,
      roleLabel: 'Approver',
    });
    expect(mail.sent[0]?.url).toMatch(/^https:\/\/console\.test\/invite\/[A-Za-z0-9_-]{43}$/);

    // The same address again: the open invitation is refreshed (new role, new link), not doubled.
    const firstToken = mail.tokenOf('new.person@acme.test');
    await inviteMembers(owner, { emails: 'NEW.person@acme.test', role: 'viewer' }, mail.deps);
    const view = await listMembers(owner);
    expect(view.invitations).toHaveLength(1);
    expect(view.invitations[0]).toMatchObject({
      role: 'viewer',
      status: 'invited',
      name: 'New Person',
    });
    expect(await viewInvitation(firstToken)).toBeNull();
    const invitationId = view.invitations[0]?.invitationId ?? '';

    // Resend inside the cool-down is refused; a minute later it issues a new link.
    await rejects(resendInvitation(owner, { invitationId }, mail.deps), Conflict);
    const later = { now: () => new Date(Date.now() + 61_000) };
    const before = mail.tokenOf('new.person@acme.test');
    await resendInvitation(owner, { invitationId }, { ...mail.deps, clock: later });
    expect(mail.tokenOf('new.person@acme.test')).not.toBe(before);
    expect(await viewInvitation(before)).toBeNull();

    // Revoke: the link stops working and the ledger records it without the address.
    const live = mail.tokenOf('new.person@acme.test');
    await revokeInvitation(owner, { invitationId });
    expect(await viewInvitation(live)).toBeNull();
    await rejects(revokeInvitation(owner, { invitationId }), NotFound);
    expect((await listMembers(owner)).invitations).toEqual([]);

    const entries = await ledgerTypes(org);
    expect(entries.filter((e) => e.type === 'member.invited')).toHaveLength(2);
    expect(entries.find((e) => e.type === 'member.removed')?.summary).toBe(
      'Invitation for the viewer role revoked',
    );
    expect(JSON.stringify(entries)).not.toContain('acme.test');

    // Another organisation cannot see or touch these invitations.
    const other = await newOrg();
    await rejects(revokeInvitation(ownerOf(other), { invitationId }), NotFound);
  });

  it('accepts as a new person, as an existing person, and refuses expired or foreign links', async () => {
    const org = await newOrg();
    const owner = ownerOf(org);
    const mail = mailbox();
    const existing = await addMember(await newOrg(), 'builder');
    await inviteMembers(
      owner,
      { emails: `fresh@acme.test, ${existing.email}`, role: 'builder' },
      mail.deps,
    );

    const freshToken = mail.tokenOf('fresh@acme.test');
    expect(await viewInvitation(freshToken)).toMatchObject({
      state: 'valid',
      email: 'fresh@acme.test',
      hasAccount: false,
      roleLabel: 'Builder',
      inviterName: org.ownerName,
    });
    await rejects(
      acceptInvitationAsNewUser(
        { token: freshToken, name: 'Fresh Person', password: 'fresh@acme.test' },
        { hashPassword },
      ),
      ValidationFailed,
    );
    const accepted = await acceptInvitationAsNewUser(
      { token: freshToken, name: 'Fresh Person', password: 'a long enough password' },
      { hashPassword },
    );
    expect(accepted).toMatchObject({ orgId: org.orgId, email: 'fresh@acme.test' });
    const [user] = await identity((tx) =>
      tx.select().from(schema.users).where(eq(schema.users.id, accepted.userId)),
    );
    expect(user?.emailVerified).toBe(true);
    // A used link cannot be used twice.
    expect(await viewInvitation(freshToken)).toBeNull();
    await rejects(
      acceptInvitationAsNewUser(
        { token: freshToken, name: 'Fresh Person', password: 'a long enough password' },
        { hashPassword },
      ),
      NotFound,
    );

    // Existing account: only that signed-in person may accept; a new account is refused.
    const existingToken = mail.tokenOf(existing.email);
    expect(await viewInvitation(existingToken)).toMatchObject({ hasAccount: true });
    await rejects(
      acceptInvitationAsNewUser(
        { token: existingToken, name: 'Impostor', password: 'a long enough password' },
        { hashPassword },
      ),
      Conflict,
    );
    await rejects(
      acceptInvitationAsUser(existingToken, {
        id: accepted.userId,
        name: 'Fresh Person',
        email: 'fresh@acme.test',
      }),
      Forbidden,
    );
    // Expired: refused.
    const expired = { now: () => new Date(Date.now() + 8 * 86_400_000) };
    expect(await viewInvitation(existingToken, { clock: expired })).toMatchObject({
      state: 'expired',
    });
    await rejects(
      acceptInvitationAsUser(
        existingToken,
        { id: existing.userId, name: 'X', email: existing.email },
        { clock: expired },
      ),
      Conflict,
    );
    const joined = await acceptInvitationAsUser(existingToken, {
      id: existing.userId,
      name: 'X',
      email: existing.email.toUpperCase(),
    });
    expect(joined.alreadyMember).toBe(false);

    const view = await listMembers(owner);
    expect(view.members.map((m) => m.email).sort()).toEqual(
      [existing.email, 'fresh@acme.test', view.members.find((m) => m.you)?.email].sort(),
    );
    const entries = await ledgerTypes(org);
    expect(entries.filter((e) => e.type === 'member.joined').map((e) => e.summary)).toEqual([
      'Member joined with the builder role',
      'Member joined with the builder role',
    ]);
  });

  it('removes members and resets two-factor with sessions revoked', async () => {
    const org = await newOrg();
    const owner = ownerOf(org);
    const target = await addMember(org, 'builder');
    await identity(async (tx) => {
      await tx
        .update(schema.users)
        .set({ twoFactorEnabled: true })
        .where(eq(schema.users.id, target.userId));
      await tx.insert(schema.twoFactors).values({
        id: `tf_${target.userId}`,
        userId: target.userId,
        secret: 'sealed',
        backupCodes: 'sealed',
      });
      await tx.insert(schema.sessions).values({
        id: `s_${target.userId}`,
        userId: target.userId,
        token: `t_${target.userId}`,
        expiresAt: new Date(Date.now() + 3_600_000),
      });
    });
    expect(
      (await listMembers(owner)).members.find((m) => m.userId === target.userId),
    ).toMatchObject({
      twoFactor: 'authenticator',
    });

    await resetMemberTwoFactor(owner, { memberId: target.memberId });
    const after = await identity(async (tx) => ({
      user: (await tx.select().from(schema.users).where(eq(schema.users.id, target.userId)))[0],
      factors: await tx
        .select()
        .from(schema.twoFactors)
        .where(eq(schema.twoFactors.userId, target.userId)),
      sessions: await tx
        .select()
        .from(schema.sessions)
        .where(eq(schema.sessions.userId, target.userId)),
    }));
    expect(after.user?.twoFactorEnabled).toBe(false);
    expect(after.factors).toEqual([]);
    expect(after.sessions).toEqual([]);

    await removeMember(owner, { memberId: target.memberId });
    expect((await listMembers(owner)).members.some((m) => m.userId === target.userId)).toBe(false);
    await rejects(removeMember(owner, { memberId: target.memberId }), NotFound);
    const entries = await ledgerTypes(org);
    expect(entries.map((e) => e.type)).toEqual(
      expect.arrayContaining(['member.mfa_reset', 'member.removed']),
    );
    expect(entries.find((e) => e.type === 'member.removed')?.summary).toBe('Member removed');
  });

  it('hands the links to the inviter when the install cannot send email', async () => {
    const org = await newOrg();
    const owner = ownerOf(org);
    const deps = { baseUrl: 'https://console.test/', sendInvitation: null };
    const invited = await inviteMembers(
      owner,
      { emails: 'first@acme.test, second@acme.test', role: 'approver' },
      deps,
    );
    expect(invited).toMatchObject({ sent: 0, failed: 0, alreadyMembers: 0 });
    expect(invited.links.map((link) => [link.email, link.roleLabel])).toEqual([
      ['first@acme.test', 'Approver'],
      ['second@acme.test', 'Approver'],
    ]);
    const tokenIn = (url = '') => url.split('https://console.test/invite/')[1] ?? '';
    const firstToken = tokenIn(invited.links[0]?.url);
    expect(await viewInvitation(firstToken)).toMatchObject({
      state: 'valid',
      email: 'first@acme.test',
    });

    // A new link straight away: no cool-down, and the old link stops working.
    const invitationId = (await listMembers(owner)).invitations[0]?.invitationId ?? '';
    const again = await resendInvitation(owner, { invitationId }, deps);
    expect(again.link).toMatchObject({ email: 'first@acme.test', roleLabel: 'Approver' });
    expect(await viewInvitation(firstToken)).toBeNull();
    expect(await viewInvitation(tokenIn(again.link?.url))).toMatchObject({ state: 'valid' });

    // The ledger says a link was made, without the address or the link.
    const entries = await ledgerTypes(org);
    expect(entries.filter((e) => e.type === 'member.invited').map((e) => e.summary)).toEqual([
      'Invitation link created for the approver role',
      'Invitation link created for the approver role',
    ]);
    expect(JSON.stringify(entries)).not.toMatch(/acme\.test|invite\//);

    // Only people who may invite get links.
    const builder = await addMember(org, 'builder');
    const builderActor = actorFor(org, builder.userId, 'builder');
    await rejects(
      inviteMembers(builderActor, { emails: 'x@acme.test', role: 'viewer' }, deps),
      Forbidden,
    );
    await rejects(resendInvitation(builderActor, { invitationId }, deps), Forbidden);
  });
});
