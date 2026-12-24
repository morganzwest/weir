import { execFileSync } from 'node:child_process';
import { readFile } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import AxeBuilder from '@axe-core/playwright';
import { type Browser, expect, type Page, test } from '@playwright/test';
import { linkFromEmail } from './mailpit';

// BUILD_PLAN T6.2: the Data subject requests tab of the Audit ledger (FR-95, D-148). A guest's
// event sent through the API is found by email, exported as JSON and redacted behind the typed
// REDACT confirmation; Verify integrity then passes and the subject is no longer found. Keyboard
// only for the search and the dialog; axe in light and dark at 1440 px and 360 px. Needs the dev
// stack: Postgres migrated, Mailpit (see live.spec.ts).

const PASSWORD = 'correct horse battery staple';
const SLOW = { timeout: 20_000 };
const DESKTOP = { width: 1440, height: 900 };
const MOBILE = { width: 360, height: 780 };
const OVERVIEW = /\/([a-z0-9-]+)\/(ws_[0-9a-z]{26})\/overview$/;
const API_URL = process.env.WEB_E2E_API_URL ?? 'http://127.0.0.1:3101';
const coreDir = fileURLToPath(new URL('../../../packages/core', import.meta.url));
const unique = () => `${Date.now().toString(36)}${Math.random().toString(36).slice(2, 6)}`;
const octet = () => Math.floor(Math.random() * 254) + 1;
const GUEST = {
  guestName: 'Amelia Hart',
  email: `amelia.${unique()}@guest.example`,
  reservationId: 'AA-24811',
  message: 'Could I check in at noon?',
};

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
    acceptDownloads: true,
    extraHTTPHeaders: { 'x-forwarded-for': `10.${octet()}.${octet()}.${octet()}` },
  });
  return context.newPage();
}

async function createAccount(page: Page) {
  const email = `dsar-${unique()}@nqg.example`;
  await page.goto('/sign-up');
  await hydrated(page);
  await page.getByLabel('Full name').fill('Morgan West');
  await page.getByLabel('Work email').fill(email);
  await page.getByLabel('Password', { exact: true }).fill(PASSWORD);
  await page.getByRole('checkbox', { name: 'I agree to the' }).check();
  await page.getByRole('button', { name: 'Continue' }).click();
  await page.getByLabel('Organisation name').fill(`Privacy ${unique()}`);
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
  return { email, base: `/${slug}/${ws}` };
}

/** Creates an events:write key with the temporary admin script (D-86) and returns the secret. */
function createKey(email: string): string {
  const output = execFileSync(
    'pnpm',
    ['run', 'key:create', '--', '--email', email, '--name', 'DSAR-E2E', '--scopes', 'events:write'],
    {
      cwd: coreDir,
      encoding: 'utf8',
      shell: process.platform === 'win32',
      env: {
        ...process.env,
        DATABASE_URL:
          process.env.DATABASE_URL ?? 'postgres://weir_app:weir_app@localhost:5432/weir',
      },
    },
  );
  const secret = output.split(/\r?\n/).find((line) => /^cdt_[0-9a-z]{40}$/.test(line.trim()));
  if (!secret) throw new Error('key:create printed no secret');
  return secret.trim();
}

async function sendEvent(secret: string, data: Record<string, string>) {
  const response = await fetch(`${API_URL}/v1/events`, {
    method: 'POST',
    headers: {
      authorization: `Bearer ${secret}`,
      'content-type': 'application/json',
      'idempotency-key': `dsar-${unique()}`,
    },
    body: JSON.stringify({ name: 'guest.checkin.early_request', data }),
  });
  expect(response.status).toBeLessThan(500);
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

const searchBox = (page: Page) =>
  page.getByRole('textbox', { name: 'Name, email, phone or reservation reference' });

test.describe('data subject requests', () => {
  test.describe.configure({ mode: 'serial', timeout: 120_000 });

  let page: Page;
  let base: string;

  test.beforeAll(async ({ browser }) => {
    test.setTimeout(240_000);
    page = await newPage(browser);
    const account = await createAccount(page);
    base = account.base;
    const secret = createKey(account.email);
    await sendEvent(secret, GUEST);
    await sendEvent(secret, { guestName: 'Jane Smith', reservationId: 'AA-26001' });
  });

  test.afterAll(async () => {
    await page?.context().close();
  });

  test('finds a subject by keyboard, exports it and passes axe in both themes and widths', async () => {
    await page.goto(`${base}/ledger`);
    await hydrated(page);
    await page.getByRole('tab', { name: 'Data subject requests' }).click();
    await expect(page).toHaveURL(/tab=dsar/);
    await expect(page.getByRole('heading', { name: 'Find a data subject' })).toBeVisible();

    // Keyboard only: focus the box, type and press Enter. Too short a key is refused.
    await searchBox(page).focus();
    await page.keyboard.type('am');
    await page.keyboard.press('Enter');
    await expect(page.getByText('Type at least 3 characters')).toBeVisible();
    await searchBox(page).fill('');
    await page.keyboard.type(GUEST.email.toUpperCase());
    await page.keyboard.press('Enter');
    const results = page.getByRole('region', { name: 'Search results' });
    await expect(results.getByText('Events')).toBeVisible(SLOW);
    await expect(results.getByText('Most recent mentions')).toBeVisible();
    await expect(
      results.getByRole('link', { name: 'Open guest.checkin.early_request' }),
    ).toHaveCount(1);

    const [download] = await Promise.all([
      page.waitForEvent('download'),
      results.getByRole('button', { name: 'Export subject data' }).click(),
    ]);
    const file = JSON.parse(await readFile((await download.path()) ?? '', 'utf8')) as {
      events: { data: Record<string, string> }[];
      ledger: unknown[];
    };
    expect(file.events).toHaveLength(1);
    expect(file.events[0]?.data.guestName).toBe('Amelia Hart');
    expect(file.ledger.length).toBeGreaterThan(0);

    for (const theme of ['Light', 'Dark'] as const) {
      await page.setViewportSize(DESKTOP);
      await setTheme(page, theme);
      for (const viewport of [DESKTOP, MOBILE]) {
        await page.setViewportSize(viewport);
        await expectNoAxeViolations(page);
      }
    }
    await page.setViewportSize(DESKTOP);
    await setTheme(page, 'Light');
  });

  test('redacts behind REDACT, then the chain verifies and the subject is gone', async () => {
    const results = page.getByRole('region', { name: 'Search results' });
    await results.getByRole('button', { name: 'Redact personal data' }).click();
    const dialog = page.getByRole('dialog', { name: 'Redact personal data?' });
    await expect(dialog).toContainText('from 1 event,');
    await expect(dialog).toContainText('This cannot be undone.');
    await expectNoAxeViolations(page);

    const confirm = dialog.getByRole('textbox', { name: 'Type REDACT to confirm' });
    await confirm.fill('redact');
    await dialog.getByRole('button', { name: 'Redact permanently' }).click();
    await expect(confirm).toHaveAttribute('aria-invalid', 'true');
    await expect(confirm).toBeFocused();
    await expect(dialog).toBeVisible();

    await confirm.fill('REDACT');
    await page.keyboard.press('Enter');
    await expect(dialog).toHaveCount(0, SLOW);
    const toast = page.getByText('Personal data redacted');
    await expect(toast).toBeVisible();
    await page.getByRole('button', { name: 'Verify', exact: true }).click();
    await expect(page.getByTestId('ledger-verify-result')).toContainText('Chain intact', SLOW);

    await searchBox(page).fill('amelia hart');
    await searchBox(page).press('Enter');
    await expect(
      page.getByText('No personal data found for “amelia hart” in this workspace.'),
    ).toBeVisible(SLOW);
    await searchBox(page).fill('AA-26001');
    await searchBox(page).press('Enter');
    await expect(
      page.getByRole('region', { name: 'Search results' }).getByText('Events'),
    ).toBeVisible(SLOW);

    await page.getByRole('tab', { name: 'Entries' }).click();
    await expect(page.getByRole('table', { name: 'Ledger entries' })).toContainText(
      'dsar.redaction',
      SLOW,
    );
  });
});
