import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import AxeBuilder from '@axe-core/playwright';
import { type Browser, expect, type Page, test } from '@playwright/test';
import { setMemberRole } from './db-fixtures';
import { linkFromEmail } from './mailpit';

// BUILD_PLAN T6.5: the command palette complete (FR-123, prototype shell-core.md §3.8). Opens with
// the shortcut, finds a run by its ID and opens it, runs actions (set the theme, verify ledger,
// create an agent), offers only what the role allows, and passes axe in light and dark at 1440 and
// 360 px with workspace results showing. Needs the dev stack, as runs.spec.ts does.

const PASSWORD = 'correct horse battery staple';
const SLOW = { timeout: 30_000 };
const DESKTOP = { width: 1440, height: 900 };
const MOBILE = { width: 360, height: 780 };
const OVERVIEW = /\/([a-z0-9-]+)\/(ws_[0-9a-z]{26})\/overview$/;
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

async function newPage(browser: Browser, viewport = DESKTOP) {
  const context = await browser.newContext({
    viewport,
    reducedMotion: 'reduce',
    extraHTTPHeaders: { 'x-forwarded-for': `10.${octet()}.${octet()}.${octet()}` },
  });
  return context.newPage();
}

async function signIn(page: Page, email: string) {
  await page.goto('/sign-in');
  await hydrated(page);
  await page.getByLabel('Work email').fill(email);
  await page.getByLabel('Password', { exact: true }).fill(PASSWORD);
  await page.getByRole('button', { name: 'Sign in' }).click();
  await expect(page).toHaveURL(OVERVIEW, SLOW);
}

async function createAccount(page: Page): Promise<Account> {
  const email = `palette-${unique()}@nqg.example`;
  await page.goto('/sign-up');
  await hydrated(page);
  await page.getByLabel('Full name').fill('Morgan West');
  await page.getByLabel('Work email').fill(email);
  await page.getByLabel('Password', { exact: true }).fill(PASSWORD);
  await page.getByRole('checkbox', { name: 'I agree to the' }).check();
  await page.getByRole('button', { name: 'Continue' }).click();
  await page.getByLabel('Organisation name').fill(`Palette ${unique()}`);
  await page.getByRole('button', { name: 'Continue' }).click();
  await page.getByRole('button', { name: 'Continue' }).click();
  await page.getByRole('button', { name: 'Create organisation' }).click();
  await expect(page.getByRole('heading', { name: 'Check your email' })).toBeVisible(SLOW);
  const link = await linkFromEmail(email, 'Confirm your email');
  await page.goto(link.pathname + link.search);
  await expect(page.getByRole('heading', { name: 'Email verified' })).toBeVisible(SLOW);
  await signIn(page, email);
  const [, slug = '', ws = ''] = OVERVIEW.exec(new URL(page.url()).pathname) ?? [];
  return { email, slug, ws, base: `/${slug}/${ws}` };
}

/** A published flow and a run of it (the engine's E2E fixture, as runs.spec.ts uses). */
function fixtureRun(account: Account): string {
  const literal = (value: string) => `'${value.replaceAll("'", "''")}'`;
  const [orgId, userId] = execFileSync(
    'docker',
    ['exec', '-i', CONTAINER, 'psql', '-U', 'postgres', '-d', DATABASE, '-At', '-F', ' '],
    {
      input: `select o.id, u.id from organisations o, users u where o.slug = ${literal(account.slug)} and u.email = ${literal(account.email)};`,
      encoding: 'utf8',
    },
  )
    .trim()
    .split(' ');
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

const palette = (page: Page) => page.getByRole('dialog', { name: 'Command palette' });
const searchBox = (page: Page) => palette(page).getByRole('combobox', { name: 'Search' });

async function openPalette(page: Page) {
  await page.keyboard.press('Control+k');
  await expect(palette(page)).toBeVisible();
  await expect(searchBox(page)).toBeFocused();
}

async function expectNoAxeViolations(page: Page) {
  const { violations } = await new AxeBuilder({ page }).analyze();
  expect(
    violations.map((v) => ({ rule: v.id, targets: v.nodes.map((n) => n.target.join(' ')) })),
  ).toEqual([]);
}

test.describe('Command palette', () => {
  test.describe.configure({ mode: 'serial' });
  let account: Account;
  let runId: string;
  let page: Page;

  test.beforeAll(async ({ browser }) => {
    test.setTimeout(180_000);
    page = await newPage(browser);
    account = await createAccount(page);
    runId = fixtureRun(account);
  });

  test.afterAll(async () => {
    await page?.context().close();
  });

  test('opens with the shortcut, finds a run by its ID and opens it', async () => {
    await page.goto(`${account.base}/overview`);
    await hydrated(page);
    await openPalette(page);
    await searchBox(page).fill(runId);
    const option = palette(page).getByRole('option', { name: new RegExp(runId) });
    await expect(option).toBeVisible(SLOW);
    await expect(palette(page).getByRole('group', { name: 'Runs' })).toBeVisible();
    await page.keyboard.press('Enter');
    await expect(palette(page)).toHaveCount(0);
    await expect(page).toHaveURL(`${account.base}/runs/${runId}`, SLOW);
  });

  test('sets the theme, verifies the ledger and opens New agent', async () => {
    await page.emulateMedia({ colorScheme: 'light' });
    await page.goto(`${account.base}/overview`);
    await hydrated(page);
    const html = page.locator('html');
    await expect(html).not.toHaveClass(/\bdark\b/);

    await openPalette(page);
    await searchBox(page).fill('dark theme');
    await expect(palette(page).getByRole('option')).toHaveText(['Use dark theme']);
    await page.keyboard.press('Enter');
    await expect(html).toHaveClass(/\bdark\b/);
    await openPalette(page);
    await searchBox(page).fill('light theme');
    await page.keyboard.press('Enter');
    await expect(html).not.toHaveClass(/\bdark\b/);

    await openPalette(page);
    await searchBox(page).fill('verify ledger');
    await page.keyboard.press('Enter');
    await expect(page).toHaveURL(`${account.base}/ledger`, SLOW);
    await expect(page.getByTestId('ledger-verify-result')).toBeVisible(SLOW);

    await openPalette(page);
    await searchBox(page).fill('create an agent');
    await page.keyboard.press('Enter');
    await expect(page).toHaveURL(`${account.base}/agents`, SLOW);
    await expect(page.getByRole('dialog', { name: 'New agent' })).toBeVisible(SLOW);
  });

  for (const viewport of [DESKTOP, MOBILE]) {
    test(`passes axe in light and dark at ${viewport.width} px with results`, async ({
      browser,
    }) => {
      const axePage = await newPage(browser, viewport);
      try {
        await signIn(axePage, account.email);
        for (const theme of ['light', 'dark'] as const) {
          await axePage.emulateMedia({ colorScheme: theme });
          await axePage.goto(`${account.base}/overview`);
          await hydrated(axePage);
          if (theme === 'dark') await expect(axePage.locator('html')).toHaveClass(/\bdark\b/);
          await openPalette(axePage);
          await searchBox(axePage).fill(runId.slice(0, 12));
          await expect(
            palette(axePage).getByRole('option', { name: new RegExp(runId) }),
          ).toBeVisible(SLOW);
          await expectNoAxeViolations(axePage);
          await axePage.keyboard.press('Escape');
        }
      } finally {
        await axePage.context().close();
      }
    });
  }

  test('offers only the actions the role allows', async () => {
    setMemberRole(account.slug, account.email, 'viewer');
    await page.goto(`${account.base}/overview`);
    await hydrated(page);
    await openPalette(page);
    const actions = palette(page).getByRole('group', { name: 'Actions' }).getByRole('option');
    await expect(actions).toHaveText([
      'Verify ledger integrity',
      'Use light theme',
      'Use dark theme',
      'Use system theme',
      'Keyboard shortcuts',
    ]);
  });
});
