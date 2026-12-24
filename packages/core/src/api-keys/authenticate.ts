// Authenticating a request by API key (SEC-04, D-86). The api calls authenticateApiKey() with the
// bearer secret, then runs the request in apiKeyRequestContext() and records the use.

import {
  type ApiKeyCredential,
  type ApiKeyId,
  apiKeys,
  findApiKeyByPrefix,
  type OAuthGrantId,
  type OrgId,
  type TenantCtx,
  type UserId,
  type WorkspaceId,
  withTenant,
} from '@weir/db';
import type { Principal } from '@weir/gateway';
import {
  API_KEY_PATTERN,
  API_KEY_SCOPES,
  type ApiKeyScope,
  apiKeyPrefix,
  type EventSource,
} from '@weir/schemas';
import { span } from '@weir/telemetry';
import { and, eq, isNull, lt, or } from 'drizzle-orm';
import { hashApiKeySecret, secretMatchesHash } from './secret';

/** A key that passed authentication. Carries no secret or hash. */
export interface AuthenticatedApiKey {
  /** Absent on keys (older fakes leave it out); `cli` marks a Weir CLI session. */
  kind?: 'api_key';
  id: ApiKeyId;
  orgId: OrgId;
  workspaceId: WorkspaceId;
  prefix: string;
  scopes: ApiKeyScope[];
  expiresAt: string | null;
}

/**
 * A Weir CLI session that passed authentication (D-345, D-346): a person's OAuth grant for one
 * workspace. `scopes` are the scopes they allowed that their current role can still use, so every
 * v1 route's scope check is also a role check; services then check the person's own role.
 */
export interface AuthenticatedCliSession {
  kind: 'cli';
  /** The grant. */
  id: OAuthGrantId;
  orgId: OrgId;
  workspaceId: WorkspaceId;
  /** The access token's 12-character prefix. */
  prefix: string;
  scopes: ApiKeyScope[];
  /** When the access token expires. */
  expiresAt: string;
  userId: UserId;
  userName: string;
  role: string;
  /** When the session ends, 90 days after sign-in. */
  sessionEndsAt: string;
}

/** Whoever called API v1: an API key, or a person through the Weir CLI. */
export type ApiCaller = AuthenticatedApiKey | AuthenticatedCliSession;

/** True for a Weir CLI session. */
export const isCliSession = (caller: ApiCaller): caller is AuthenticatedCliSession =>
  caller.kind === 'cli';

/**
 * `invalid`: malformed, unknown or wrong secret (never told apart). `revoked` and `expired` are
 * reported only when the secret matched (D-86).
 */
export type ApiKeyFailure = 'invalid' | 'revoked' | 'expired';

export type ApiKeyAuthResult =
  | { ok: true; key: AuthenticatedApiKey }
  | { ok: false; reason: ApiKeyFailure };

/** Compared against when no key has the presented prefix, so every failure costs the same. */
const DUMMY_HASH = hashApiKeySecret('weir:no-such-api-key');

/** Decides a presented secret against the stored credential for its prefix (or null). Pure. */
export function evaluateApiKey(
  secret: string,
  credential: ApiKeyCredential | null,
  now: Date,
): ApiKeyAuthResult {
  const matches = secretMatchesHash(secret, credential?.secretHash ?? DUMMY_HASH);
  if (!credential || !matches) return { ok: false, reason: 'invalid' };
  if (credential.status !== 'active') return { ok: false, reason: 'revoked' };
  if (credential.expiresAt !== null && Date.parse(credential.expiresAt) <= now.getTime()) {
    return { ok: false, reason: 'expired' };
  }
  return {
    ok: true,
    key: {
      id: credential.id,
      orgId: credential.orgId,
      workspaceId: credential.workspaceId,
      prefix: apiKeyPrefix(secret),
      scopes: API_KEY_SCOPES.filter((scope) => credential.scopes.includes(scope)),
      expiresAt: credential.expiresAt,
    },
  };
}

/** Looks up the key named by the secret's prefix and decides it (D-86). */
export async function authenticateApiKey(
  secret: string,
  deps: { now: () => Date },
): Promise<ApiKeyAuthResult> {
  return span('api_key.authenticate', {}, async (s) => {
    // The format is public, so refusing malformed secrets early reveals nothing.
    if (!API_KEY_PATTERN.test(secret)) return { ok: false, reason: 'invalid' };
    const credential = await findApiKeyByPrefix(apiKeyPrefix(secret));
    const result = evaluateApiKey(secret, credential, deps.now());
    s.setAttribute('weir.api_key.result', result.ok ? 'ok' : result.reason);
    if (result.ok) {
      s.setAttributes({
        'weir.org_id': result.key.orgId,
        'weir.workspace_id': result.key.workspaceId,
      });
    }
    return result;
  });
}

export interface ApiKeyRequestContext {
  /** The key's workspace only. */
  tenant: TenantCtx;
  /** What the gateway's Authentication check binds to the source (D-78, D-345). */
  principal: Extract<Principal, { kind: 'api_key' | 'oauth' }>;
  /** Event source for events this request publishes. */
  source: EventSource & { kind: 'api' | 'mcp'; id: ApiKeyId | OAuthGrantId };
}

/**
 * How a request authenticated by `key` acts: tenant, gateway principal and event source (D-86).
 * A Weir CLI session acts as its person in the grant's workspace; its events come from `api`
 * with the grant as the source, named "Weir CLI for {person}" (D-345).
 */
export function apiKeyRequestContext(
  key: ApiCaller,
  via: 'api' | 'mcp' = 'api',
): ApiKeyRequestContext {
  if (key.kind === 'cli') {
    return {
      tenant: {
        orgId: key.orgId,
        workspaceIds: [key.workspaceId],
        userId: key.userId,
        actor: { kind: 'user', id: key.userId, label: key.userName },
      },
      principal: {
        kind: 'oauth',
        grantId: key.id,
        userId: key.userId,
        workspaceId: key.workspaceId,
      },
      source: { kind: 'api', id: key.id, label: `Weir CLI for ${key.userName}`.slice(0, 200) },
    };
  }
  const label = `API key ${key.prefix}`;
  return {
    tenant: {
      orgId: key.orgId,
      workspaceIds: [key.workspaceId],
      actor: { kind: 'api_key', id: key.id, label },
    },
    principal: { kind: 'api_key', keyId: key.id, workspaceId: key.workspaceId, via },
    source: { kind: via, id: key.id, label },
  };
}

/** `last_used_at` is written at most this often per key (D-86). */
export const LAST_USED_RESOLUTION_MS = 60_000;

/**
 * Records that `key` was just used, unless that was already recorded in the last minute. Runs in
 * its own short transaction. Returns whether a row was updated.
 */
export async function recordApiKeyUse(key: AuthenticatedApiKey, now: Date): Promise<boolean> {
  const { tenant } = apiKeyRequestContext(key);
  const threshold = new Date(now.getTime() - LAST_USED_RESOLUTION_MS).toISOString();
  const updated = await withTenant(tenant, (tx) =>
    tx
      .update(apiKeys)
      .set({ lastUsedAt: now.toISOString() })
      .where(
        and(
          eq(apiKeys.id, key.id),
          or(isNull(apiKeys.lastUsedAt), lt(apiKeys.lastUsedAt, threshold)),
        ),
      )
      .returning({ id: apiKeys.id }),
  );
  return updated.length === 1;
}
