// Shared Vitest settings for fast, deterministic unit tests.
// Unit tests live next to the code as `*.test.ts(x)`. Integration tests
// (Testcontainers) are named `*.int.test.ts(x)` and run only via `test:integration`.

/** @type {import('./unit.d.mts').VitestPreset} */
const unitPreset = {
  test: {
    include: ['src/**/*.test.{ts,tsx}', 'test/**/*.test.{ts,tsx}'],
    exclude: ['**/node_modules/**', '**/dist/**', '**/*.int.test.{ts,tsx}', '**/*.e2e.{ts,tsx}'],
    environment: 'node',
    passWithNoTests: false,
    restoreMocks: true,
    unstubEnvs: true,
    unstubGlobals: true,
    sequence: { shuffle: false },
  },
};

export default unitPreset;
