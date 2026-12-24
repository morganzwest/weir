// @weir/vault: secrets at rest (SEC-03, golden rule 6). Envelope encryption with AES-256-GCM
// behind the KekProvider interface of ADR 0002, with per-organisation data keys (D-116). No
// database access: callers pass a DataKeyStore and store the sealed text.

export { AWS_KMS_KEY_ARN, type AwsKmsKekOptions, awsKmsKekProvider } from './aws-kms-kek';
export { type DataKeyStore, memoryDataKeyStore, type StoredDataKey } from './data-keys';
export { kekProviderFromEnv, lazyVault, vaultFromEnv } from './env';
export {
  KEK_PROVIDER_IDS,
  type KekContext,
  type KekProvider,
  type KekProviderId,
  VaultError,
  type VaultErrorCode,
  type WrappedDek,
} from './kek';
export { kekKeyring, wrappedBy } from './keyring';
export { localFileKekProvider, localKekProvider, parseKekFile } from './local-file-kek';
export {
  createVault,
  type ManagedVault,
  type SecretScope,
  type Vault,
  type VaultKeys,
  type VaultOptions,
} from './vault';
export {
  tokenFromFile,
  type VaultTransitKekOptions,
  vaultTransitKekProvider,
} from './vault-transit-kek';
