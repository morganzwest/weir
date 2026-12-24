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
    testTimeout: 30_000,
    // Each file starts its own container; run them one at a time to keep Docker load modest.
    fileParallelism: false,
    restoreMocks: true,
    unstubEnvs: true,
  },
});
