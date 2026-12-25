// Integration tests (`*.int.test.ts`): real Postgres in Testcontainers via @weir/testing.
// Run with `pnpm test:integration` (also part of `pnpm check`). Needs a running Docker engine.
import { defineConfig } from 'vitest/config';

export default defineConfig({
  test: {
    include: ['src/**/*.int.test.ts'],
    environment: 'node',
    passWithNoTests: false,
    // Building the infra/postgres image on a cold cache downloads pgvector and WAL-G.
    hookTimeout: 600_000,
    testTimeout: 60_000,
    fileParallelism: false,
    restoreMocks: true,
    unstubEnvs: true,
    // Tests create one organisation each; a real install allows one (ADR 0004).
    env: { WEIR_ORGANISATIONS: 'many' },
  },
});
