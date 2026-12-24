// Sets Jev up for integration tests that need decision agents (D-307, D-309): a throwaway vault
// and a fake key test, so no test calls TypeSafe.

import { randomBytes } from 'node:crypto';
import { orgDataKeyStore } from '@weir/db';
import type { DecisionEngineSummary } from '@weir/schemas';
import { createVault, localKekProvider, type Vault } from '@weir/vault';
import { setUpDecisionEngine } from '../providers/decision-engines';
import type { ProviderManager } from '../providers/manage';

let vault: ReturnType<typeof createVault> | undefined;

/**
 * A throwaway vault and a fake key test. A test file that has its own vault passes it: org data
 * keys are sealed by one vault's key, so two vaults cannot share an organisation.
 */
function testJevDeps(own?: Vault) {
  vault ??= createVault(localKekProvider(Uint8Array.from(randomBytes(32))), {
    keys: orgDataKeyStore(),
  });
  return { vault: own ?? vault, jev: { listModels: async () => [] } };
}

/** Jev set up with a fake key. */
export function setUpJevForTests(
  actor: ProviderManager,
  own?: Vault,
): Promise<DecisionEngineSummary> {
  return setUpDecisionEngine(
    actor,
    { engine: 'jev', apiKey: 'tsk_test_0123456789' },
    testJevDeps(own),
  );
}
