import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import AxeBuilder from '@axe-core/playwright';
import { type Browser, expect, type Page, test } from '@playwright/test';
import { linkFromEmail } from './mailpit';

// BUILD_PLAN T2.8: the Runs page and the Run page (SPEC FR-74, FR-75, FR-78, prototype
// main-pages.md §5 and §6, D-105). A run that failed at its second step (made by the engine's
// test fixture) is retried from the console: the engine started by playwright.config.ts memoises
// the completed step, re-runs the failed one and the page follows live to "Completed". Then the
// replay confirmation, the keyboard path, and axe in light and dark at 1440 px and 360 px. Needs
// the dev stack: Postgres migrated, Mailpit, and Docker for the ID lookups.

const PASSWORD = 'correct horse battery staple';
const SLOW = { timeout: 30_000 };
const DESKTOP = { width: 1440, height: 900 };
const MOBILE = { width: 360, height: 780 };
const OVERVIEW = /\/([a-z0-9-]+)\/(ws_[0-9a-z]{26})\/overview$/;
const FLOW = 'Late checkout confirmation';
const engineDir = fileURLToPath(new URL('../../../packages/engine', import.meta.url));
const CONTAINER = process.env.WEB_E2E_PG_CONTAINER ?? 'weir-dev-postgres-1';
const DATABASE = process.env.POSTGRES_DB ?? 'weir';
const unique = () => `${Date.now().toString(36)}${Math.random().toString(36).slice(2, 6)}`;
const octet = () => Math.floor(Math.random() * 254) + 1;

interface Account {
  email: string;
  slug: string;
  ws: string;
  base: string;
}

async function hydrated(page: Page) {
  await page.waitForFunction(() =>
    Array.from(document.querySelectorAll('button')).some((button) =>
      Object.keys(button).some((key) => key.startsWith('__react')),
    ),
  );
}

async function newPage(browser: Browser) {
  const context = await browser.newContext({
    viewport: DESKTOP,
    reducedMotion: 'reduce',
    extraHTTPHeaders: { 'x-forwarded-for': `10.${octet()}.${octet()}.${octet()}` },
  });
  return context.newPage();
}

async function createAccount(page: Page): Promise<Account> {
  const email = `runs-${unique()}@nqg.example`;
  await page.goto('/sign-up');
  await hydrated(page);
  await page.getByLabel('Full name').fill('Morgan West');
  await page.getByLabel('Work email').fill(email);
  await page.getByLabel('Password', { exact: true }).fill(PASSWORD);
  await page.getByRole('checkbox', { name: 'I agree to the' }).check();
  await page.getByRole('button', { name: 'Continue' }).click();
  await page.getByLabel('Organisation name').fill(`Runs ${unique()}`);
  await page.getByRole('button', { name: 'Continue' }).click();
  await page.getByRole('button', { name: 'Continue' }).click();
  await page.getByRole('button', { name: 'Create organisation' }).click();
  await expect(page.getByRole('heading', { name: 'Check your email' })).toBeVisible(SLOW);
  const link = await linkFromEmail(email, 'Confirm your email');
  await page.goto(link.pathname + link.search);
  await expect(page.getByRole('heading', { name: 'Email verified' })).toBeVisible(SLOW);
  await page.goto('/sign-in');
  await hydrated(page);
  await page.getByLabel('Work email').fill(email);
  await page.getByLabel('Password', { exact: true }).fill(PASSWORD);
  await page.getByRole('button', { name: 'Sign in' }).click();
  await expect(page).toHaveURL(OVERVIEW, SLOW);
  const [, slug = '', ws = ''] = OVERVIEW.exec(new URL(page.url()).pathname) ?? [];
  return { email, slug, ws, base: `/${slug}/${ws}` };
}

/** A published flow and a run of it that failed at its second step (engine test fixture). */
function failedRun(account: Account): string {
  const literal = (value: string) => `'${value.replaceAll("'", "''")}'`;
  const ids = execFileSync(
    'docker',
    ['exec', '-i', CONTAINER, 'psql', '-U', 'postgres', '-d', DATABASE, '-At', '-F', ' '],
    {
      input: `select o.id, u.id from organisations o, users u where o.slug = ${literal(account.slug)} and u.email = ${literal(account.email)};`,
      encoding: 'utf8',
    },
  )
    .trim()
    .split(' ');
  const [orgId, userId] = ids;
  if (!orgId || !userId) throw new Error('organisation or user not found');
  const output = execFileSync(
    'pnpm',
    ['exec', 'node', 'src/test/e2e-failed-run.ts', orgId, account.ws, userId],
    {
      cwd: engineDir,
      encoding: 'utf8',
      shell: process.platform === 'win32',
      env: {
        ...process.env,
        // The engine's TypeScript loader, resolved from packages/engine.
        NODE_OPTIONS: '--import tsx',
        DATABASE_URL:
          process.env.DATABASE_URL ?? 'postgres://weir_app:weir_app@localhost:5432/weir',
      },
    },
  );
  const runId = output.split(/\r?\n/).find((line) => /^run_[0-9a-z]{26}$/.test(line.trim()));
  if (!runId) throw new Error('the fixture printed no run ID');
  return runId.trim();
}

async function expectNoAxeViolations(page: Page) {
  const { violations } = await new AxeBuilder({ page }).analyze();
  expect(
    violations.map((v) => ({ rule: v.id, targets: v.nodes.map((n) => n.target.join(' ')) })),
  ).toEqual([]);
}

async function setTheme(page: Page, theme: 'Light' | 'Dark') {
  await page.getByRole('button', { name: 'Account menu' }).click();
  await page.getByRole('menuitemradio', { name: theme }).click();
  await expect(page.getByRole('menu')).toHaveCount(0);
}

async function live(page: Page) {
  await hydrated(page);
  await expect(page.locator('[data-live-status]')).toHaveAttribute(
    'data-live-status',
    'live',
    SLOW,
  );
}

const steps = (page: Page) => page.getByRole('list', { name: 'Steps' });

test.describe('Runs and the Run page', () => {
  test.describe.configure({ mode: 'serial' });
  let account: Account;
  let runId: string;

  test.beforeAll(async ({ browser }) => {
    // Sign-up, email confirmation and the engine fixture (a cold tsx start) can take longer than
    // the default 30 s while the whole suite runs in parallel.
    test.setTimeout(120_000);
    const page = await newPage(browser);
    account = await createAccount(page);
    runId = failedRun(account);
    await page.context().close();
  });

  test('retry from the failed step memoises the completed step and completes live', async ({
    browser,
  }) => {
    test.setTimeout(120_000);
    const page = await newPage(browser);
    await page.goto('/sign-in');
    await hydrated(page);
    await page.getByLabel('Work email').fill(account.email);
    await page.getByLabel('Password', { exact: true }).fill(PASSWORD);
    await page.getByRole('button', { name: 'Sign in' }).click();
    await expect(page).toHaveURL(OVERVIEW, SLOW);

    // Runs page: the failed run under the Failed tab, with its flow, version and trigger.
    await page.goto(`${account.base}/runs`);
    await expect(page.getByRole('heading', { level: 1, name: 'Runs' })).toBeVisible(SLOW);
    await live(page);
    await page.getByRole('tab', { name: /^Failed/ }).click();
    await expect(page).toHaveURL(/status=failed/);
    const table = page.getByRole('table', { name: 'Runs' });
    const row = table.getByRole('row').filter({ hasText: runId });
    await expect(row).toContainText(FLOW);
    await expect(row).toContainText('v1 · guest.checkout.late_request');
    await expect(row).toContainText('Failed');
    await page.getByRole('tab', { name: /^Completed/ }).click();
    await expect(page.getByText('No runs match')).toBeVisible();
    await page.getByRole('tab', { name: /^All/ }).click();
    await table.getByRole('link', { name: runId }).click();

    // Run page: header, the failed alert, KPIs and the timeline.
    await expect(page.getByRole('heading', { level: 1, name: FLOW })).toBeVisible(SLOW);
    await live(page);
    await expect(page.getByText('v1', { exact: true })).toBeVisible();
    const alert = page.getByRole('alert').filter({ hasText: 'Run failed' });
    await expect(alert).toContainText('Booking system unavailable.');
    await expect(alert).toContainText('completed steps are memoised and not run again');
    await expect(page.getByText('1 completed of 2')).toBeVisible();
    await expect(steps(page).getByRole('button')).toHaveCount(2);
    await expect(steps(page)).toContainText('Run failed at');

    // The failed step is selected; its logs carry the error.
    const failedStep = steps(page).getByRole('button', { name: /Booking confirmed\?/ });
    await failedStep.click();
    await expect(failedStep).toHaveAttribute('aria-pressed', 'true');
    await expect(page).toHaveURL(/step=stp_/);
    await page.getByRole('tab', { name: 'Logs' }).click();
    await expect(page.getByRole('list', { name: 'Step logs' })).toContainText(
      'Booking system unavailable',
    );
    await page.getByRole('tab', { name: 'Input' }).click();

    // Ledger card: the run's entries, newest first.
    const ledger = page.getByRole('list', { name: 'Ledger entries of this run' });
    await expect(ledger).toContainText('failed');

    // Retry: no confirmation; the engine completes it and the page follows live.
    await page.getByRole('button', { name: 'Retry from failed step' }).click();
    await expect(page.getByText('Resuming from the failed step')).toBeVisible();
    await expect(page.getByText('Resumed 1×')).toBeVisible(SLOW);
    await expect(page.getByRole('heading', { level: 1, name: FLOW })).toBeVisible();
    await expect(steps(page)).toContainText('Run completed at', SLOW);
    await expect(steps(page).getByText('memoised on resume')).toHaveCount(1);
    await expect(page.getByRole('alert').filter({ hasText: 'Run failed' })).toHaveCount(0);
    await expect(page.getByText('2 completed of 2')).toBeVisible();
    await expect(page.getByRole('button', { name: 'Retry from failed step' })).toHaveCount(0);
    await page.getByRole('tab', { name: 'Output' }).click();
    await expect(page.getByLabel('Step output')).toContainText('true');
    await expect(ledger).toContainText('resumed', SLOW);

    // Replay on the latest version: the dialog states the consequences, then the new run opens.
    await page.getByRole('button', { name: 'Replay on v1' }).click();
    const dialog = page.getByRole('dialog', { name: 'Replay on v1?' });
    await expect(dialog).toContainText(
      'Side effects such as messages and refunds will happen again',
    );
    await dialog.getByRole('button', { name: 'Cancel' }).click();
    await expect(dialog).toHaveCount(0);
    await page.getByRole('button', { name: 'Replay on v1' }).click();
    await page.getByRole('dialog').getByRole('button', { name: 'Start replay' }).click();
    await expect(page.getByRole('link', { name: `Replay of ${runId}` })).toBeVisible(SLOW);
    expect(new URL(page.url()).pathname).not.toContain(runId);

    // Back on the list, the original run is completed and both runs are listed.
    await page.goto(`${account.base}/runs?status=completed`);
    await expect(
      page.getByRole('table', { name: 'Runs' }).getByRole('row').filter({ hasText: runId }),
    ).toContainText('Completed', SLOW);
    await page.context().close();
  });

  test('keyboard path and axe in light and dark at 1440 px and 360 px', async ({ browser }) => {
    test.setTimeout(120_000);
    const page = await newPage(browser);
    await page.goto('/sign-in');
    await hydrated(page);
    await page.getByLabel('Work email').fill(account.email);
    await page.getByLabel('Password', { exact: true }).fill(PASSWORD);
    await page.getByRole('button', { name: 'Sign in' }).click();
    await expect(page).toHaveURL(OVERVIEW, SLOW);

    // Keyboard: the search, then a step button and the detail tabs.
    await page.goto(`${account.base}/runs`);
    await live(page);
    const search = page.getByRole('searchbox', { name: 'Search runs' });
    await search.focus();
    await page.keyboard.type(runId.slice(-8));
    await expect(page).toHaveURL(/q=/, SLOW);
    await expect(page.getByRole('table', { name: 'Runs' }).getByRole('row')).toHaveCount(2);

    await page.goto(`${account.base}/runs/${runId}`);
    await live(page);
    const first = steps(page).getByRole('button').first();
    await first.focus();
    await page.keyboard.press('Enter');
    await expect(first).toHaveAttribute('aria-pressed', 'true');
    await page.getByRole('tab', { name: 'Output' }).focus();
    await page.keyboard.press('ArrowRight');
    await expect(page.getByRole('tab', { name: 'Logs' })).toHaveAttribute('aria-selected', 'true');

    for (const theme of ['Light', 'Dark'] as const) {
      // The account menu sits in the desktop top bar.
      await page.setViewportSize(DESKTOP);
      await setTheme(page, theme);
      for (const size of [DESKTOP, MOBILE]) {
        await page.setViewportSize(size);
        await page.goto(`${account.base}/runs?test=1`);
        await live(page);
        await expectNoAxeViolations(page);
        await page.goto(`${account.base}/runs/${runId}`);
        await live(page);
        await expectNoAxeViolations(page);
        // Step input and output scroll inside their card; they never widen the page (360 px).
        const right = await steps(page).evaluate((el) => el.getBoundingClientRect().right);
        expect(right).toBeLessThanOrEqual(size.width);
      }
    }
    await page.goto(`${account.base}/runs/run_00000000000000000000000000`);
    await expect(page.getByRole('heading', { level: 1, name: 'Run not found' })).toBeVisible();
    await page.context().close();
  });
});
