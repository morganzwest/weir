import { execFileSync } from 'node:child_process';
import { mkdirSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import AxeBuilder from '@axe-core/playwright';
import { expect, type Page, test } from '@playwright/test';

// Phase 2 demo, console part (infra/demo/phase-2/README.md): the seeded owner signs in to the
// containerised console, watches a run of the JSON-defined demo flow arrive and finish live on the
// Runs page, then retries the run that `run-demo.mjs failing` left failed (FAILED_RUN_ID) from its
// failed step. Screenshots in light and dark at 1440 px and 360 px, and axe on both pages.

const OWNER = process.env.SEED_OWNER_EMAIL ?? 'morgan.west@nqg.example';
const PASSWORD = process.env.SEED_OWNER_PASSWORD ?? 'weir-demo-password';
const API_URL = process.env.DEMO_API_URL ?? 'http://127.0.0.1:3001';
const FAILED_RUN_ID = process.env.FAILED_RUN_ID ?? '';
const EVIDENCE = process.env.DEMO_EVIDENCE_DIR ?? 'test-results-demo';
const FLOW = 'Demo: booking sync';
const SLOW = { timeout: 60_000 };
const OVERVIEW = /\/(nqg)\/(ws_[0-9a-z]{26})\/overview$/;
const coreDir = fileURLToPath(new URL('../../../packages/core', import.meta.url));

mkdirSync(EVIDENCE, { recursive: true });

async function hydrated(page: Page) {
  await page.waitForFunction(() =>
    Array.from(document.querySelectorAll('button')).some((button) =>
      Object.keys(button).some((key) => key.startsWith('__react')),
    ),
  );
}

async function live(page: Page) {
  await hydrated(page);
  await expect(page.locator('[data-live-status]')).toHaveAttribute(
    'data-live-status',
    'live',
    SLOW,
  );
}

async function setTheme(page: Page, theme: 'Light' | 'Dark') {
  await page.getByRole('button', { name: 'Account menu' }).click();
  await page.getByRole('menuitemradio', { name: theme }).click();
  await expect(page.getByRole('menu')).toHaveCount(0);
}

async function shoot(page: Page, name: string) {
  await page.screenshot({ path: join(EVIDENCE, `${name}.png`), fullPage: true });
}

async function noAxeViolations(page: Page) {
  const { violations } = await new AxeBuilder({ page }).analyze();
  expect(
    violations.map((v) => ({ rule: v.id, targets: v.nodes.map((n) => n.target.join(' ')) })),
  ).toEqual([]);
}

function createKey(): string {
  const output = execFileSync(
    'pnpm',
    ['run', 'key:create', '--', '--email', OWNER, '--name', 'phase-2-demo-console'],
    { cwd: coreDir, encoding: 'utf8', shell: process.platform === 'win32' },
  );
  const secret = output.split(/\r?\n/).find((line) => /^cdt_[0-9a-z]{40}$/.test(line.trim()));
  if (!secret) throw new Error('key:create printed no secret');
  return secret.trim();
}

test('Phase 2 demo: runs arrive live and a failed run is retried from its failed step', async ({
  page,
}) => {
  test.setTimeout(300_000);
  await page.setViewportSize({ width: 1440, height: 900 });
  await page.goto('/sign-in');
  await hydrated(page);
  await page.getByLabel('Work email').fill(OWNER);
  await page.getByLabel('Password', { exact: true }).fill(PASSWORD);
  await page.getByRole('button', { name: 'Sign in' }).click();
  await expect(page).toHaveURL(OVERVIEW, SLOW);
  const [, slug = '', ws = ''] = OVERVIEW.exec(new URL(page.url()).pathname) ?? [];
  const base = `/${slug}/${ws}`;

  // Runs page open and live; an event sent through the API starts a run that appears and
  // finishes without a reload.
  await page.goto(`${base}/runs`);
  await expect(page.getByRole('heading', { level: 1, name: 'Runs' })).toBeVisible(SLOW);
  await live(page);
  await shoot(page, '01-runs-before');
  const secret = createKey();
  const response = await fetch(`${API_URL}/v1/events`, {
    method: 'POST',
    headers: { authorization: `Bearer ${secret}`, 'content-type': 'application/json' },
    body: JSON.stringify({
      name: 'demo.booking.received',
      data: { reservationId: 'AA-24879', conversationId: 'conv_demo_live', failFirst: 1 },
    }),
  });
  expect(response.status).toBe(202);
  const accepted = (await response.json()) as { runs: { id: string }[] };
  const liveRunId = accepted.runs[0]?.id ?? '';
  expect(liveRunId).toMatch(/^run_/);
  const table = page.getByRole('table', { name: 'Runs' });
  const row = table.getByRole('row').filter({ hasText: liveRunId });
  await expect(row).toBeVisible({ timeout: 10_000 });
  await expect(row).toContainText(FLOW);
  await shoot(page, '02-runs-new-run-live');
  await expect(row).toContainText('Completed', SLOW);
  await shoot(page, '03-runs-new-run-completed');
  await noAxeViolations(page);

  // The failed run: retry from the failed step; completed steps are memoised.
  test.skip(!FAILED_RUN_ID, 'FAILED_RUN_ID not set (run `run-demo.mjs failing` first)');
  await page.goto(`${base}/runs/${FAILED_RUN_ID}`);
  await expect(page.getByRole('heading', { level: 1, name: FLOW })).toBeVisible(SLOW);
  await live(page);
  const alert = page.getByRole('alert').filter({ hasText: 'Run failed' });
  await expect(alert).toContainText('Book with channel manager');
  await expect(alert).toContainText('completed steps are memoised and not run again');
  await shoot(page, '04-run-failed');
  await noAxeViolations(page);
  await page.getByRole('button', { name: 'Retry from failed step' }).click();
  await expect(page.getByText('Resumed 1×')).toBeVisible(SLOW);
  const steps = page.getByRole('list', { name: 'Steps' });
  await expect(steps).toContainText('Run completed at', SLOW);
  await expect(steps.getByText('memoised on resume')).toHaveCount(2);
  await expect(page.getByRole('alert').filter({ hasText: 'Run failed' })).toHaveCount(0);
  await shoot(page, '05-run-retried-completed-light-1440');
  await setTheme(page, 'Dark');
  await shoot(page, '06-run-retried-completed-dark-1440');
  await noAxeViolations(page);
  await page.setViewportSize({ width: 360, height: 780 });
  await shoot(page, '07-run-retried-completed-dark-360');
  // The account menu sits in the top bar, which the phone layout folds away.
  await page.setViewportSize({ width: 1440, height: 900 });
  await setTheme(page, 'Light');
  await page.setViewportSize({ width: 360, height: 780 });
  await shoot(page, '08-run-retried-completed-light-360');
  await noAxeViolations(page);
  await page.goto(`${base}/runs`);
  await live(page);
  await shoot(page, '09-runs-light-360');
});
