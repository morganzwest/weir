// The KEK re-wrap sweep (ADR 0002 §4 "Rotation", D-116): after the KEK changes (new key or new
// provider, the old one configured as WEIR_KEK_PREVIOUS_*), re-wrap every organisation's data
// keys with the current KEK, one organisation at a time, so the previous KEK can be removed.
// Optionally also starts a new data key version per organisation (data key rotation).

import { orgsWithDataKeysNotWrappedBy } from '@weir/db';
import type { KekProvider, ManagedVault } from '@weir/vault';

export interface RewrapResult {
  organisations: number;
  rewrapped: number;
  rotated: number;
}

/** Organisation IDs with any data key (the sweep lists those not wrapped by an impossible KEK). */
const everyOrganisation = () => orgsWithDataKeysNotWrappedBy({ provider: '', keyRef: '' });

export async function rewrapDataKeys(options: {
  vault: ManagedVault;
  kek: Pick<KekProvider, 'id' | 'keyRef'>;
  rotateDataKeys?: boolean;
  onOrganisation?: (orgId: string, rewrapped: number) => void;
}): Promise<RewrapResult> {
  const result: RewrapResult = { organisations: 0, rewrapped: 0, rotated: 0 };
  const stale = await orgsWithDataKeysNotWrappedBy({
    provider: options.kek.id,
    keyRef: options.kek.keyRef,
  });
  for (const orgId of stale) {
    const count = await options.vault.rewrapDataKeys(orgId);
    result.organisations += 1;
    result.rewrapped += count;
    options.onOrganisation?.(orgId, count);
  }
  if (options.rotateDataKeys) {
    for (const orgId of await everyOrganisation()) {
      await options.vault.rotateDataKey(orgId);
      result.rotated += 1;
    }
  }
  return result;
}
