import AxeBuilder from '@axe-core/playwright';
import { type Browser, expect, type Page, test } from '@playwright/test';
import { linkFromEmail } from './mailpit';

// BUILD_PLAN T7.6: Developers > API keys and HTTP API (FR-110, FR-112, D-41, D-86, D-161). An
// owner creates a key with the keyboard, copies the secret shown once, uses it against the real
// api (POST /v1/events, GET /v1/runs), revokes it, and the api then answers 401; the HTTP API tab
// shows the examples and the OpenAPI document is served. axe in light and dark at 1440 px and
// 360 px. Needs the dev stack: Postgres migrated, Mailpit (see live.spec.ts).

const PASSWORD = 'correct horse battery staple';
const SLOW = { timeout: 20_000 };
const DESKTOP = { width: 1440, height: 900 };
const MOBILE = { width: 360, height: 780 };
const OVERVIEW = /\/([a-z0-9-]+)\/(ws_[0-9a-z]{26})\/overview$/;
const API_URL = process.env.WEB_E2E_API_URL ?? 'http://127.0.0.1:3101';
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
  const email = `developers-${unique()}@nqg.example`;
  await page.goto('/sign-up');
  await hydrated(page);
  await page.getByLabel('Full name').fill('Morgan West');
  await page.getByLabel('Work email').fill(email);
  await page.getByLabel('Password', { exact: true }).fill(PASSWORD);
  await page.getByRole('checkbox', { name: 'I agree to the' }).check();
  await page.getByRole('button', { name: 'Continue' }).click();
  await page.getByLabel('Organisation name').fill(`Developers ${unique()}`);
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
  return { base: `/${slug}/${ws}` };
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

const keysTable = (page: Page) => page.getByRole('table', { name: 'API keys' });

test.describe('developers: API keys and HTTP API', () => {
  test.describe.configure({ mode: 'serial', timeout: 120_000 });

  let page: Page;
  let base: string;
  let secret: string;

  test.beforeAll(async ({ browser }) => {
    page = await newPage(browser);
    ({ base } = await createAccount(page));
  });

  test.afterAll(async () => {
    await page.context().close();
  });

  test('creates a key with the keyboard and shows the secret once', async () => {
    await page.goto(`${base}/developers`);
    await expect(page).toHaveURL(/\/developers\/api-keys$/, SLOW);
    await hydrated(page);
    await expect(page.getByRole('heading', { name: 'No API keys' })).toBeVisible();

    await page.getByRole('button', { name: 'Create key' }).focus();
    await page.keyboard.press('Enter');
    const dialog = page.getByRole('dialog', { name: 'Create API key' });
    await expect(dialog).toBeVisible();
    // Errors are shown inline, from the prototype's copy.
    await dialog.getByRole('button', { name: 'Create key' }).click();
    await expect(dialog.getByText('Name the key so you know where it is used.')).toBeVisible();

    await dialog.getByLabel('Name').focus();
    await page.keyboard.type('PMS integration');
    await dialog.getByRole('checkbox', { name: /runs:read/ }).focus();
    await page.keyboard.press('Space');
    await dialog.getByRole('checkbox', { name: /contracts:call/ }).focus();
    await page.keyboard.press('Space');
    await expect(dialog.getByRole('radio', { name: 'All active contracts' })).toBeChecked();
    await expectNoAxeViolations(page);
    await dialog.getByLabel('Name').focus();
    await page.keyboard.press('Enter');

    const shown = page.getByRole('dialog', { name: 'Copy your key now' });
    await expect(shown).toBeVisible(SLOW);
    secret = await shown.getByRole('textbox', { name: 'API key' }).inputValue();
    expect(secret).toMatch(/^cdt_[0-9a-z]{40}$/);
    await shown.getByRole('button', { name: 'I’ve stored it' }).click();
    await expect(shown).toHaveCount(0);

    const row = keysTable(page).getByRole('row', { name: /PMS integration/ });
    await expect(row).toContainText(`${secret.slice(0, 12)}…`);
    await expect(row).toContainText('Created');
    await expect(row).toContainText('by Morgan West');
    await expect(row).toContainText('Contracts: all active');
    await expect(row).toContainText('Never');
    await expect(row).toContainText('Active');
    // The secret is never on the page again.
    await expect(page.getByText(secret)).toHaveCount(0);
  });

  test('the key works against the api and the OpenAPI document is served', async () => {
    const sent = await fetch(`${API_URL}/v1/events`, {
      method: 'POST',
      headers: { authorization: `Bearer ${secret}`, 'content-type': 'application/json' },
      body: JSON.stringify({ name: 'pms.booking.created', data: { reservationId: 'AA-1' } }),
    });
    expect(sent.status).toBe(202);
    const runs = await fetch(`${API_URL}/v1/runs?limit=5`, {
      headers: { authorization: `Bearer ${secret}` },
    });
    expect(runs.status).toBe(200);
    expect(await runs.json()).toMatchObject({ items: [], nextCursor: null });
    const ledger = await fetch(`${API_URL}/v1/ledger`, {
      headers: { authorization: `Bearer ${secret}` },
    });
    expect(ledger.status).toBe(403);
    expect(ledger.headers.get('content-type')).toContain('application/problem+json');
    const doc = await fetch(`${API_URL}/v1/openapi.json`);
    expect(doc.status).toBe(200);
    expect(await doc.json()).toMatchObject({ openapi: '3.1.0' });
  });

  test('revokes the key after a confirmation and the api refuses it', async () => {
    await page.reload();
    await hydrated(page);
    const row = keysTable(page).getByRole('row', { name: /PMS integration/ });
    await row.getByRole('button', { name: 'Revoke PMS integration' }).click();
    const confirm = page.getByRole('dialog', { name: 'Revoke “PMS integration”?' });
    await expect(confirm).toContainText(
      'Requests using this key fail immediately with 401. This cannot be undone.',
    );
    await confirm.getByRole('button', { name: 'Revoke key' }).click();
    await expect(confirm).toHaveCount(0, SLOW);
    await expect(row).toContainText('Revoked', SLOW);
    await expect(row.getByRole('button', { name: 'Revoke PMS integration' })).toHaveCount(0);

    const refused = await fetch(`${API_URL}/v1/runs`, {
      headers: { authorization: `Bearer ${secret}` },
    });
    expect(refused.status).toBe(401);
    expect(await refused.json()).toMatchObject({
      detail: 'This API key has been revoked. Create a new key in Developers > API keys.',
    });
  });

  test('shows the HTTP API on the API and SDK page (D-338)', async () => {
    await page.getByRole('link', { name: 'API and SDK' }).click();
    await expect(page).toHaveURL(/\/developers\/api$/, SLOW);
    await expect(page.getByRole('link', { name: 'HTTP API' })).toHaveAttribute(
      'aria-current',
      'page',
    );
    await expect(page.getByRole('region', { name: 'Send an event request' })).toContainText(
      '/v1/events',
    );
    await expect(page.getByText('/v1/approvals/{id}')).toBeVisible();
    await expect(page.getByRole('link', { name: 'OpenAPI document' })).toHaveAttribute(
      'href',
      /\/v1\/openapi\.json$/,
    );
  });

  test('has no axe violations in light and dark at 1440 px and 360 px', async () => {
    for (const theme of ['Light', 'Dark'] as const) {
      await page.setViewportSize(DESKTOP);
      await setTheme(page, theme);
      for (const tab of ['api-keys', 'http-api']) {
        await page.goto(`${base}/developers/${tab}`);
        await hydrated(page);
        for (const viewport of [DESKTOP, MOBILE]) {
          await page.setViewportSize(viewport);
          await expectNoAxeViolations(page);
          // Nothing overflows the page at 360 px.
          const overflow = await page.evaluate(
            () => document.documentElement.scrollWidth - document.documentElement.clientWidth,
          );
          expect(overflow).toBeLessThanOrEqual(0);
        }
      }
    }
    await page.setViewportSize(DESKTOP);
    await setTheme(page, 'Light');
  });
});
