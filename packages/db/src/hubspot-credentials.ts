// A HubSpot connection's credentials (D-218, D-242), for the token broker in @weir/integrations
// that core (the poller, the webhook sync, Settings > Integrations) and the engine (channel
// adapters, CRM actions) share. A private app token is just opened; an OAuth connection's access
// token is opened with its expiry, and renewing it runs under a transaction-scoped advisory lock
// on the connection, so two processes never spend the same refresh token at once: the second one
// waits, sees the renewed token and keeps it.
//
// Sealing and opening go through the vault passed in (the same `hubspot-connection:<id>` and
// `hubspot-refresh:<id>` purposes everywhere). Nothing here logs or returns a sealed value; the
// plain tokens go only to the caller that asked for them.

import { hubspotRefreshTokenPurpose, hubspotTokenPurpose } from '@weir/schemas';
import { eq, sql } from 'drizzle-orm';
import { type HubspotConnectionId, isId, type OrgId, type WorkspaceId } from './ids';
import { hubspotConnections } from './schema';
import { type TenantCtx, withTenant } from './tenant';

/** The vault's sealing interface (@weir/vault's Vault satisfies it). */
export interface SealingVault {
  encrypt(context: { orgId: string; purpose: string }, plaintext: string): Promise<string>;
  decrypt(context: { orgId: string; purpose: string }, sealed: string): Promise<string>;
}

/** Which connection: its tenant and ID. */
export interface HubspotConnectionRef {
  orgId: string;
  workspaceId: string;
  connectionId: string;
}

/** The opened credentials. Plain tokens: never log, store or return them. */
export type HubspotStoredAuth =
  | { kind: 'private_app'; token: string }
  | {
      kind: 'oauth';
      accessToken: string;
      refreshToken: string;
      /** Epoch milliseconds. */
      expiresAt: number;
    };

/** What a renewal stores: the new access token, its expiry, and the (possibly new) refresh token. */
export interface HubspotRenewal {
  accessToken: string;
  refreshToken: string;
  expiresAt: number;
}

export interface HubspotCredentialStore {
  /** The connection's credentials, or null when it is gone. */
  load(ref: HubspotConnectionRef): Promise<HubspotStoredAuth | null>;
  /**
   * Holds the connection's renewal lock, reads its OAuth credentials as stored now and passes
   * them to `renew`; saves what `renew` returns (null keeps them). Returns the credentials in
   * force afterwards, or null when the connection is gone or no longer uses OAuth.
   */
  renew(
    ref: HubspotConnectionRef,
    renew: (
      current: Extract<HubspotStoredAuth, { kind: 'oauth' }>,
    ) => Promise<HubspotRenewal | null>,
  ): Promise<HubspotStoredAuth | null>;
}

const ACTOR = { kind: 'system', id: 'hubspot.tokens', label: 'HubSpot' } as const;

function tenantOf(ref: HubspotConnectionRef): TenantCtx | null {
  if (!isId('org', ref.orgId) || !isId('ws', ref.workspaceId) || !isId('hsc', ref.connectionId)) {
    return null;
  }
  return {
    orgId: ref.orgId as OrgId,
    workspaceIds: [ref.workspaceId as WorkspaceId],
    actor: ACTOR,
  };
}

const columns = {
  authKind: hubspotConnections.authKind,
  tokenEnc: hubspotConnections.tokenEnc,
  refreshTokenEnc: hubspotConnections.refreshTokenEnc,
  tokenExpiresAt: hubspotConnections.tokenExpiresAt,
};

type Sealed = {
  authKind: 'private_app' | 'oauth';
  tokenEnc: string;
  refreshTokenEnc: string | null;
  tokenExpiresAt: string | null;
};

async function open(
  vault: SealingVault,
  ref: HubspotConnectionRef,
  row: Sealed,
): Promise<HubspotStoredAuth> {
  const access = await vault.decrypt(
    { orgId: ref.orgId, purpose: hubspotTokenPurpose(ref.connectionId) },
    row.tokenEnc,
  );
  if (row.authKind !== 'oauth' || !row.refreshTokenEnc || !row.tokenExpiresAt) {
    return { kind: 'private_app', token: access };
  }
  const refreshToken = await vault.decrypt(
    { orgId: ref.orgId, purpose: hubspotRefreshTokenPurpose(ref.connectionId) },
    row.refreshTokenEnc,
  );
  return {
    kind: 'oauth',
    accessToken: access,
    refreshToken,
    expiresAt: Date.parse(row.tokenExpiresAt),
  };
}

/** Credentials of HubSpot connections, read and renewed in withTenant() (golden rule 1). */
export function hubspotCredentialStore(vault: SealingVault): HubspotCredentialStore {
  return {
    async load(ref) {
      const tenant = tenantOf(ref);
      if (!tenant) return null;
      const [row] = await withTenant(tenant, (tx) =>
        tx
          .select(columns)
          .from(hubspotConnections)
          .where(eq(hubspotConnections.id, ref.connectionId as HubspotConnectionId)),
      );
      return row ? open(vault, ref, row) : null;
    },

    async renew(ref, renew) {
      const tenant = tenantOf(ref);
      if (!tenant) return null;
      return withTenant(tenant, async (tx) => {
        // One renewal per connection at a time, across every process (released at commit).
        await tx.execute(
          sql`select pg_advisory_xact_lock(hashtextextended(${`hubspot-token:${ref.connectionId}`}, 0))`,
        );
        const [row] = await tx
          .select(columns)
          .from(hubspotConnections)
          .where(eq(hubspotConnections.id, ref.connectionId as HubspotConnectionId));
        if (!row) return null;
        const current = await open(vault, ref, row);
        if (current.kind !== 'oauth') return current;
        const next = await renew(current);
        if (!next) return current;
        const tokenEnc = await vault.encrypt(
          { orgId: ref.orgId, purpose: hubspotTokenPurpose(ref.connectionId) },
          next.accessToken,
        );
        const refreshTokenEnc =
          next.refreshToken !== current.refreshToken
            ? await vault.encrypt(
                { orgId: ref.orgId, purpose: hubspotRefreshTokenPurpose(ref.connectionId) },
                next.refreshToken,
              )
            : undefined;
        await tx
          .update(hubspotConnections)
          .set({
            tokenEnc,
            tokenExpiresAt: new Date(next.expiresAt).toISOString(),
            ...(refreshTokenEnc ? { refreshTokenEnc } : {}),
          })
          .where(eq(hubspotConnections.id, ref.connectionId as HubspotConnectionId));
        return { kind: 'oauth', ...next };
      });
    },
  };
}
