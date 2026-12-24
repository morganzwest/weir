// Jev for the engine (D-309): the organisation's Jev API key and model, opened the way provider
// keys are (provider-keys.ts), and the client that asks Jev. Used by decision agent turns, the
// Ask Jev contract in LLM agent turns and the Jev decision flow step. Read-only: the key is handed
// to the client and must never be logged, stored, returned in an output or put in a span.

import { decisionEngines, isId, type OrgId, withTenant } from '@weir/db';
import { type JevClient, jevClientFromEnv } from '@weir/providers';
import { DECISION_ENGINE_COPY, decisionEngineSecretPurpose } from '@weir/schemas';
import { type Vault, VaultError } from '@weir/vault';
import { and, eq } from 'drizzle-orm';
import { engineVaultFromEnv } from './connection-store';
import { PROVIDER_KEY_COPY, ProviderKeyError } from './provider-keys';

/** Jev's key and model for an organisation. `apiKey` is a secret. */
export interface ResolvedJevKey {
  apiKey: string;
  model: string;
}

export interface JevKeyResolver {
  /** The organisation's Jev key and model, or null when Jev is not set up with a key. */
  resolve(orgId: OrgId): Promise<ResolvedJevKey | null>;
}

/** What asks Jev: the client and where its key comes from. */
export interface JevDeps {
  client: JevClient;
  keys: JevKeyResolver;
}

export const JEV_ENGINE_COPY = {
  notSetUp: DECISION_ENGINE_COPY.needsKey('Jev'),
  unreadable:
    "The Jev key can't be opened. Ask an admin to enter it again in Settings > Model providers.",
} as const;

const ACTOR = { kind: 'system', id: 'engine', label: 'Engine' } as const;

/** Jev keys from `decision_engines`, opened with `vault`. */
export function storedJevKeys(vault: Vault): JevKeyResolver {
  return {
    async resolve(orgId) {
      if (!isId('org', orgId)) return null;
      const [row] = await withTenant({ orgId, workspaceIds: [], actor: ACTOR }, (tx) =>
        tx
          .select({ encryptedKey: decisionEngines.encryptedKey, model: decisionEngines.model })
          .from(decisionEngines)
          .where(and(eq(decisionEngines.orgId, orgId), eq(decisionEngines.engine, 'jev'))),
      );
      if (!row?.encryptedKey) return null;
      try {
        const apiKey = await vault.decrypt(
          { orgId, purpose: decisionEngineSecretPurpose('jev') },
          row.encryptedKey,
        );
        return { apiKey, model: row.model };
      } catch (error) {
        const unavailable = error instanceof VaultError && error.code === 'vault_unavailable';
        throw new ProviderKeyError(
          unavailable ? PROVIDER_KEY_COPY.unavailable : JEV_ENGINE_COPY.unreadable,
          { retryable: unavailable, cause: error instanceof VaultError ? error : undefined },
        );
      }
    },
  };
}

type Env = Readonly<Record<string, string | undefined>>;

/** Stored keys opened with the engine's vault, and the real client (or the fake, D-309). */
export function jevDepsFromEnv(env: Env = process.env): JevDeps {
  return { client: jevClientFromEnv(env), keys: storedJevKeys(engineVaultFromEnv(env)) };
}
