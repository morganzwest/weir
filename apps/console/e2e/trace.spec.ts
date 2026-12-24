import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import AxeBuilder from '@axe-core/playwright';
import { type Browser, expect, type Locator, type Page, test } from '@playwright/test';
import { linkFromEmail } from './mailpit';

// BUILD_PLAN T2.9: the causation trace (SPEC FR-26, FR-78, prototype main-pages.md §4.3, D-109).
// A two-flow emit chain made by the engine's test fixture (order.placed > Order intake >
// order.confirmed > Order confirmation > order.notified) shows nested in the event sheet's
// "Causation trace" tab and on the run page, links between them, works from the keyboard, and
// passes axe in light and dark at 1440 px and 360 px. Needs the dev stack: Postgres migrated,
// Mailpit, and Docker for the ID lookups.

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

async function newPage(browser: Browser) {
  const context = await browser.newContext({
    viewport: DESKTOP,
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
  const email = `trace-${unique()}@nqg.example`;
  await page.goto('/sign-up');
  await hydrated(page);
  await page.getByLabel('Full name').fill('Morgan West');
  await page.getByLabel('Work email').fill(email);
  await page.getByLabel('Password', { exact: true }).fill(PASSWORD);
  await page.getByRole('checkbox', { name: 'I agree to the' }).check();
  await page.getByRole('button', { name: 'Continue' }).click();
  await page.getByLabel('Organisation name').fill(`Trace ${unique()}`);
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

/** The two-flow emit chain (engine test fixture): the trigger event and the first run. */
function emitChain(account: Account): { eventId: string; runId: string } {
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
    ['exec', 'node', 'src/test/e2e-emit-chain.ts', orgId, account.ws, userId],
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
  const lines = output.split(/\r?\n/).map((line) => line.trim());
  const eventId = lines.find((line) => /^evt_[0-9a-z]{26}$/.test(line));
  const runId = lines.find((line) => /^run_[0-9a-z]{26}$/.test(line));
  if (!eventId || !runId) throw new Error('the fixture printed no IDs');
  return { eventId, runId };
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

/** The rows nested directly under a row of the trace. */
const childrenOf = (item: Locator) => item.locator(':scope > ul > li');

/** event > run > event > run > event, each level nested in the one above. */
async function expectEmitChain(tree: Locator) {
  const roots = tree.locator(':scope > ul > li');
  await expect(roots).toHaveCount(1, SLOW);
  const placed = roots.first();
  await expect(placed.locator(':scope > div')).toContainText('order.placed');
  const intake = childrenOf(placed);
  await expect(intake).toHaveCount(1, SLOW);
  await expect(intake.first()).toHaveAttribute('data-trace-kind', 'run');
  await expect(intake.first().locator(':scope > div')).toContainText('Order intake');
  await expect(intake.first().locator(':scope > div')).toContainText('Completed');
  const confirmed = childrenOf(intake.first());
  await expect(confirmed.first().locator(':scope > div')).toContainText('order.confirmed');
  await expect(confirmed.first().locator(':scope > div')).toContainText('Order intake');
  const confirmation = childrenOf(confirmed.first());
  await expect(confirmation.first().locator(':scope > div')).toContainText('Order confirmation');
  await expect(confirmation.first().locator(':scope > div')).toContainText('Completed');
  const notified = childrenOf(confirmation.first());
  await expect(notified).toHaveCount(1);
  await expect(notified.first().locator(':scope > div')).toContainText('order.notified');
  await expect(childrenOf(notified.first())).toHaveCount(0);
}

test.describe('Causation trace', () => {
  test.describe.configure({ mode: 'serial' });
  let account: Account;
  let chain: { eventId: string; runId: string };

  test.beforeAll(async ({ browser }) => {
    // Sign-up, email confirmation and the engine fixture (a cold tsx start) can take longer than
    // the default 30 s while the whole suite runs in parallel.
    test.setTimeout(120_000);
    const page = await newPage(browser);
    account = await createAccount(page);
    chain = emitChain(account);
    await page.context().close();
  });

  test('the event sheet and the run page show a two-flow emit chain', async ({ browser }) => {
    test.setTimeout(120_000);
    const page = await newPage(browser);
    await signIn(page, account.email);

    // Event sheet: the Causation trace tab nests the chain under the trigger event.
    await page.goto(`${account.base}/events?event=${chain.eventId}`);
    await live(page);
    const sheet = page.getByTestId('event-sheet');
    await expect(sheet.getByRole('heading', { name: 'order.placed' })).toBeVisible(SLOW);
    await sheet.getByRole('tab', { name: 'Causation trace' }).click();
    const tree = sheet.getByTestId('causation-trace');
    await expect(tree).toContainText('Every event, agent turn and run sharing correlation cor_');
    await expectEmitChain(tree);
    // The open event is marked, not linked; the others open in the sheet.
    await expect(tree.locator('[aria-current="true"]')).toHaveText('order.placed');
    await tree.getByRole('button', { name: 'order.confirmed' }).click();
    await expect(sheet.getByRole('heading', { name: 'order.confirmed' })).toBeVisible(SLOW);
    // The selected tab persists between events (prototype §4.1).
    await expect(sheet.getByRole('tab', { name: 'Causation trace' })).toHaveAttribute(
      'aria-selected',
      'true',
    );
    await expect(tree.locator('[aria-current="true"]')).toHaveText('order.confirmed');
    await expectEmitChain(tree);

    // Run links leave the sheet for the run page.
    await tree.getByRole('link', { name: 'Order intake' }).click();
    await expect(page).toHaveURL(new RegExp(`/runs/${chain.runId}$`), SLOW);

    // Run page: the same tree in the "Causation trace" card, this run marked.
    await expect(page.getByRole('heading', { level: 1, name: 'Order intake' })).toBeVisible(SLOW);
    await live(page);
    await expect(page.getByRole('heading', { level: 2, name: 'Causation trace' })).toBeVisible();
    const runTree = page.getByTestId('causation-trace');
    await expectEmitChain(runTree);
    await expect(runTree.locator('[aria-current="true"]')).toHaveText('Order intake');

    // Keyboard: the next run's link opens its page; events link to the Events page.
    const next = runTree.getByRole('link', { name: 'Order confirmation' });
    await next.focus();
    await page.keyboard.press('Enter');
    await expect(page.getByRole('heading', { level: 1, name: 'Order confirmation' })).toBeVisible(
      SLOW,
    );
    await live(page);
    const nextTree = page.getByTestId('causation-trace');
    await expect(nextTree.locator('[aria-current="true"]')).toHaveText('Order confirmation');
    await nextTree.getByRole('link', { name: 'order.notified' }).focus();
    await page.keyboard.press('Enter');
    await expect(page).toHaveURL(/\/events\?event=evt_/, SLOW);
    await expect(
      page.getByTestId('event-sheet').getByRole('heading', { name: 'order.notified' }),
    ).toBeVisible(SLOW);
    await page.context().close();
  });

  test('axe in light and dark at 1440 px and 360 px', async ({ browser }) => {
    test.setTimeout(150_000);
    const page = await newPage(browser);
    await signIn(page, account.email);
    for (const theme of ['Light', 'Dark'] as const) {
      // The account menu sits in the desktop top bar, outside the (modal) event sheet.
      await page.setViewportSize(DESKTOP);
      await page.goto(`${account.base}/runs/${chain.runId}`);
      await live(page);
      await setTheme(page, theme);
      for (const size of [DESKTOP, MOBILE]) {
        await page.setViewportSize(size);
        await page.goto(`${account.base}/runs/${chain.runId}`);
        await live(page);
        await expectEmitChain(page.getByTestId('causation-trace'));
        await expectNoAxeViolations(page);
        await page.goto(`${account.base}/events?event=${chain.eventId}`);
        await live(page);
        const sheet = page.getByTestId('event-sheet');
        await sheet.getByRole('tab', { name: 'Causation trace' }).click();
        await expectEmitChain(sheet.getByTestId('causation-trace'));
        await expectNoAxeViolations(page);
      }
    }
    await page.context().close();
  });
});
