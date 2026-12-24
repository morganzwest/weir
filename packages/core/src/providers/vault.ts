// The process's secrets vault (SEC-03, D-116): the KEK from the environment (WEIR_KEK_*, ADR
// 0002) over the organisation data keys in `org_data_keys`, created on first use so a process
// without a key starts and only the operations that need secrets fail (`vault_unavailable`).
// Apps that may not import @weir/vault or @weir/db directly (the console) use this.

import { orgDataKeyStore } from '@weir/db';
import { lazyVault, type ManagedVault, vaultFromEnv } from '@weir/vault';

type Env = Readonly<Record<string, string | undefined>>;

/** A vault over the configured KEK and the database data key store. */
export function secretsVaultFromEnv(env: Env = process.env): ManagedVault {
  return lazyVault(() => vaultFromEnv(env, { keys: orgDataKeyStore() }));
}
