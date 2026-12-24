// drizzle-kit configuration. `pnpm db:generate` writes SQL to migrations/; review it and add RLS,
// grants and triggers by hand before committing (CONVENTIONS §6, BUILD_PLAN §3.1).
// Migrations are applied by `pnpm db:migrate` (scripts/migrate.ts), not by drizzle-kit.
import { defineConfig } from 'drizzle-kit';

export default defineConfig({
  dialect: 'postgresql',
  schema: './src/schema/index.ts',
  out: './migrations',
  strict: true,
  verbose: true,
});
