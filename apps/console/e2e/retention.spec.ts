import AxeBuilder from '@axe-core/playwright';
import { type Browser, expect, type Page, test } from '@playwright/test';
import { linkFromEmail } from './mailpit';

// BUILD_PLAN T6.3: the Retention tab of the Audit ledger (FR-96, prototype gov-pages §1.6, D-151).
// An owner opens the tab, an out-of-range value is refused, a shorter period asks for confirmation
// and saving writes `retention.updated`. Keyboard only for the form; axe in light and dark at
// 1440 px and 360 px. Needs the dev stack: Postgres migrated, Mailpit (see live.spec.ts).

const PASSWORD = 'correct horse battery staple';
const SLOW = { timeout: 20_000 };
const DESKTOP = { width: 1440, height: 900 };
const MOBILE = { width: 360, height: 780 };
const OVERVIEW = /\/([a-z0-9-]+)\/(ws_[0-9a-z]{26})\/overview$/;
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

async function createAccount(page: Page) {
  const email = `retention-${unique()}@nqg.example`;
  await page.goto('/sign-up');
  await hydrated(page);
  await page.getByLabel('Full name').fill('Morgan West');
  await page.getByLabel('Work email').fill(email);
  await page.getByLabel('Password', { exact: true }).fill(PASSWORD);
  await page.getByRole('checkbox', { name: 'I agree to the' }).check();
  await page.getByRole('button', { name: 'Continue' }).click();
  await page.getByLabel('Organisation name').fill(`Retention ${unique()}`);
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

test.describe('retention', () => {
  test.describe.configure({ mode: 'serial', timeout: 120_000 });

  let page: Page;
  let base: string;

  test.beforeAll(async ({ browser }) => {
    test.setTimeout(180_000);
    page = await newPage(browser);
    base = await createAccount(page);
  });

  test.afterAll(async () => {
    await page?.context().close();
  });

  test('saves retention by keyboard with a confirmation and passes axe in both themes and widths', async () => {
    await page.goto(`${base}/ledger`);
    await hydrated(page);
    await page.getByRole('tab', { name: 'Retention' }).click();
    await expect(page).toHaveURL(/tab=retention/);
    await expect(page.getByRole('heading', { name: 'Retention' })).toBeVisible();
    const payloads = page.getByRole('spinbutton', { name: 'Event and run payloads (days)' });
    await expect(payloads).toHaveValue('400');
    await expect(
      page.getByRole('spinbutton', { name: 'Conversation transcripts (days)' }),
    ).toHaveValue('90');
    await expect(page.getByRole('combobox', { name: 'Ledger entries' })).toContainText('6 years');
    await expect(page.getByRole('switch', { name: 'Legal hold' })).not.toBeChecked();

    for (const theme of ['Light', 'Dark'] as const) {
      // The account menu is in the top bar at desktop width.
      await page.setViewportSize(DESKTOP);
      await setTheme(page, theme);
      for (const viewport of [DESKTOP, MOBILE]) {
        await page.setViewportSize(viewport);
        await expectNoAxeViolations(page);
      }
    }
    await page.setViewportSize(DESKTOP);

    // Keyboard only: out of range is refused with the field error.
    await payloads.focus();
    await page.keyboard.press('ControlOrMeta+a');
    await page.keyboard.type('3');
    await page.keyboard.press('Enter');
    await expect(page.getByText('Check the values')).toBeVisible();
    await expect(page.getByText('Enter 7 to 3650 days')).toBeVisible();

    // A shorter period asks for a typed confirmation and states the consequence (D-156).
    await payloads.focus();
    await page.keyboard.press('ControlOrMeta+a');
    await page.keyboard.type('30');
    await page.keyboard.press('Enter');
    const dialog = page.getByRole('dialog', { name: 'Redact data sooner?' });
    await expect(dialog).toContainText('event and run payloads older than 30 days');
    await expectNoAxeViolations(page);
    const typed = dialog.getByRole('textbox', { name: 'Type REDACT to confirm' });
    await typed.focus();
    await page.keyboard.press('Enter');
    await expect(dialog.getByText('Type REDACT to confirm', { exact: true }).last()).toBeVisible();
    await page.keyboard.type('REDACT');
    await page.keyboard.press('Enter');
    await expect(page.getByText('Retention saved')).toBeVisible(SLOW);
    await expect(dialog).toHaveCount(0);

    // Legal hold on: no confirmation, recorded on the ledger.
    await expect(page.getByText('Retention saved')).toHaveCount(0, SLOW);
    await page.getByRole('switch', { name: 'Legal hold' }).focus();
    await page.keyboard.press('Space');
    await expect(page.getByRole('switch', { name: 'Legal hold' })).toBeChecked();
    await page.getByRole('button', { name: 'Save retention' }).click();
    await expect(page.getByText('Retention saved')).toBeVisible(SLOW);

    // The saved values are what the tab shows after a reload.
    await page.goto(`${base}/ledger?tab=retention`);
    await expect(page.getByRole('switch', { name: 'Legal hold' })).toBeChecked(SLOW);
    await expect(payloads).toHaveValue('30');

    await page.goto(`${base}/ledger`);
    await expect(
      page.getByRole('table', { name: 'Ledger entries' }).getByText('Retention updated'),
    ).toHaveCount(2, SLOW);
  });
});
