// Per-organisation data keys (SEC-03, ADR 0002 §4, D-116). The vault keeps no state of its own:
// wrapped data keys live wherever a DataKeyStore puts them (the `org_data_keys` table in
// production, @weir/db `orgDataKeyStore()`; memory in unit tests). A store only ever sees
// wrapped keys, never a plaintext data key.

import { type KekProviderId, VaultError, type WrappedDek } from './kek';

/** One version of an organisation's data key, as stored. */
export interface StoredDataKey {
  /** 1, 2, 3, … per organisation; recorded in every value sealed with this key. */
  version: number;
  wrapped: WrappedDek;
  /** Exactly one version per organisation is active (used to seal); retired ones only open. */
  active: boolean;
}

/** Where wrapped data keys are kept. Every method is scoped to one organisation. */
export interface DataKeyStore {
  /** The organisation's active key, or null before its first secret. */
  active(orgId: string): Promise<StoredDataKey | null>;
  /** One version, active or retired, or null. */
  get(orgId: string, version: number): Promise<StoredDataKey | null>;
  /** Every version, oldest first. */
  list(orgId: string): Promise<StoredDataKey[]>;
  /**
   * Stores `wrapped` as version 1 unless the organisation already has an active key, and returns
   * the active key either way, so two processes sealing a first secret at once agree on one key.
   */
  createFirst(orgId: string, wrapped: WrappedDek): Promise<StoredDataKey>;
  /** Retires the active key and stores `wrapped` as the next, active version, atomically. */
  rotate(orgId: string, wrapped: WrappedDek): Promise<StoredDataKey>;
  /**
   * Replaces how `version` is wrapped (same data key, new key-encryption key), only if it is still
   * wrapped by `previous`. Returns false when another process changed it first.
   */
  rewrap(
    orgId: string,
    version: number,
    wrapped: WrappedDek,
    previous: { provider: KekProviderId; keyRef: string },
  ): Promise<boolean>;
}

const copy = (key: StoredDataKey): StoredDataKey => ({
  version: key.version,
  active: key.active,
  wrapped: { ...key.wrapped, ciphertext: Uint8Array.from(key.wrapped.ciphertext) },
});

/** A DataKeyStore in memory, for tests and tools. Keys are lost when the process ends. */
export function memoryDataKeyStore(): DataKeyStore {
  const byOrg = new Map<string, StoredDataKey[]>();
  const keysOf = (orgId: string) => {
    let keys = byOrg.get(orgId);
    if (!keys) {
      keys = [];
      byOrg.set(orgId, keys);
    }
    return keys;
  };
  return {
    async active(orgId) {
      const found = keysOf(orgId).find((key) => key.active);
      return found ? copy(found) : null;
    },
    async get(orgId, version) {
      const found = keysOf(orgId).find((key) => key.version === version);
      return found ? copy(found) : null;
    },
    async list(orgId) {
      return keysOf(orgId).map(copy);
    },
    async createFirst(orgId, wrapped) {
      const keys = keysOf(orgId);
      const existing = keys.find((key) => key.active);
      if (existing) return copy(existing);
      const created: StoredDataKey = { version: keys.length + 1, wrapped, active: true };
      keys.push(created);
      return copy(created);
    },
    async rotate(orgId, wrapped) {
      const keys = keysOf(orgId);
      for (const key of keys) key.active = false;
      const created: StoredDataKey = { version: keys.length + 1, wrapped, active: true };
      keys.push(created);
      return copy(created);
    },
    async rewrap(orgId, version, wrapped, previous) {
      const key = keysOf(orgId).find((k) => k.version === version);
      if (!key) throw new VaultError('vault_decrypt_failed', 'No such data key version.');
      if (key.wrapped.provider !== previous.provider || key.wrapped.keyRef !== previous.keyRef) {
        return false;
      }
      key.wrapped = wrapped;
      return true;
    },
  };
}
