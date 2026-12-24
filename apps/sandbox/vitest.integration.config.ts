// Integration tests (`*.int.test.ts`): the built sandbox image in Docker, on an internal network
// like production (SEC-05). Run with `pnpm test:integration` (also part of `pnpm check`).
import { defineConfig } from 'vitest/config';

export default defineConfig({
  test: {
    include: ['src/**/*.int.test.ts'],
    environment: 'node',
    passWithNoTests: false,
    // A cold build compiles isolated-vm from source.
    hookTimeout: 600_000,
    testTimeout: 60_000,
    fileParallelism: false,
    restoreMocks: true,
    unstubEnvs: true,
  },
});
