// `pnpm --filter @weir/core vault:rewrap [-- --rotate-data-keys]` (ADR 0002 §4, D-116): after a
// KEK change, re-wraps every organisation's data keys with the current KEK (WEIR_KEK_*), using
// the previous one (WEIR_KEK_PREVIOUS_*) to unwrap. Safe to run again: keys already wrapped by
// the current KEK are skipped. `--rotate-data-keys` also starts a new data key version for every
// organisation (new secrets use it; existing ones keep opening). Prints organisation IDs and counts
// only, never key material. Needs DATABASE_URL (the repository root .env is loaded when present).

import { parseArgs } from 'node:util';
import { closeDatabase, orgDataKeyStore } from '@weir/db';
import { createVault, kekProviderFromEnv } from '@weir/vault';
import { rewrapDataKeys } from '../src/providers/rewrap';

const { values } = parseArgs({
  args: process.argv.slice(2).filter((arg) => arg !== '--'),
  options: { 'rotate-data-keys': { type: 'boolean', default: false } },
  strict: true,
});

try {
  const kek = kekProviderFromEnv(process.env);
  await kek.check();
  const vault = createVault(kek, { keys: orgDataKeyStore() });
  const result = await rewrapDataKeys({
    vault,
    kek,
    rotateDataKeys: values['rotate-data-keys'] ?? false,
    onOrganisation: (orgId, count) => process.stdout.write(`  ${orgId}: ${count} re-wrapped\n`),
  });
  process.stdout.write(
    `Re-wrapped ${result.rewrapped} data keys in ${result.organisations} organisations with ${kek.id}; rotated ${result.rotated}.\n`,
  );
} catch (error) {
  process.stderr.write(
    `Re-wrap failed: ${error instanceof Error ? error.message : 'unknown error'}\n`,
  );
  process.exitCode = 1;
} finally {
  await closeDatabase();
}
