// SCIM bearer tokens (T7.4, FR-13, ADR 0003, D-86 pattern): one per organisation plus one more
// while rotating, shown once, stored as SHA-256 with a 12-character lookup prefix, revoked never
// deleted. Generating, rotating and revoking need `scim:manage` and write `sso.updated`.

import { randomBytes } from 'node:crypto';
import { authorize } from '@weir/auth/authz';
import {
  findScimTokenByPrefix,
  newId,
  type OrgId,
  type ScimTokenCredential,
  type ScimTokenId,
  scimTokens,
  type TenantCtx,
  withTenant,
} from '@weir/db';
import { append } from '@weir/ledger';
import {
  Conflict,
  createScimTokenSchema,
  NotFound,
  SCIM_COPY,
  SCIM_MAX_ACTIVE_TOKENS,
  scimTokenRefSchema,
} from '@weir/schemas';
import { span } from '@weir/telemetry';
import { and, asc, eq, isNull, lt, or } from 'drizzle-orm';
import { hashApiKeySecret, secretMatchesHash } from '../api-keys/secret';
import { parseInput } from '../flows/access';
import { organisationScope } from '../members/members';

/** Who manages tokens in Settings > Members. */
export interface ScimActor {
  tenant: TenantCtx;
  role: string;
}

/** A token that passed authentication. Carries no secret or hash. */
export interface ScimPrincipal {
  tokenId: ScimTokenId;
  orgId: OrgId;
}

export interface ScimTokenView {
  id: ScimTokenId;
  /** `scim_` and 7 characters, shown as "{prefix}…". */
  prefix: string;
  status: 'active' | 'revoked';
  createdAt: string;
  expiresAt: string | null;
  lastUsedAt: string | null;
  revokedAt: string | null;
}

const TOKEN_PATTERN = /^scim_[A-Za-z0-9_-]{43}$/;
const PREFIX_LENGTH = 12;
const DAY_MS = 86_400_000;
const LAST_USED_RESOLUTION_MS = 60_000;
const DUMMY_HASH = hashApiKeySecret('weir:no-such-scim-token');

/** `scim_` + 32 random bytes, base64url (ADR 0003). */
function generateScimToken(): string {
  return `scim_${randomBytes(32).toString('base64url')}`;
}

const scimTokenPrefix = (secret: string) => secret.slice(0, PREFIX_LENGTH);

/** Decides a presented secret against the stored credential for its prefix (or null). Pure. */
function evaluateScimToken(
  secret: string,
  credential: ScimTokenCredential | null,
  now: Date,
): ScimPrincipal | null {
  const matches = secretMatchesHash(secret, credential?.secretHash ?? DUMMY_HASH);
  if (!credential || !matches || credential.status !== 'active') return null;
  if (credential.expiresAt !== null && Date.parse(credential.expiresAt) <= now.getTime()) {
    return null;
  }
  return { tokenId: credential.id, orgId: credential.orgId };
}

/** Looks up the token named by the secret's prefix and decides it. */
export async function authenticateScimToken(
  secret: string,
  now: Date,
): Promise<ScimPrincipal | null> {
  return span('scim.authenticate', {}, async () => {
    if (!TOKEN_PATTERN.test(secret)) {
      evaluateScimToken(secret, null, now);
      return null;
    }
    const credential = await findScimTokenByPrefix(scimTokenPrefix(secret));
    return evaluateScimToken(secret, credential, now);
  });
}

/** The tenant a SCIM request runs as: the system actor `SCIM` named by the token (ADR 0003). */
export const scimTenant = (principal: ScimPrincipal): TenantCtx => ({
  orgId: principal.orgId,
  workspaceIds: [],
  actor: { kind: 'system', id: principal.tokenId, label: 'SCIM' },
});

/** Records the use at most once a minute. */
export async function recordScimTokenUse(principal: ScimPrincipal, now: Date): Promise<void> {
  const threshold = new Date(now.getTime() - LAST_USED_RESOLUTION_MS).toISOString();
  await withTenant(scimTenant(principal), (tx) =>
    tx
      .update(scimTokens)
      .set({ lastUsedAt: now.toISOString() })
      .where(
        and(
          eq(scimTokens.id, principal.tokenId),
          or(isNull(scimTokens.lastUsedAt), lt(scimTokens.lastUsedAt, threshold)),
        ),
      ),
  );
}

const VIEW_COLUMNS = {
  id: scimTokens.id,
  prefix: scimTokens.prefix,
  status: scimTokens.status,
  createdAt: scimTokens.createdAt,
  expiresAt: scimTokens.expiresAt,
  lastUsedAt: scimTokens.lastUsedAt,
  revokedAt: scimTokens.revokedAt,
};

/** Active tokens, then the five most recently revoked. */
export async function listScimTokens(tenant: TenantCtx): Promise<ScimTokenView[]> {
  const rows = await withTenant(tenant, (tx) =>
    tx
      .select(VIEW_COLUMNS)
      .from(scimTokens)
      .where(eq(scimTokens.orgId, tenant.orgId))
      .orderBy(asc(scimTokens.createdAt)),
  );
  const active = rows.filter((row) => row.status === 'active');
  const revoked = rows
    .filter((row) => row.status === 'revoked')
    .reverse()
    .slice(0, 5);
  return [...active, ...revoked];
}

interface IssueOptions {
  now?: Date;
  /** Rotation: the token this one replaces (it keeps working until revoked). */
  replaces?: ScimTokenId;
}

async function issue(
  actor: ScimActor,
  expiresInDays: number | null,
  options: IssueOptions,
): Promise<{ token: string; view: ScimTokenView }> {
  authorize(actor, 'scim:manage');
  const now = options.now ?? new Date();
  const scope = await organisationScope(actor.tenant);
  return span('scim.token.create', { orgId: actor.tenant.orgId }, () =>
    withTenant(scope.ctx, async (tx) => {
      const active = await tx
        .select({ id: scimTokens.id })
        .from(scimTokens)
        .where(and(eq(scimTokens.orgId, actor.tenant.orgId), eq(scimTokens.status, 'active')))
        .for('update');
      if (options.replaces && !active.some((row) => row.id === options.replaces)) {
        throw new NotFound(SCIM_COPY.tokenNotFound);
      }
      if (active.length >= SCIM_MAX_ACTIVE_TOKENS) throw new Conflict(SCIM_COPY.tooManyTokens);
      const token = generateScimToken();
      const id = newId('sct');
      const expiresAt =
        expiresInDays === null
          ? null
          : new Date(now.getTime() + expiresInDays * DAY_MS).toISOString();
      const createdBy = actor.tenant.actor.kind === 'user' ? actor.tenant.userId : undefined;
      await tx.insert(scimTokens).values({
        id,
        orgId: actor.tenant.orgId,
        prefix: scimTokenPrefix(token),
        secretHash: hashApiKeySecret(token),
        expiresAt,
        createdBy: createdBy ?? null,
      });
      await append(tx, scope.ctx, {
        workspaceId: scope.primaryWorkspaceId,
        type: 'sso.updated',
        actor: actor.tenant.actor,
        subject: { kind: 'scim_token', id },
        summary: options.replaces ? 'SCIM token rotated' : 'SCIM token created',
        payload: {
          tokenId: id,
          expiresAt,
          ...(options.replaces ? { replaces: options.replaces } : {}),
        },
      });
      const [view] = await tx.select(VIEW_COLUMNS).from(scimTokens).where(eq(scimTokens.id, id));
      if (!view) throw new Error('The new SCIM token was not found.');
      return { token, view };
    }),
  );
}

/** "Generate token": shown once. Refused when two tokens are already active. */
export async function createScimToken(
  actor: ScimActor,
  input: unknown,
  options: { now?: Date } = {},
): Promise<{ token: string; view: ScimTokenView }> {
  const { expiresInDays } = parseInput(
    createScimTokenSchema,
    input,
    'Choose when the token expires.',
  );
  return issue(actor, expiresInDays, options);
}

/**
 * "Rotate": a second token with the same lifetime choice. The old one keeps working until it is
 * revoked, so the identity provider can be updated without a gap (ADR 0003, D-166).
 */
export async function rotateScimToken(
  actor: ScimActor,
  input: unknown,
  options: { now?: Date } = {},
): Promise<{ token: string; view: ScimTokenView }> {
  const raw = (typeof input === 'object' && input !== null ? input : {}) as Record<string, unknown>;
  const { tokenId } = parseInput(
    scimTokenRefSchema,
    { tokenId: raw.tokenId },
    SCIM_COPY.tokenNotFound,
  );
  const { expiresInDays } = parseInput(
    createScimTokenSchema,
    raw.expiresInDays === undefined ? {} : { expiresInDays: raw.expiresInDays },
    'Choose when the token expires.',
  );
  return issue(actor, expiresInDays, { ...options, replaces: tokenId as ScimTokenId });
}

/** "Revoke": the identity provider gets 401 from then on. */
export async function revokeScimToken(
  actor: ScimActor,
  input: unknown,
  options: { now?: Date } = {},
): Promise<void> {
  authorize(actor, 'scim:manage');
  const { tokenId } = parseInput(scimTokenRefSchema, input, SCIM_COPY.tokenNotFound);
  const now = options.now ?? new Date();
  const scope = await organisationScope(actor.tenant);
  await span('scim.token.revoke', { orgId: actor.tenant.orgId }, () =>
    withTenant(scope.ctx, async (tx) => {
      const updated = await tx
        .update(scimTokens)
        .set({ status: 'revoked', revokedAt: now.toISOString() })
        .where(
          and(
            eq(scimTokens.id, tokenId as ScimTokenId),
            eq(scimTokens.orgId, actor.tenant.orgId),
            eq(scimTokens.status, 'active'),
          ),
        )
        .returning({ id: scimTokens.id });
      if (updated.length === 0) throw new NotFound(SCIM_COPY.tokenNotFound);
      await append(tx, scope.ctx, {
        workspaceId: scope.primaryWorkspaceId,
        type: 'sso.updated',
        actor: actor.tenant.actor,
        subject: { kind: 'scim_token', id: tokenId },
        summary: 'SCIM token revoked',
        payload: { tokenId },
      });
    }),
  );
}
