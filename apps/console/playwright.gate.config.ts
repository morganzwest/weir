import { defineConfig, devices } from '@playwright/test';

/**
 * The Phase 4 release gate (SPEC §12 item 1, journeys 1 to 4; D-138): Playwright against the
 * containerised stack that `pnpm test:gate` (infra/scripts/gate.mjs) builds, migrates and seeds
 * with the fake model providers. Never a dev server, and not part of `pnpm test:e2e`.
 *
 *   pnpm test:gate                       fresh stack, then this suite
 *   pnpm test:gate -- --reuse -- -g "refund"   one journey against the stack that is up
 *
 * One worker: the journeys share the reference tenant, and the gate proves them one after another
 * the way a person would run them. No retries: the gate must pass as is.
 */
export default defineConfig({
  testDir: './e2e-gate',
  testMatch: '*.gate.ts',
  outputDir: 'test-results-gate',
  fullyParallel: false,
  workers: 1,
  retries: 0,
  forbidOnly: true,
  reporter: [['list'], ['html', { open: 'never', outputFolder: 'playwright-report-gate' }]],
  use: {
    baseURL: process.env.GATE_WEB_URL ?? 'http://127.0.0.1:3300',
    locale: 'en-GB',
    timezoneId: 'Europe/London',
    trace: 'retain-on-failure',
    screenshot: 'only-on-failure',
  },
  projects: [{ name: 'chromium', use: { ...devices['Desktop Chrome'] } }],
});
