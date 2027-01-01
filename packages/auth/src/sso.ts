// Better Auth's part of SAML SSO (FR-12, D-37, D-158, ADR 0003). The protocol, configuration and
// JIT provisioning live in @weir/core; here are only the three things that need Better Auth:
//   1. a server-only endpoint that creates the session (and cookie) once core has accepted an
//      assertion; it is not routable over HTTP, and sessions it creates count as `sso` (D-37);
//   2. "Enforce SSO": people of an enforced domain get a session only through SSO, except the
//      break-glass Owner. Checked where every session is created, whatever the sign-in method, and
//      before the password is looked at on `/sign-in/email`;
//   3. the SAML request-ID store on Better Auth's verifications table, shared by every process.

import {
  discoverSsoDomain,
  emailDomain,
  schema,
  type UserId,
  withTenant,
  withUser,
} from '@weir/db';
import { SSO_COPY } from '@weir/schemas';
import type { BetterAuthPlugin } from 'better-auth';
import { APIError, createAuthEndpoint, createAuthMiddleware } from 'better-auth/api';
import { setSessionCookie } from 'better-auth/cookies';
import { and, eq } from 'drizzle-orm';
import { z } from 'zod';
import type { SignInMethod } from './two-factor-policy';

/** Path of the server-only session endpoint; `/sso/` makes the session's auth method `sso`. */
export const SSO_SESSION_PATH = '/sso/session';
/** How long a SAML request ID waits for its response. */
const REQUEST_TTL_MS = 10 * 60 * 1000;

const ENFORCE_ACTOR = { kind: 'system', id: 'sso', label: 'SSO' } as const;

const ssoRequiredError = () =>
  new APIError('FORBIDDEN', { message: SSO_COPY.required, code: 'SSO_REQUIRED' });

/**
 * True when this person may sign in only through SSO: their email domain is verified by an
 * organisation that enforces it, and they are not that organisation's break-glass Owner. The
 * exception lasts only while that person is an active Owner. Should the organisation have no such
 * Owner any more, each of its active Owners keeps it, so that a broken identity provider can never
 * lock the whole organisation out.
 */
export async function ssoRequired(
  email: string,
  findUserIdByEmail: (email: string) => Promise<string | null>,
): Promise<boolean> {
  const domain = emailDomain(email);
  if (!domain) return false;
  const found = await discoverSsoDomain(domain);
  if (!found?.enforced) return false;
  const userId = await findUserIdByEmail(email);
  if (!userId) return true;
  const owners = await withTenant(
    { orgId: found.orgId, workspaceIds: [], actor: ENFORCE_ACTOR },
    (tx) =>
      tx
        .select({ userId: schema.members.userId })
        .from(schema.members)
        .where(
          and(
            eq(schema.members.orgId, found.orgId),
            eq(schema.members.role, 'owner'),
            eq(schema.members.status, 'active'),
          ),
        ),
  );
  const { breakGlassUserId } = found;
  if (breakGlassUserId && owners.some((owner) => owner.userId === breakGlassUserId)) {
    return userId !== breakGlassUserId;
  }
  return !owners.some((owner) => owner.userId === userId);
}

/**
 * Refuses a new session that "Enforce SSO" does not allow. Called for every session before it is
 * stored, so it holds for each sign-in method, present or future. An account that cannot be read
 * is refused too.
 */
export async function assertSessionAllowed(userId: string, method: SignInMethod): Promise<void> {
  if (method === 'sso') return;
  const id = userId as UserId;
  const [user] = await withUser({ userId: id, actor: ENFORCE_ACTOR }, (tx) =>
    tx.select({ email: schema.users.email }).from(schema.users).where(eq(schema.users.id, id)),
  );
  if (!user || (await ssoRequired(user.email, async () => id))) throw ssoRequiredError();
}

export function ssoPlugin() {
  return {
    id: 'weir-sso',
    endpoints: {
      createSsoSession: createAuthEndpoint(
        SSO_SESSION_PATH,
        {
          method: 'POST',
          body: z.object({ userId: z.string().min(1).max(64) }),
          metadata: { SERVER_ONLY: true },
        },
        async (ctx) => {
          const user = await ctx.context.internalAdapter.findUserById(ctx.body.userId);
          if (!user) throw new APIError('NOT_FOUND', { message: 'User not found.' });
          const session = await ctx.context.internalAdapter.createSession(user.id);
          await setSessionCookie(ctx, { session, user });
          return ctx.json({ ok: true });
        },
      ),
    },
    hooks: {
      before: [
        {
          matcher: (ctx: { path?: string | undefined }) => ctx.path === '/sign-in/email',
          handler: createAuthMiddleware(async (ctx) => {
            const body = ctx.body as { email?: unknown } | undefined;
            const email = typeof body?.email === 'string' ? body.email.trim().toLowerCase() : '';
            if (!email) return;
            const blocked = await ssoRequired(email, async (address) => {
              const found = await ctx.context.internalAdapter.findUserByEmail(address);
              return found?.user.id ?? null;
            });
            if (blocked) throw ssoRequiredError();
          }),
        },
      ],
    },
  } satisfies BetterAuthPlugin;
}

/** The internal adapter calls the request-ID store needs. */
interface VerificationStore {
  createVerificationValue(data: {
    identifier: string;
    value: string;
    expiresAt: Date;
  }): Promise<unknown>;
  findVerificationValue(identifier: string): Promise<{ value: string; expiresAt: Date } | null>;
  deleteVerificationByIdentifier(identifier: string): Promise<void>;
  consumeVerificationValue(identifier: string): Promise<{ value: string; expiresAt: Date } | null>;
  reserveVerificationValue(data: {
    identifier: string;
    value: string;
    expiresAt: Date;
  }): Promise<boolean>;
}

/**
 * node-saml's CacheProvider (with the atomic `consumeAsync` and `saveIfAbsentAsync`) on Better
 * Auth's verifications table, keyed `saml:{id}`. Structural, so packages/auth needs no SAML import.
 */
export function samlRequestCache(store: VerificationStore, now: () => number = Date.now) {
  const id = (key: string) => `saml:${key}`;
  const live = (row: { value: string; expiresAt: Date } | null) =>
    row && row.expiresAt.getTime() > now() ? row.value : null;
  return {
    async saveAsync(key: string, value: string) {
      await store.createVerificationValue({
        identifier: id(key),
        value,
        expiresAt: new Date(now() + REQUEST_TTL_MS),
      });
      return { value, createdAt: now() };
    },
    async getAsync(key: string) {
      return live(await store.findVerificationValue(id(key)));
    },
    async removeAsync(key: string | null) {
      if (key === null) return null;
      await store.deleteVerificationByIdentifier(id(key));
      return key;
    },
    async consumeAsync(key: string) {
      return live(await store.consumeVerificationValue(id(key)));
    },
    async saveIfAbsentAsync(key: string, value: string, expiresAtMs: number) {
      return store.reserveVerificationValue({
        identifier: id(key),
        value,
        expiresAt: new Date(expiresAtMs),
      });
    },
  };
}
