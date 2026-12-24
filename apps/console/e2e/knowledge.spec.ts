import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import AxeBuilder from '@axe-core/playwright';
import { type Browser, expect, type Page, test } from '@playwright/test';
import { addMembership } from './db-fixtures';
import { linkFromEmail } from './mailpit';

// BUILD_PLAN T3.6: the Knowledge page (SPEC FR-50, FR-51, FR-54, prototype agents-pages.md §6,
// D-121). Add an upload of NQG fixtures (Markdown and PDF), watch it index live through the
// engine's knowledge.ingest worker with the fake embedder (WEIR_MODEL_PROVIDERS=fake), open its
// files, re-index, refuse a wrong file type, remove with the typed name, a viewer's read-only
// page, the keyboard path, and axe in light and dark at 1440 px and 360 px. Needs the dev stack:
// Postgres migrated, Mailpit, and Docker for the fixtures.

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
const SOURCE = 'Check-in and house rules';

interface Account {
  email: string;
  slug: string;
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

async function createAccount(page: Page, label: string): Promise<Account> {
  const email = `knowledge-${label}-${unique()}@nqg.example`;
  await page.goto('/sign-up');
  await hydrated(page);
  await page.getByLabel('Full name').fill('Morgan West');
  await page.getByLabel('Work email').fill(email);
  await page.getByLabel('Password', { exact: true }).fill(PASSWORD);
  await page.getByRole('checkbox', { name: 'I agree to the' }).check();
  await page.getByRole('button', { name: 'Continue' }).click();
  await page.getByLabel('Organisation name').fill(`Knowledge ${unique()}`);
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
  return { email, slug, base: `/${slug}/${ws}` };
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

const toastWith = (page: Page, text: string | RegExp) =>
  page.getByRole('region', { name: /Messages/ }).getByText(text);
const row = (page: Page, name: string) =>
  page.getByRole('row').filter({ has: page.getByRole('button', { name: new RegExp(`^${name}`) }) });

test.describe('Knowledge page', () => {
  test.describe.configure({ mode: 'serial', timeout: 180_000 });
  let page: Page;
  let account: Account;

  test.beforeAll(async ({ browser }) => {
    test.setTimeout(240_000);
    page = await newPage(browser);
    account = await createAccount(page, 'owner');
  });

  test.afterAll(async () => {
    await page?.context().close();
  });

  test('shows the empty state and refuses a file type it cannot read', async () => {
    await page.goto(`${account.base}/knowledge`);
    await live(page);
    await expect(page.getByRole('heading', { name: 'Knowledge', level: 1 })).toBeVisible();
    await expect(page.getByRole('heading', { name: 'No knowledge yet' })).toBeVisible();
    await expect(
      page.getByText(/Connect OpenAI, Azure OpenAI, Google Gemini or Mistral/),
    ).toBeVisible();

    await page.getByRole('button', { name: 'Add source' }).first().click();
    const dialog = page.getByRole('dialog', { name: 'Add a knowledge source' });
    await dialog.getByRole('button', { name: 'Add source' }).click();
    await expect(dialog.getByText('Enter a source name.')).toBeVisible();
    await expect(dialog.getByText('Choose at least one file.')).toBeVisible();
    await dialog.getByLabel('Files').setInputFiles({
      name: 'fake.pdf',
      mimeType: 'application/pdf',
      buffer: Buffer.from('hello'),
    });
    await expect(dialog.getByLabel('Source name')).toHaveValue('fake');
    await dialog.getByRole('button', { name: 'Add source' }).click();
    await expect(dialog.getByText('fake.pdf does not match its file type.')).toBeVisible(SLOW);
    await page.keyboard.press('Escape');
    await expect(dialog).toHaveCount(0);
  });

  test('adds an upload and indexes it live', async () => {
    await page.getByRole('button', { name: 'Add source' }).first().click();
    const dialog = page.getByRole('dialog', { name: 'Add a knowledge source' });
    await dialog
      .getByLabel('Files')
      .setInputFiles([fixture('Check-in policy.md'), fixture('House rules.pdf')]);
    await expect(dialog.getByLabel('Source name')).toHaveValue('Check-in policy');
    await dialog.getByLabel('Source name').fill(SOURCE);
    await dialog.getByRole('button', { name: 'Add source' }).click();
    await expect(dialog).toHaveCount(0, SLOW);
    await expect(toastWith(page, 'Source added')).toBeVisible();
    const source = row(page, SOURCE);
    await expect(source).toBeVisible();
    await expect(source.getByText('Upload · 2 documents')).toBeVisible();
    await expect(source.getByText('No agents')).toBeVisible();
    // The engine indexes with the fake embedder; progress and completion arrive live.
    await expect(source.getByText('Indexed', { exact: true })).toBeVisible(INDEXING);
    await expect(toastWith(page, 'Indexing complete')).toBeVisible(SLOW);
    await expect(toastWith(page, new RegExp(`${SOURCE}: \\d+ chunks`))).toBeVisible();

    await source.getByRole('button', { name: new RegExp(`^${SOURCE}`) }).click();
    const files = page.getByRole('list', { name: `Files in ${SOURCE}` });
    await expect(files.getByText('Check-in policy.md')).toBeVisible();
    await expect(files.getByText('House rules.pdf')).toBeVisible();
    await expect(files.getByText('Indexed', { exact: true })).toHaveCount(2);
  });

  test('re-indexes a source', async () => {
    await page.getByRole('button', { name: `Actions for ${SOURCE}` }).click();
    await page.getByRole('menuitem', { name: 'Re-index now' }).click();
    await expect(toastWith(page, 'Re-indexing')).toBeVisible();
    await expect(row(page, SOURCE).getByText('Indexed', { exact: true })).toBeVisible(INDEXING);
  });

  test('works from the keyboard', async () => {
    await page.goto(`${account.base}/knowledge`);
    await live(page);
    const add = page.getByRole('button', { name: 'Add source' });
    await add.focus();
    await page.keyboard.press('Enter');
    const dialog = page.getByRole('dialog', { name: 'Add a knowledge source' });
    await expect(dialog).toBeVisible();
    await page.keyboard.press('Escape');
    await expect(dialog).toHaveCount(0);
    await expect(add).toBeFocused();

    const toggle = page.getByRole('button', { name: new RegExp(`^${SOURCE}`) });
    await toggle.focus();
    await page.keyboard.press('Enter');
    await expect(toggle).toHaveAttribute('aria-expanded', 'true');
    const menu = page.getByRole('button', { name: `Actions for ${SOURCE}` });
    await menu.focus();
    await page.keyboard.press('Enter');
    await expect(page.getByRole('menuitem', { name: 'Re-index now' })).toBeFocused();
    await page.keyboard.press('Escape');
    await expect(menu).toBeFocused();
  });

  test('passes axe in light and dark at desktop and mobile widths', async () => {
    for (const theme of ['Light', 'Dark'] as const) {
      await page.setViewportSize(DESKTOP);
      await page.goto(`${account.base}/knowledge`);
      await live(page);
      await setTheme(page, theme);
      await page.getByRole('button', { name: new RegExp(`^${SOURCE}`) }).click();
      await expectNoAxeViolations(page);
      await page.getByRole('button', { name: 'Add source' }).click();
      await expect(page.getByRole('dialog', { name: 'Add a knowledge source' })).toBeVisible();
      await expectNoAxeViolations(page);
      await page.keyboard.press('Escape');
      await page.getByRole('button', { name: `Actions for ${SOURCE}` }).click();
      await page.getByRole('menuitem', { name: 'Remove' }).click();
      await expect(page.getByRole('dialog', { name: `Remove ${SOURCE}?` })).toBeVisible();
      await expectNoAxeViolations(page);
      await page.keyboard.press('Escape');

      await page.setViewportSize(MOBILE);
      await page.goto(`${account.base}/knowledge`);
      await live(page);
      await expectNoAxeViolations(page);
      expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(
        MOBILE.width,
      );
    }
    await page.setViewportSize(DESKTOP);
  });

  test('gives a viewer a read-only page', async ({ browser }) => {
    const viewerPage = await newPage(browser);
    const viewer = await createAccount(viewerPage, 'viewer');
    addMembership(account.slug, viewer.email, 'viewer');
    await viewerPage.goto(`${account.base}/knowledge`);
    await live(viewerPage);
    await expect(viewerPage.getByRole('button', { name: new RegExp(`^${SOURCE}`) })).toBeVisible();
    await expect(viewerPage.getByRole('button', { name: 'Add source' })).toHaveCount(0);
    // T3.7: the row menu offers a viewer only "Search this source".
    await viewerPage.getByRole('button', { name: `Actions for ${SOURCE}` }).click();
    await expect(viewerPage.getByRole('menuitem')).toHaveText(['Search this source']);
    await viewerPage.keyboard.press('Escape');
    await expect(viewerPage.getByRole('combobox', { name: 'Model' })).toHaveCount(0);
    await viewerPage.context().close();
  });

  test('removes a source with the typed name', async () => {
    await page.goto(`${account.base}/knowledge`);
    await live(page);
    await page.getByRole('button', { name: `Actions for ${SOURCE}` }).click();
    await page.getByRole('menuitem', { name: 'Remove' }).click();
    const dialog = page.getByRole('dialog', { name: `Remove ${SOURCE}?` });
    await expect(dialog.getByText('The index is deleted. This cannot be undone.')).toBeVisible();
    const confirm = dialog.getByRole('button', { name: 'Remove source' });
    await expect(confirm).toBeDisabled();
    await dialog.getByLabel(/^Type .* to confirm$/).fill(SOURCE);
    await confirm.click();
    await expect(dialog).toHaveCount(0, SLOW);
    await expect(toastWith(page, 'Source removed')).toBeVisible();
    await expect(page.getByRole('heading', { name: 'No knowledge yet' })).toBeVisible(SLOW);
  });
});
