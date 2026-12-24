// `pnpm --filter @weir/core load:setup -- --out <file>`: prepares the load and chaos tests
// (BUILD_PLAN T8.3, infra/load/README.md) in the database in DATABASE_URL: the "Load test"
// workspace of the reference organisation, its flows and raised rate limits, and a new API key.
// Writes the workspace ID, the flow IDs and the key to --out (mode 0600) and never prints the key.
// Refused when NODE_ENV=production: run it only against a disposable stack.

import { chmodSync, writeFileSync } from 'node:fs';
import { parseArgs } from 'node:util';
import { closeDatabase } from '@weir/db';
import { seedLoadTest } from '../src/seed/load-test';

const { values } = parseArgs({
  args: process.argv.slice(2).filter((arg) => arg !== '--'),
  options: {
    out: { type: 'string' },
    email: { type: 'string', default: process.env.SEED_OWNER_EMAIL ?? 'morgan.west@nqg.example' },
  },
});

if (process.env.NODE_ENV === 'production') {
  process.stderr.write('load:setup is for disposable test stacks only.\n');
  process.exit(1);
}
if (!values.out) {
  process.stderr.write('Usage: load:setup -- --out <file> [--email <owner email>]\n');
  process.exit(1);
}

try {
  const result = await seedLoadTest({ ownerEmail: values.email });
  writeFileSync(values.out, `${JSON.stringify(result, null, 2)}\n`, { mode: 0o600 });
  chmodSync(values.out, 0o600);
  process.stdout.write(
    `Load test workspace ${result.workspaceId}: ${result.flows.length} flows, key ${result.apiKeyId} written to ${values.out}\n`,
  );
} catch (error) {
  process.stderr.write(
    `Load setup failed: ${error instanceof Error ? error.message : String(error)}\n`,
  );
  process.exitCode = 1;
} finally {
  await closeDatabase();
}
