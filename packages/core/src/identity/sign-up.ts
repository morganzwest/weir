// Sign-up of the install's Owner (FR-01, ADR 0004, D-02, D-03, D-09): one transaction creates the
// user, their password credential, the organisation, its "Production" workspace with the default
// policy and the Owner membership, and writes the workspace's first ledger entry. Nothing is
// committed unless all of it is. It works once: an install holds one organisation, and everyone
// else joins it by invitation, SSO or SCIM.
//
// Better Auth's own sign-up route is closed (D-81): it cannot create tenant rows inside withTenant()
// or in the same transaction, so the console's set-up page calls this service. The caller has checked
// the installer's set-up token, which stands in for proving the email address (D-03): the install may
// not be able to send email yet.

import { randomBytes } from 'node:crypto';
import {
  claimInstall,
  type MemberId,
  newId,
  type OrgId,
  schema,
  type TenantCtx,
  type Tx,
  type UserId,
  type WorkspaceId,
  withTenant,
} from '@weir/db';
import { append } from '@weir/ledger';
import { orgSlugCandidates, type SignUp } from '@weir/schemas';
import { span } from '@weir/telemetry';
import { eq } from 'drizzle-orm';
import { allowsManyOrganisations } from './install';

/** D-02: the first workspace of every organisation. */
export const FIRST_WORKSPACE = { name: 'Production', description: 'Your first workspace' } as const;

/** How many slug candidates to try before giving up (D-02 appends -2, -3, …). */
const SLUG_ATTEMPTS = 50;

export interface SignUpDeps {
  /** Better Auth's password hasher (scrypt), so sign-in can verify what sign-up stored. */
  hashPassword: (password: string) => Promise<string>;
  /**
   * Runs inside the transaction after every row is written; a throw rolls all of it back. For
   * provisioning that later tasks add, and for tests.
   */
  afterProvision?: (tx: Tx, created: SignUpCreated) => Promise<void>;
  /**
   * The new organisation's "Require two-factor" setting (FR-10: default on). The console passes
   * false only when the install sets `WEIR_NEW_ORG_REQUIRE_MFA=false`, as the E2E suite does
   * (D-160).
   */
  requireMfa?: boolean;
}

export interface SignUpCreated {
  userId: UserId;
  orgId: OrgId;
  workspaceId: WorkspaceId;
  memberId: MemberId;
  slug: string;
}

export type SignUpResult =
  | ({ kind: 'created' } & SignUpCreated)
  /** The email already has an account. Nothing was written. */
  | { kind: 'existing'; userId: UserId | null }
  /** The install already has its organisation (ADR 0004). Nothing was written or looked up. */
  | { kind: 'closed' };

export class SlugExhausted extends Error {
  constructor() {
    super('No free organisation slug was found.');
    this.name = 'SlugExhausted';
  }
}

/** Opaque ID for the credential row (never shown in URLs). */
const accountId = () => randomBytes(24).toString('base64url');

const UNIQUE_VIOLATION = '23505';

/** The Postgres SQLSTATE and constraint behind a (possibly wrapped) driver error. */
function pgError(error: unknown): { code?: string; constraint?: string } {
  let current: unknown = error;
  while (current instanceof Error) {
    const { code, constraint } = current as { code?: unknown; constraint?: unknown };
    if (typeof code === 'string' && /^[0-9A-Z]{5}$/.test(code)) {
      return { code, ...(typeof constraint === 'string' ? { constraint } : {}) };
    }
    current = current.cause;
  }
  return {};
}

async function existingUserId(tx: Tx, email: string): Promise<UserId | null> {
  const [row] = await tx
    .select({ id: schema.users.id })
    .from(schema.users)
    .where(eq(schema.users.email, email))
    .limit(1);
  return row?.id ?? null;
}

/** Inserts the organisation under the first free D-02 slug. Unique-index checks ignore RLS. */
async function insertOrganisation(
  tx: Tx,
  orgId: OrgId,
  name: string,
  requireMfa: boolean,
): Promise<string> {
  for (const slug of orgSlugCandidates(name, SLUG_ATTEMPTS)) {
    const inserted = await tx
      .insert(schema.organisations)
      .values({ id: orgId, name, slug, requireMfa })
      .onConflictDoNothing({ target: schema.organisations.slug })
      .returning({ id: schema.organisations.id });
    if (inserted.length === 1) return slug;
  }
  throw new SlugExhausted();
}

/**
 * Creates a new owner, organisation and "Production" workspace (FR-01). `input` must already have
 * passed `signUpSchema`. Returns `closed` without writing anything when the install already has an
 * organisation, including when a concurrent sign-up creates it first; and `existing` when the
 * email is taken, including when a concurrent sign-up for the same email wins the race.
 */
export async function signUpOwner(input: SignUp, deps: SignUpDeps): Promise<SignUpResult> {
  const manyOrganisations = allowsManyOrganisations();
  // Hash before the transaction: scrypt is deliberately slow and must not hold row locks.
  const passwordHash = await deps.hashPassword(input.password);
  const created: SignUpCreated = {
    userId: newId('usr'),
    orgId: newId('org'),
    workspaceId: newId('ws'),
    memberId: newId('mem'),
    slug: '',
  };
  const actor = { kind: 'user', id: created.userId, label: input.name };
  const ctx: TenantCtx = {
    orgId: created.orgId,
    workspaceIds: [created.workspaceId],
    userId: created.userId,
    actor,
  };

  return span('identity.sign_up', { orgId: created.orgId }, async () => {
    try {
      return await withTenant(ctx, async (tx): Promise<SignUpResult> => {
        // First, so that a refusal says nothing about the email.
        if (!manyOrganisations && !(await claimInstall(tx))) return { kind: 'closed' };
        const existing = await existingUserId(tx, input.email);
        if (existing) return { kind: 'existing', userId: existing };

        await tx.insert(schema.users).values({
          id: created.userId,
          name: input.name,
          email: input.email,
          emailVerified: true,
        });
        await tx.insert(schema.accounts).values({
          id: accountId(),
          userId: created.userId,
          accountId: created.userId,
          providerId: 'credential',
          password: passwordHash,
        });

        created.slug = await insertOrganisation(
          tx,
          created.orgId,
          input.organisationName,
          deps.requireMfa ?? true,
        );
        await tx.insert(schema.workspaces).values({
          id: created.workspaceId,
          orgId: created.orgId,
          name: FIRST_WORKSPACE.name,
          description: FIRST_WORKSPACE.description,
        });
        // D-09: organisation-level ledger entries live in this workspace's chain.
        await tx
          .update(schema.organisations)
          .set({ primaryWorkspaceId: created.workspaceId })
          .where(eq(schema.organisations.id, created.orgId));
        await tx.insert(schema.members).values({
          id: created.memberId,
          orgId: created.orgId,
          userId: created.userId,
          role: 'owner',
          status: 'active',
        });

        // D-05 default guardrails: the column defaults equal DEFAULT_POLICY.
        await tx.insert(schema.policies).values({
          id: newId('pol'),
          orgId: created.orgId,
          workspaceId: created.workspaceId,
        });
        // No org_settings row here: it is created on the first settings write, and its currency
        // column defaults to 'GBP' (D-02), so reads before then fall back to the same default.

        // Genesis entry of the workspace chain (SEC-10, D-09).
        await append(tx, ctx, {
          workspaceId: created.workspaceId,
          type: 'workspace.created',
          actor,
          subject: { kind: 'workspace', id: created.workspaceId },
          summary: `Workspace ${FIRST_WORKSPACE.name} created with the organisation`,
          payload: {
            name: FIRST_WORKSPACE.name,
            orgId: created.orgId,
            primary: true,
            via: 'sign_up',
          },
        });

        await deps.afterProvision?.(tx, created);
        return { kind: 'created', ...created };
      });
    } catch (error) {
      // A concurrent sign-up for the same email committed first.
      const { code, constraint } = pgError(error);
      if (code === UNIQUE_VIOLATION && constraint === 'users_email_unique') {
        return { kind: 'existing', userId: null };
      }
      throw error;
    }
  });
}
