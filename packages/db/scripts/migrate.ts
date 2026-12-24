// `pnpm db:migrate`: applies pending migrations to the database in DATABASE_OWNER_URL as
// weir_owner (SEC-01). Loads the repository root .env when present (see .env.example).

import { existsSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { runMigrations } from '../src/migrate';

const rootEnv = fileURLToPath(new URL('../../../.env', import.meta.url));
if (existsSync(rootEnv)) {
  process.loadEnvFile(rootEnv);
}

try {
  await runMigrations();
  process.stdout.write('Migrations applied.\n');
} catch (error) {
  const reason = error instanceof Error ? error.message : String(error);
  process.stderr.write(`Migration failed: ${reason}\n`);
  process.exitCode = 1;
}
