import AxeBuilder from '@axe-core/playwright';
import { type Browser, expect, type Page, test } from '@playwright/test';
import { linkFromEmail } from './mailpit';

// BUILD_PLAN T5.5, D-154: the redesigned New flow dialog. A contract-triggered "Human in the
// loop" flow created with Ctrl+Enter lands in the builder with its steps; a schedule shows its
// cron and next runs, refuses a bad custom cron and creates the trigger; axe in light and dark at
// 1440 px and 360 px. Needs the dev stack and Docker.

const PASSWORD = 'correct horse battery staple';
const SLOW = { timeout: 30_000 };
const DESKTOP = { width: 1440, height: 900 };
const MOBILE = { width: 360, height: 780 };
const OVERVIEW = /\/([a-z0-9-]+)\/(ws_[0-9a-z]{26})\/overview$/;
const BUILDER = /\/flows\/(flw_[0-9a-z]{26})$/;
const CONTRACT = 'guest.checkin.early_request';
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
  const email = `new-flow-${unique()}@nqg.example`;
  await page.goto('/sign-up');
  await hydrated(page);
  await page.getByLabel('Full name').fill('Morgan West');
  await page.getByLabel('Work email').fill(email);
  await page.getByLabel('Password', { exact: true }).fill(PASSWORD);
  await page.getByRole('checkbox', { name: 'I agree to the' }).check();
  await page.getByRole('button', { name: 'Continue' }).click();
  await page.getByLabel('Organisation name').fill(`Dialog ${unique()}`);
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
  const [, slug = '', workspaceId = ''] = OVERVIEW.exec(new URL(page.url()).pathname) ?? [];
  return `/${slug}/${workspaceId}`;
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

async function openDialog(page: Page, base: string) {
  if (!page.url().endsWith(`${base}/flows`)) {
    await page.goto(`${base}/flows`);
    await hydrated(page);
  }
  await page.getByRole('button', { name: 'New flow', exact: true }).first().click();
  const dialog = page.getByRole('dialog', { name: 'New flow' });
  await expect(dialog).toBeVisible();
  return dialog;
}

const step = (page: Page, name: string) => page.getByRole('button', { name, exact: true });

test.describe('New flow dialog', () => {
  test.describe.configure({ mode: 'serial', timeout: 240_000 });
  let page: Page;
  let base: string;

  test.beforeAll(async ({ browser }) => {
    test.setTimeout(180_000);
    page = await newPage(browser);
    base = await createAccount(page);
    // One contract, so the dialog opens on "Contract call".
    await page.goto(`${base}/contracts`);
    await hydrated(page);
    await page.getByRole('button', { name: 'New contract' }).first().click();
    const contract = page.getByRole('dialog', { name: 'New contract' });
    await contract.getByLabel('Name', { exact: true }).fill(CONTRACT);
    await contract.getByLabel('Title').fill('Early check-in request');
    await contract.getByRole('button', { name: 'Create contract' }).click();
    await expect(page).toHaveURL(/\/contracts\/ctr_/, SLOW);
  });

  test.afterAll(async () => {
    await page?.context().close();
  });

  test('creates a contract-triggered Human in the loop flow and opens the builder', async () => {
    const dialog = await openDialog(page, base);
    await expect(dialog.getByRole('radio', { name: /^Contract call/ })).toBeChecked();
    await dialog.getByRole('radio', { name: new RegExp(CONTRACT.replaceAll('.', '\\.')) }).click();
    // The name follows the trigger.
    await expect(dialog.getByLabel('Name', { exact: true })).toHaveValue('Early check-in request');
    await dialog.getByRole('radio', { name: /^Human in the loop/ }).click();
    const preview = dialog.getByRole('complementary', { name: 'Preview' });
    await expect(preview.getByText('Manager approval')).toBeVisible();
    await expect(
      preview.getByText(`Runs when an agent or the API calls ${CONTRACT}.`),
    ).toBeVisible();
    await expect(
      preview.getByText('Starts as a draft. Nothing runs until you publish.'),
    ).toBeVisible();
    await dialog.getByLabel('Description').fill('Early check-ins need a manager');

    await page.keyboard.press('ControlOrMeta+Enter');
    await expect(page).toHaveURL(BUILDER, SLOW);
    await hydrated(page);
    await expect(step(page, 'Human approval: Manager approval')).toBeVisible(SLOW);
    await expect(step(page, 'Send message: Send a message')).toBeVisible();
  });

  test('shows a schedule’s cron and next runs, and refuses a bad custom cron', async () => {
    const dialog = await openDialog(page, base);
    await dialog.getByRole('radio', { name: /^Schedule/ }).click();
    await expect(dialog.getByRole('radio', { name: 'Every day' })).toBeChecked();
    await expect(dialog.getByText('0 7 * * *', { exact: true })).toBeVisible();
    await expect(dialog.getByText(/^Next runs:/)).toBeVisible();
    await expect(dialog.getByLabel('Name', { exact: true })).toHaveValue('Daily digest');

    await dialog.getByRole('radio', { name: 'Custom cron' }).click();
    await dialog.getByLabel('Cron expression').fill('0 7 *');
    await dialog.getByRole('button', { name: 'Create and open' }).click();
    await expect(dialog.getByText('The cron expression needs 5 fields.')).toBeVisible();

    await dialog.getByRole('radio', { name: 'Weekdays' }).click();
    await dialog.getByLabel('Time').fill('08:30');
    await expect(dialog.getByText('30 8 * * 1-5', { exact: true })).toBeVisible();
    await expect(dialog.locator('p', { hasText: 'Next runs:' })).toContainText('08:30');
    await expect(dialog.getByText(/^Runs every weekday at 08:30 /)).toBeVisible();
    await expect(dialog.getByLabel('Name', { exact: true })).toHaveValue('Weekday digest');
    await dialog.getByRole('button', { name: 'Create and open' }).click();
    await expect(page).toHaveURL(BUILDER, SLOW);
    await hydrated(page);
    await expect(step(page, 'Trigger: Schedule: 30 8 * * 1-5')).toBeVisible(SLOW);
  });

  test('passes axe in light and dark at 1440 px and 360 px', async () => {
    for (const theme of ['Light', 'Dark'] as const) {
      await page.setViewportSize(DESKTOP);
      await page.goto(`${base}/flows`);
      await hydrated(page);
      await setTheme(page, theme);
      for (const viewport of [DESKTOP, MOBILE]) {
        await page.setViewportSize(viewport);
        const dialog = await openDialog(page, base);
        await expectNoAxeViolations(page);
        await dialog.getByRole('radio', { name: /^Schedule/ }).click();
        await expect(dialog.getByText(/^Next runs:/)).toBeVisible();
        await expectNoAxeViolations(page);
        await page.keyboard.press('Escape');
        await expect(dialog).toHaveCount(0);
      }
    }
    await page.setViewportSize(DESKTOP);
    await setTheme(page, 'Light');
  });
});
