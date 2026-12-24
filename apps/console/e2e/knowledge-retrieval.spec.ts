import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import AxeBuilder from '@axe-core/playwright';
import { type Browser, expect, type Page, test } from '@playwright/test';
import { linkFromEmail } from './mailpit';

// BUILD_PLAN T3.7: the Knowledge page's Test retrieval card (SPEC FR-52, FR-53, prototype
// agents-pages.md §6, D-122). Two NQG fixture sources indexed by the engine with the fake
// embedder (WEIR_MODEL_PROVIDERS=fake); the default question retrieves the early check-in
// clause first over every source; "Search this source" scopes and focuses; an empty question is
// refused; the keyboard path; axe in light and dark at 1440 px and 360 px with results shown.
// Needs the dev stack: Postgres migrated, Mailpit, and Docker for the fixtures.

const PASSWORD = 'correct horse battery staple';
const SLOW = { timeout: 30_000 };
const INDEXING = { timeout: 90_000 };
const DESKTOP = { width: 1440, height: 900 };
const MOBILE = { width: 360, height: 780 };
const OVERVIEW = /\/([a-z0-9-]+)\/(ws_[0-9a-z]{26})\/overview$/;
const fixtures = fileURLToPath(
  new URL('../../../packages/knowledge/fixtures/nqg/', import.meta.url),
);
const fixture = (name: string) => ({
  name,
  mimeType: name.endsWith('.pdf') ? 'application/pdf' : 'text/markdown',
  buffer: readFileSync(`${fixtures}${name}`),
});
const unique = () => `${Date.now().toString(36)}${Math.random().toString(36).slice(2, 6)}`;
const octet = () => Math.floor(Math.random() * 254) + 1;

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

async function createAccount(page: Page): Promise<string> {
  const email = `retrieval-${unique()}@nqg.example`;
  await page.goto('/sign-up');
  await hydrated(page);
  await page.getByLabel('Full name').fill('Morgan West');
  await page.getByLabel('Work email').fill(email);
  await page.getByLabel('Password', { exact: true }).fill(PASSWORD);
  await page.getByRole('checkbox', { name: 'I agree to the' }).check();
  await page.getByRole('button', { name: 'Continue' }).click();
  await page.getByLabel('Organisation name').fill(`Retrieval ${unique()}`);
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
  return `/${slug}/${ws}`;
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

const row = (page: Page, name: string) =>
  page.getByRole('row').filter({ has: page.getByRole('button', { name: new RegExp(`^${name}`) }) });

async function addSource(page: Page, name: string, file: string) {
  await page.getByRole('button', { name: 'Add source' }).first().click();
  const dialog = page.getByRole('dialog', { name: 'Add a knowledge source' });
  await dialog.getByLabel('Files').setInputFiles([fixture(file)]);
  await dialog.getByLabel('Source name').fill(name);
  await dialog.getByRole('button', { name: 'Add source' }).click();
  await expect(dialog).toHaveCount(0, SLOW);
}

const card = (page: Page) =>
  page
    .getByRole('complementary', { name: 'Knowledge settings' })
    .locator('[data-slot="card"]')
    .first();
const results = (page: Page) => page.getByRole('list', { name: /chunks? by relevance/ });

test.describe('Test retrieval', () => {
  test.describe.configure({ mode: 'serial', timeout: 180_000 });
  let page: Page;
  let base: string;

  test.beforeAll(async ({ browser }) => {
    test.setTimeout(300_000);
    page = await newPage(browser);
    base = await createAccount(page);
    await page.goto(`${base}/knowledge`);
    await live(page);
    await addSource(page, 'Check-in policy', 'Check-in policy.md');
    await addSource(page, 'House rules', 'House rules.pdf');
    for (const name of ['Check-in policy', 'House rules']) {
      await expect(row(page, name).getByText('Indexed', { exact: true })).toBeVisible(INDEXING);
    }
  });

  test.afterAll(async () => {
    await page?.context().close();
  });

  test('retrieves the early check-in clause first over every source', async () => {
    const testCard = card(page);
    await expect(testCard.getByRole('heading', { name: 'Test retrieval' })).toBeVisible();
    await expect(testCard.getByText('See exactly which chunks an agent would get')).toBeVisible();
    await expect(testCard.getByLabel('Question')).toHaveValue('Can I check in early?');
    await expect(testCard.getByRole('combobox', { name: 'Search in' })).toHaveText(
      'All sources in workspace',
    );
    await testCard.getByRole('button', { name: 'Retrieve' }).click();
    await expect(testCard.getByRole('heading', { name: 'Top 4 chunks by relevance' })).toBeVisible(
      SLOW,
    );
    const items = results(page).getByRole('listitem');
    await expect(items).toHaveCount(4);
    await expect(items.first()).toContainText('Check-in policy §2.1');
    await expect(items.first()).toContainText('Early check-in from 12:00 is free');
    await expect(items.first().getByLabel(/^Relevance \d\.\d\d$/)).toBeVisible();
  });

  test('scopes to one source from the row menu and refuses an empty question', async () => {
    await page.getByRole('button', { name: 'Actions for House rules' }).click();
    await page.getByRole('menuitem', { name: 'Search this source' }).click();
    const testCard = card(page);
    await expect(testCard.getByRole('combobox', { name: 'Search in' })).toHaveText('House rules');
    const question = testCard.getByLabel('Question');
    await expect(question).toBeFocused();
    await question.fill('Is smoking allowed on the balcony?');
    await page.keyboard.press('Enter');
    const items = results(page).getByRole('listitem');
    await expect(items.first()).toContainText('House rules §3', SLOW);
    for (const item of await items.all()) await expect(item).toContainText('House rules');

    await question.fill('   ');
    await testCard.getByRole('button', { name: 'Retrieve' }).click();
    await expect(testCard.getByText('Type a question first')).toBeVisible();
    await expect(question).toHaveAttribute('aria-invalid', 'true');
  });

  test('remembers the question and works from the keyboard', async () => {
    const testCard = card(page);
    await testCard.getByLabel('Question').fill('What are the quiet hours?');
    await testCard.getByRole('button', { name: 'Retrieve' }).click();
    await expect(results(page).getByRole('listitem').first()).toContainText('House rules §1', SLOW);
    await page.reload();
    await live(page);
    const question = card(page).getByLabel('Question');
    await expect(question).toHaveValue('What are the quiet hours?');

    await question.focus();
    await page.keyboard.press('Tab');
    await expect(card(page).getByRole('combobox', { name: 'Search in' })).toBeFocused();
    await page.keyboard.press('Tab');
    await expect(card(page).getByRole('button', { name: 'Retrieve' })).toBeFocused();
    await page.keyboard.press('Enter');
    await expect(results(page).getByRole('listitem').first()).toContainText('House rules §1', SLOW);
  });

  test('passes axe in light and dark at desktop and mobile widths with results', async () => {
    for (const theme of ['Light', 'Dark'] as const) {
      // The account menu is in the desktop sidebar; the theme then holds at every width.
      await page.setViewportSize(DESKTOP);
      await page.goto(`${base}/knowledge`);
      await live(page);
      await setTheme(page, theme);
      for (const size of [DESKTOP, MOBILE]) {
        await page.setViewportSize(size);
        await page.goto(`${base}/knowledge`);
        await live(page);
        await card(page).getByLabel('Question').fill('Can I check in early?');
        await card(page).getByRole('button', { name: 'Retrieve' }).click();
        await expect(results(page).getByRole('listitem')).toHaveCount(4, SLOW);
        await expectNoAxeViolations(page);
        expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(
          size.width,
        );
      }
    }
    await page.setViewportSize(DESKTOP);
  });
});
