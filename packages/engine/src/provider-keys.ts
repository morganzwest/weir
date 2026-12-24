// Provider keys for model calls (FR-121, SEC-03, D-116, D-117): the one place a stored provider key
// is opened, for the adapter that calls the provider (agent turns and agent steps, T3.8 and T3.9).
// Read-only. The key is handed to the adapter and must never be logged, stored, returned in a step
// output or put in a span attribute.

import { isId, type OrgId, providerCredentials, withTenant } from '@weir/db';
import {
  PROVIDER_LABELS,
  type ProviderId,
  type ProviderRouting,
  providerSecretPurpose,
} from '@weir/schemas';
import { type Vault, VaultError } from '@weir/vault';
import { and, eq } from 'drizzle-orm';

/** A provider key ready to use. `apiKey` is a secret. */
export interface ResolvedProviderKey {
  provider: ProviderId;
  apiKey: string;
  routing: ProviderRouting;
  /** Azure OpenAI resource endpoint, else null. */
  endpoint: string | null;
}

/** The key exists but cannot be used; retryable when the KEK is not reachable now. */
export class ProviderKeyError extends Error {
  override readonly name = 'ProviderKeyError';
  readonly retryable: boolean;

  constructor(message: string, options: { retryable: boolean; cause?: unknown }) {
    super(message, { cause: options.cause });
    this.retryable = options.retryable;
  }
}

export const PROVIDER_KEY_COPY = {
  unavailable: "Provider keys can't be read right now.",
  unreadable: (provider: ProviderId) =>
    `The ${PROVIDER_LABELS[provider]} key can't be opened. Ask an admin to enter it again in Settings, Providers.`,
} as const;

export interface ProviderKeyResolver {
  /** The organisation's key for `provider`, or null when the provider is not connected. */
  resolve(orgId: OrgId, provider: ProviderId): Promise<ResolvedProviderKey | null>;
}

const ACTOR = { kind: 'system', id: 'engine', label: 'Engine' } as const;

/** Provider keys from `provider_credentials`, opened with `vault`. */
export function storedProviderKeys(vault: Vault): ProviderKeyResolver {
  return {
    async resolve(orgId, provider) {
      if (!isId('org', orgId)) return null;
      const [row] = await withTenant({ orgId, workspaceIds: [], actor: ACTOR }, (tx) =>
        tx
          .select({
            status: providerCredentials.status,
            encryptedKey: providerCredentials.encryptedKey,
            routing: providerCredentials.routing,
            endpoint: providerCredentials.endpoint,
          })
          .from(providerCredentials)
          .where(
            and(eq(providerCredentials.orgId, orgId), eq(providerCredentials.provider, provider)),
          ),
      );
      if (row?.status !== 'connected' || !row.encryptedKey) return null;
      let apiKey: string;
      try {
        apiKey = await vault.decrypt(
          { orgId, purpose: providerSecretPurpose(provider) },
          row.encryptedKey,
        );
      } catch (error) {
        const unavailable = error instanceof VaultError && error.code === 'vault_unavailable';
        throw new ProviderKeyError(
          unavailable ? PROVIDER_KEY_COPY.unavailable : PROVIDER_KEY_COPY.unreadable(provider),
          { retryable: unavailable, cause: error instanceof VaultError ? error : undefined },
        );
      }
      return {
        provider,
        apiKey,
        routing: (row.routing ?? 'default') as ProviderRouting,
        endpoint: row.endpoint,
      };
    },
  };
}
