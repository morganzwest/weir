// Selects the KEK provider from the environment (ADR 0002 §4, D-116, documented in .env.example):
//
//   WEIR_KEK_PROVIDER            local-file (default) | aws-kms | vault-transit
//   WEIR_KEK_LOCAL_FILE          local-file: path of the 32-byte key file
//   WEIR_KEK_ALLOW_LOCAL_FILE    true to allow local-file when NODE_ENV=production (self-host)
//   WEIR_KEK_AWS_KEY_ID          aws-kms: key ARN of a symmetric KMS key
//   WEIR_KEK_VAULT_ADDR / _MOUNT / _KEY / _NAMESPACE / _TOKEN / _TOKEN_FILE   vault-transit
//
// During a KEK change the old one is configured with the same names under WEIR_KEK_PREVIOUS_
// (for example WEIR_KEK_PREVIOUS_PROVIDER=local-file, WEIR_KEK_PREVIOUS_LOCAL_FILE=…): it
// only unwraps, until every organisation's data keys are re-wrapped (`rewrapDataKeys`).
// `gcp-kms` and `azure-keyvault` follow when a customer needs them (ADR 0002 follow-ups).

import { awsKmsKekProvider } from './aws-kms-kek';
import { KEK_PROVIDER_IDS, type KekProvider, VaultError } from './kek';
import { kekKeyring } from './keyring';
import { localFileKekProvider } from './local-file-kek';
import { createVault, type ManagedVault, type Vault, type VaultOptions } from './vault';
import { tokenFromFile, vaultTransitKekProvider } from './vault-transit-kek';

type Env = Readonly<Record<string, string | undefined>>;

const CURRENT = 'WEIR_KEK_';
const PREVIOUS = 'WEIR_KEK_PREVIOUS_';

/** One provider from the settings under `prefix`. */
function providerFrom(env: Env, prefix: string, fallback: string | null): KekProvider | null {
  const read = (name: string) => env[`${prefix}${name}`]?.trim() || undefined;
  const id = read('PROVIDER') ?? fallback;
  if (id === null) return null;
  const setting = `${prefix}PROVIDER`;
  if (!(KEK_PROVIDER_IDS as readonly string[]).includes(id)) {
    throw new VaultError('vault_unavailable', `${setting} names an unknown provider.`);
  }
  switch (id) {
    case 'local-file': {
      if (env.NODE_ENV === 'production' && env.WEIR_KEK_ALLOW_LOCAL_FILE !== 'true') {
        throw new VaultError(
          'vault_unavailable',
          'The local-file key provider needs WEIR_KEK_ALLOW_LOCAL_FILE=true in production.',
        );
      }
      const path = read('LOCAL_FILE');
      if (!path) {
        throw new VaultError('vault_unavailable', `Set ${prefix}LOCAL_FILE to the key file path.`);
      }
      return localFileKekProvider(path);
    }
    case 'aws-kms': {
      const keyArn = read('AWS_KEY_ID');
      if (!keyArn) {
        throw new VaultError('vault_unavailable', `Set ${prefix}AWS_KEY_ID to the KMS key ARN.`);
      }
      return awsKmsKekProvider({ keyArn });
    }
    case 'vault-transit': {
      const address = read('VAULT_ADDR');
      const key = read('VAULT_KEY');
      const token = read('VAULT_TOKEN');
      const tokenFile = read('VAULT_TOKEN_FILE');
      if (!address || !key || (!token && !tokenFile)) {
        throw new VaultError(
          'vault_unavailable',
          `Set ${prefix}VAULT_ADDR, ${prefix}VAULT_KEY and ${prefix}VAULT_TOKEN or ${prefix}VAULT_TOKEN_FILE.`,
        );
      }
      const mount = read('VAULT_MOUNT');
      const namespace = read('VAULT_NAMESPACE');
      return vaultTransitKekProvider({
        address,
        key,
        token: tokenFile ? tokenFromFile(tokenFile) : (token as string),
        ...(mount ? { mount } : {}),
        ...(namespace ? { namespace } : {}),
      });
    }
    default:
      throw new VaultError('vault_unavailable', `The ${id} key provider is not available yet.`);
  }
}

/**
 * The configured KEK: the current provider, plus the previous one as an unwrap-only ring member
 * when WEIR_KEK_PREVIOUS_PROVIDER is set. Throws VaultError `vault_unavailable` when none is
 * usable. Never reads key material into an error message.
 */
export function kekProviderFromEnv(env: Env): KekProvider {
  const current = providerFrom(env, CURRENT, 'local-file') as KekProvider;
  const previous = providerFrom(env, PREVIOUS, null);
  return previous ? kekKeyring(current, [previous]) : current;
}

/**
 * A vault over the configured KEK. Pass `keys` (the database data key store) for per-organisation
 * data keys: every production caller does.
 */
export function vaultFromEnv(env: Env, options: VaultOptions = {}): ManagedVault {
  return createVault(kekProviderFromEnv(env), options);
}

/**
 * A vault created on first use, so a process without a configured key starts normally and only
 * the operations that need secrets fail (with VaultError `vault_unavailable`). A failed creation
 * is retried on the next call, after the configuration is fixed.
 */
export function lazyVault(create: () => ManagedVault): ManagedVault;
export function lazyVault(create: () => Vault): Vault;
export function lazyVault(create: () => Vault | ManagedVault): Vault | ManagedVault {
  let vault: Vault | ManagedVault | undefined;
  const get = () => {
    vault ??= create();
    return vault;
  };
  const managed = (): ManagedVault => {
    const v = get();
    if (!('rotateDataKey' in v)) {
      throw new VaultError('vault_unavailable', 'This vault does not manage data keys.');
    }
    return v;
  };
  return {
    encrypt: async (scope, plaintext) => get().encrypt(scope, plaintext),
    decrypt: async (scope, sealed) => get().decrypt(scope, sealed),
    rotateDataKey: async (orgId: string) => managed().rotateDataKey(orgId),
    rewrapDataKeys: async (orgId: string) => managed().rewrapDataKeys(orgId),
    reseal: async (scope, sealed) => managed().reseal(scope, sealed),
    needsReseal: async (scope, sealed) => managed().needsReseal(scope, sealed),
    check: async () => managed().check(),
  } satisfies ManagedVault;
}
