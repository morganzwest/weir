// A key-encryption key ring (ADR 0002 §4 "Rotation", D-116): the current KEK wraps every new data
// key; previous KEKs only unwrap the data keys they wrapped, until `rewrapDataKeys` has moved each
// organisation to the current one. This is how a deployment changes KEK provider or key (for
// example local-file to aws-kms, or one KMS key to another) without downtime: configure the old
// one as previous, deploy, re-wrap, then remove it.

import { type KekContext, type KekProvider, VaultError, type WrappedDek } from './kek';

/** True when `provider` holds the key that produced `wrapped`. */
export function wrappedBy(provider: KekProvider, wrapped: WrappedDek): boolean {
  return wrapped.provider === provider.id && wrapped.keyRef === provider.keyRef;
}

/** A KekProvider that wraps with `current` and unwraps with whichever ring member wrapped. */
export function kekKeyring(
  current: KekProvider,
  previous: readonly KekProvider[] = [],
): KekProvider {
  const ring = [current, ...previous];
  return {
    id: current.id,
    keyRef: current.keyRef,
    wrap: (dek: Uint8Array, context: KekContext) => current.wrap(dek, context),
    async unwrap(wrapped: WrappedDek, context: KekContext): Promise<Uint8Array> {
      const holder = ring.find((provider) => wrappedBy(provider, wrapped));
      if (!holder) {
        throw new VaultError(
          'vault_decrypt_failed',
          'The secret was sealed with a key this server does not hold.',
        );
      }
      return holder.unwrap(wrapped, context);
    },
    async check(): Promise<void> {
      for (const provider of ring) await provider.check();
    },
  };
}
