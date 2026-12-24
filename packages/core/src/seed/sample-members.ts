// The prototype's other members (sim-engine §8.2, D-136) for the reference tenant: Priya Shah
// (Admin), Tom Hughes and Sam Okafor (Approvers, so approvals have people to decide them and the
// bell has someone to tell), Lena Madsen (Builder), and Daniel Brooks, who is still invited
// (a pending invitation, no account). Seeded members sign in with the owner's seed password.
// D-200: Priya Shah and Sam Okafor have an authenticator app (TOTP, with a random secret sealed
// as Better Auth seals it, never printed), so Members and the Two-factor card show the prototype's
// mix; Tom Hughes stays without one because the release gate signs in as him with the password,
// and the owner stays without one so the demo password sign-in keeps working. Each member gets one
// expired session row dated in the past, so "Last active" reads as in the prototype. Safe to run
// again: users are matched by email, memberships by organisation and user, the invitation by
// email; two-factor and the session row are only added when the user has none.

import { randomBytes, randomInt } from 'node:crypto';
import {
  type InvitationId,
  type MemberId,
  newId,
  type OrgId,
  schema,
  type TenantCtx,
  type UserId,
  type WorkspaceId,
  withTenant,
} from '@weir/db';
import { append } from '@weir/ledger';
import { and, eq } from 'drizzle-orm';

type SeedRole = 'admin' | 'builder' | 'approver' | 'viewer';

interface SampleMember {
  key: 'priya' | 'tom' | 'sam' | 'lena' | 'daniel';
  name: string;
  email: string;
  role: SeedRole;
  /** `invited`: a pending invitation only, as the prototype shows Daniel Brooks. */
  status: 'active' | 'invited';
  /** Enrolled in an authenticator app (D-200). */
  totp?: boolean;
  /** Minutes since the member was last active (the start of their latest session). */
  lastActiveMinutes?: number;
}

/** sim-engine §8.2, emails `first.last@nqg.example`. */
const SAMPLE_MEMBERS: readonly SampleMember[] = [
  {
    key: 'priya',
    name: 'Priya Shah',
    email: 'priya.shah@nqg.example',
    role: 'admin',
    status: 'active',
    totp: true,
    lastActiveMinutes: 95,
  },
  {
    key: 'tom',
    name: 'Tom Hughes',
    email: 'tom.hughes@nqg.example',
    role: 'approver',
    status: 'active',
    lastActiveMinutes: 26 * 60,
  },
  {
    key: 'sam',
    name: 'Sam Okafor',
    email: 'sam.okafor@nqg.example',
    role: 'approver',
    status: 'active',
    totp: true,
    lastActiveMinutes: 3 * 24 * 60,
  },
  {
    key: 'lena',
    name: 'Lena Madsen',
    email: 'lena.madsen@nqg.example',
    role: 'builder',
    status: 'active',
    lastActiveMinutes: 9 * 24 * 60,
  },
  {
    key: 'daniel',
    name: 'Daniel Brooks',
    email: 'daniel.brooks@nqg.example',
    role: 'viewer',
    status: 'invited',
  },
];

/** Days a seeded invitation stays open (the console's invitation lifetime is T7.5's). */
const INVITATION_DAYS = 7;

export interface SeededMember {
  key: SampleMember['key'];
  role: SeedRole;
  status: 'active' | 'invited';
  /** The user (active members) or the invitation (invited). */
  id: UserId | InvitationId;
  created: boolean;
}

export interface SampleMemberOptions {
  /** The seed password, hashed once per new user with Better Auth's hasher. */
  password: string;
  hashPassword: (password: string) => Promise<string>;
  /** The organisation's primary workspace, whose chain holds organisation entries (D-09). */
  primaryWorkspaceId: WorkspaceId;
  now?: () => Date;
  /**
   * Seals a TOTP secret or the backup codes as Better Auth's two-factor plugin stores them
   * (symmetric encryption with the auth secret). Without it no member is enrolled.
   */
  sealTwoFactor?: (plain: string) => Promise<string>;
}

/** Adds the prototype's other members and the pending invitation to `orgId`. */
export async function seedSampleMembers(
  tenant: TenantCtx,
  orgId: OrgId,
  options: SampleMemberOptions,
): Promise<SeededMember[]> {
  const now = (options.now ?? (() => new Date()))();
  const seeded: SeededMember[] = [];
  for (const sample of SAMPLE_MEMBERS) {
    seeded.push(
      sample.status === 'invited'
        ? await ensureInvitation(tenant, orgId, sample, options, now)
        : await ensureMember(tenant, orgId, sample, options),
    );
    const member = seeded.at(-1);
    if (member?.status === 'active') {
      await ensureActivity(tenant, member.id as UserId, sample, options, now);
    }
  }
  return seeded;
}

const BASE32 = 'ABCDEFGHIJKLMNOPQRSTUVWXYZ234567';
const randomText = (alphabet: string, length: number) =>
  Array.from({ length }, () => alphabet[randomInt(alphabet.length)]).join('');

/** D-200: the sample member's authenticator app and one past (expired) session. */
async function ensureActivity(
  tenant: TenantCtx,
  userId: UserId,
  sample: SampleMember,
  options: SampleMemberOptions,
  now: Date,
): Promise<void> {
  const seal = options.sealTwoFactor;
  // Seal outside the transaction; nothing here is logged or returned.
  const secrets =
    sample.totp && seal
      ? {
          secret: await seal(randomText(BASE32, 32)),
          backupCodes: await seal(
            JSON.stringify(
              Array.from({ length: 10 }, () => randomText('abcdefghjkmnpqrstuvwxyz23456789', 10)),
            ),
          ),
        }
      : null;
  await withTenant(tenant, async (tx) => {
    if (secrets) {
      const [enrolled] = await tx
        .select({ id: schema.twoFactors.id })
        .from(schema.twoFactors)
        .where(eq(schema.twoFactors.userId, userId))
        .limit(1);
      if (!enrolled) {
        await tx.insert(schema.twoFactors).values({
          id: randomBytes(16).toString('base64url'),
          userId,
          secret: secrets.secret,
          backupCodes: secrets.backupCodes,
          verified: true,
        });
        await tx
          .update(schema.users)
          .set({ twoFactorEnabled: true })
          .where(eq(schema.users.id, userId));
      }
    }
    if (sample.lastActiveMinutes === undefined) return;
    const [session] = await tx
      .select({ id: schema.sessions.id })
      .from(schema.sessions)
      .where(eq(schema.sessions.userId, userId))
      .limit(1);
    if (session) return;
    const startedAt = new Date(now.getTime() - sample.lastActiveMinutes * 60_000);
    // Expired a minute before the seed ran, so the row can never be used to sign in.
    await tx.insert(schema.sessions).values({
      id: randomBytes(16).toString('base64url'),
      userId,
      token: randomBytes(32).toString('base64url'),
      expiresAt: new Date(now.getTime() - 60_000),
      authMethod: 'password',
      createdAt: startedAt,
      updatedAt: startedAt,
    });
  });
}

async function ensureMember(
  tenant: TenantCtx,
  orgId: OrgId,
  sample: SampleMember,
  options: SampleMemberOptions,
): Promise<SeededMember> {
  const [existing] = await withTenant(tenant, (tx) =>
    tx
      .select({ id: schema.users.id })
      .from(schema.users)
      .where(eq(schema.users.email, sample.email))
      .limit(1),
  );
  // Hash outside the transaction: scrypt is slow on purpose.
  const passwordHash = existing ? null : await options.hashPassword(options.password);
  return withTenant(tenant, async (tx) => {
    let userId = existing?.id;
    if (!userId) {
      userId = newId('usr');
      await tx.insert(schema.users).values({
        id: userId,
        name: sample.name,
        email: sample.email,
        emailVerified: true,
      });
      await tx.insert(schema.accounts).values({
        id: randomBytes(24).toString('base64url'),
        userId,
        accountId: userId,
        providerId: 'credential',
        password: passwordHash,
      });
    }
    const [member] = await tx
      .select({ id: schema.members.id })
      .from(schema.members)
      .where(and(eq(schema.members.orgId, orgId), eq(schema.members.userId, userId)));
    if (member) {
      return { key: sample.key, role: sample.role, status: 'active', id: userId, created: false };
    }
    const memberId: MemberId = newId('mem');
    await tx.insert(schema.members).values({
      id: memberId,
      orgId,
      userId,
      role: sample.role,
      status: 'active',
      invitedBy: tenant.userId ?? null,
    });
    // D-95: the summary names the role, never the person; the user ID is in the payload.
    await append(tx, tenant, {
      workspaceId: options.primaryWorkspaceId,
      type: 'member.invited',
      actor: tenant.actor,
      subject: { kind: 'member', id: memberId },
      summary: `Member added with the ${sample.role} role`,
      payload: { userId, role: sample.role, status: 'active', via: 'seed' },
    });
    return { key: sample.key, role: sample.role, status: 'active', id: userId, created: true };
  });
}

async function ensureInvitation(
  tenant: TenantCtx,
  orgId: OrgId,
  sample: SampleMember,
  options: SampleMemberOptions,
  now: Date,
): Promise<SeededMember> {
  if (!tenant.userId) throw new Error('The invitation needs the owner as inviter.');
  const inviterId = tenant.userId;
  return withTenant(tenant, async (tx) => {
    const [found] = await tx
      .select({ id: schema.invitations.id })
      .from(schema.invitations)
      .where(and(eq(schema.invitations.orgId, orgId), eq(schema.invitations.email, sample.email)))
      .limit(1);
    if (found) {
      return {
        key: sample.key,
        role: sample.role,
        status: 'invited',
        id: found.id,
        created: false,
      };
    }
    const id: InvitationId = newId('inv');
    const expiresAt = new Date(now.getTime() + INVITATION_DAYS * 86_400_000).toISOString();
    await tx.insert(schema.invitations).values({
      id,
      orgId,
      email: sample.email,
      role: sample.role,
      status: 'pending',
      inviterId,
      expiresAt,
    });
    await append(tx, tenant, {
      workspaceId: options.primaryWorkspaceId,
      type: 'member.invited',
      actor: tenant.actor,
      subject: { kind: 'invitation', id },
      summary: `Invitation sent for the ${sample.role} role`,
      payload: { invitationId: id, role: sample.role, status: 'invited', expiresAt, via: 'seed' },
    });
    return { key: sample.key, role: sample.role, status: 'invited', id, created: true };
  });
}
