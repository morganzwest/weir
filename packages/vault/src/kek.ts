// Key-encryption key (KEK) providers (SEC-03, ADR 0002 §4). The contract below is the one ADR 0002
// fixes; T3.3 adds the remote adapters (aws-kms first) behind it. A provider only ever wraps and
// unwraps data keys: it never sees tenant data.

/** Stable adapter IDs, stored with every wrapped key (ADR 0002 §4). */
export const KEK_PROVIDER_IDS = [
  'local-file',
  'aws-kms',
  'gcp-kms',
  'azure-keyvault',
  'vault-transit',
] as const;
export type KekProviderId = (typeof KEK_PROVIDER_IDS)[number];

/** Binds a wrapped data key to its organisation, so copying it to another organisation fails. */
export interface KekContext {
  orgId: string;
  /** Room for future key types (ADR 0002). */
  purpose: 'org-dek';
}

export interface WrappedDek {
  provider: KekProviderId;
  keyRef: string;
  /** When the provider exposes key versions (GCP, Azure, Vault). */
  keyVersion?: string;
  ciphertext: Uint8Array;
}

/** Wraps and unwraps data keys. Never sees or returns tenant data. */
export interface KekProvider {
  readonly id: KekProviderId;
  /** Provider-specific reference of the current KEK (key ARN, resource name, file fingerprint). */
  readonly keyRef: string;
  /** Wraps a 32-byte DEK. `context` is bound as additional authenticated data. */
  wrap(dek: Uint8Array, context: KekContext): Promise<WrappedDek>;
  /** Unwraps with the key and version recorded in `wrapped`, not necessarily the current one. */
  unwrap(wrapped: WrappedDek, context: KekContext): Promise<Uint8Array>;
  /** Cheap round trip for readiness checks; must not log key material. */
  check(): Promise<void>;
}

/** Codes of {@link VaultError}; messages never contain plaintext, keys or ciphertext. */
export type VaultErrorCode =
  /** No usable KEK is configured (missing or unreadable key file, unsupported provider). */
  | 'vault_unavailable'
  /** The sealed value is malformed, was sealed for another organisation or purpose, or with another key. */
  | 'vault_decrypt_failed';

export class VaultError extends Error {
  readonly code: VaultErrorCode;

  constructor(code: VaultErrorCode, message: string, options?: { cause?: unknown }) {
    super(message, options);
    this.name = 'VaultError';
    this.code = code;
  }
}
