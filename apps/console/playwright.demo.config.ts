import { defineConfig, devices } from '@playwright/test';

/**
 * The Phase 2 demo's console journey (infra/demo/phase-2/README.md), run against the containerised
 * stack that is already up (`node infra/scripts/compose-dev.mjs up --demo`), never a dev server:
 *
 *   pnpm --filter @weir/console exec playwright test -c playwright.demo.config.ts
 *
 * Not part of `pnpm test:e2e`. Screenshots go to DEMO_EVIDENCE_DIR (default test-results-demo).
 */
export default defineConfig({
  testDir: './demo',
  testMatch: '*.demo.ts',
  outputDir: 'test-results-demo',
  fullyParallel: false,
  workers: 1,
  retries: 0,
  reporter: [['list']],
  use: {
    baseURL: process.env.DEMO_WEB_URL ?? 'http://127.0.0.1:3000',
    locale: 'en-GB',
    timezoneId: 'Europe/London',
    trace: 'retain-on-failure',
  },
  projects: [{ name: 'chromium', use: { ...devices['Desktop Chrome'] } }],
});
