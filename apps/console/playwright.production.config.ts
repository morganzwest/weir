import { defineConfig, devices } from '@playwright/test';

/**
 * The production release gate (T8.7, D-182): e2e-gate/production.prod.ts against the live stack,
 * started by `pnpm test:gate -- --production <domain>` (infra/scripts/gate.mjs), which sets the
 * GATE_* URLs and checks the owner's credentials are there. docs/runbooks/cut-over.md has the steps.
 *
 * One worker and no retries, as in the gate: production must pass as is, and the suite signs in
 * once as a person would.
 */
export default defineConfig({
  testDir: './e2e-gate',
  testMatch: '*.prod.ts',
  outputDir: 'test-results-production',
  fullyParallel: false,
  workers: 1,
  retries: 0,
  forbidOnly: true,
  // Traces and screenshots of a production console may show tenant data: keep them local only.
  reporter: [['list'], ['html', { open: 'never', outputFolder: 'playwright-report-production' }]],
  use: {
    baseURL: process.env.GATE_WEB_URL,
    locale: 'en-GB',
    timezoneId: 'Europe/London',
    trace: 'off',
    screenshot: 'only-on-failure',
  },
  projects: [{ name: 'chromium', use: { ...devices['Desktop Chrome'] } }],
});
