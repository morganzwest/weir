import { createHmac } from 'node:crypto';
import AxeBuilder from '@axe-core/playwright';
import { type Browser, expect, type Page, test } from '@playwright/test';
import { linkFromEmail } from './mailpit';

// BUILD_PLAN T7.7: Developers > Webhooks (FR-113, D-13, D-40, D-165). An owner adds an endpoint
// with the keyboard, copies the signing secret shown once, signs a real delivery to the api (202,
// then the same signed request again: 200 with the first event; a stale timestamp: 401), sends a
// console test delivery, sees the received counter and the recent deliveries, rotates the secret
// (the old one gets 401, the new one 202), disables and deletes it. axe in light and dark at
// 1440 px and 360 px. Needs the dev stack: Postgres migrated, Mailpit (see live.spec.ts).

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
  const email = `webhooks-${unique()}@nqg.example`;
  await page.goto('/sign-up');
  await hydrated(page);
  await page.getByLabel('Full name').fill('Morgan West');
  await page.getByLabel('Work email').fill(email);
  await page.getByLabel('Password', { exact: true }).fill(PASSWORD);
  await page.getByRole('checkbox', { name: 'I agree to the' }).check();
  await page.getByRole('button', { name: 'Continue' }).click();
  await page.getByLabel('Organisation name').fill(`Webhooks ${unique()}`);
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
  return { base: `/${slug}/${ws}`, workspaceId: ws };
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

/** Posts `body` signed as FR-113 says: HMAC-SHA256 over `{t}.{body}`. */
function send(workspaceId: string, slug: string, secret: string, body: string, t?: number) {
  const ts = t ?? Math.floor(Date.now() / 1000);
  const v1 = createHmac('sha256', secret).update(`${ts}.${body}`).digest('hex');
  return fetch(`${API_URL}/v1/hooks/${workspaceId}/${slug}`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', 'weir-signature': `t=${ts},v1=${v1}` },
    body,
  });
}

const table = (page: Page) => page.getByRole('table', { name: 'Inbound webhooks' });
const row = (page: Page) => table(page).getByRole('row', { name: /PMS bookings/ });

test.describe('developers: inbound webhooks', () => {
  test.describe.configure({ mode: 'serial', timeout: 120_000 });

  let page: Page;
  let base: string;
  let workspaceId: string;
  let secret: string;

  test.beforeAll(async ({ browser }) => {
    test.setTimeout(120_000);
    page = await newPage(browser);
    ({ base, workspaceId } = await createAccount(page));
  });

  test.afterAll(async () => {
    await page.context().close();
  });

  test('adds an endpoint with the keyboard and shows the secret once', async () => {
    await page.goto(`${base}/developers/webhooks`);
    await hydrated(page);
    await expect(page.getByRole('heading', { name: 'No inbound webhooks' })).toBeVisible();

    await page.getByRole('button', { name: 'Add endpoint' }).focus();
    await page.keyboard.press('Enter');
    const dialog = page.getByRole('dialog', { name: 'Add inbound webhook' });
    await expect(dialog).toBeVisible();
    await dialog.getByRole('button', { name: 'Create endpoint' }).click();
    await expect(dialog.getByText('Add a name.')).toBeVisible();
    await expect(dialog.getByText('Use a dot separated event name.')).toBeVisible();

    await dialog.getByLabel('Name').focus();
    await page.keyboard.type('PMS bookings');
    await dialog.getByLabel('Publishes event').focus();
    await page.keyboard.type('pms.booking.created');
    await expectNoAxeViolations(page);
    await page.keyboard.press('Enter');

    const shown = page.getByRole('dialog', { name: 'Endpoint created' });
    await expect(shown).toBeVisible(SLOW);
    secret = await shown.getByRole('textbox', { name: 'Signing secret' }).inputValue();
    expect(secret).toMatch(/^whsec_[A-Za-z0-9_-]{43}$/);
    await shown.getByRole('button', { name: 'Done' }).click();
    await expect(shown).toHaveCount(0);

    await expect(row(page)).toContainText(`/v1/hooks/${workspaceId}/pms-bookings`);
    await expect(row(page)).toContainText('pms.booking.created');
    await expect(row(page)).toContainText('Never');
    await expect(row(page)).toContainText('Active');
    await expect(page.getByText(secret)).toHaveCount(0);
  });

  test('verifies signatures, tolerance and replays on the real api', async () => {
    const body = JSON.stringify({ reservationId: 'AA-26001', nights: 3 });
    const t = Math.floor(Date.now() / 1000);
    const first = await send(workspaceId, 'pms-bookings', secret, body, t);
    expect(first.status).toBe(202);
    const { eventId } = (await first.json()) as { eventId: string };
    const replay = await send(workspaceId, 'pms-bookings', secret, body, t);
    expect(replay.status).toBe(200);
    expect(await replay.json()).toEqual({ eventId, duplicate: true });
    expect((await send(workspaceId, 'pms-bookings', secret, body, t - 301)).status).toBe(401);
    expect((await send(workspaceId, 'pms-bookings', 'whsec_wrong', body)).status).toBe(401);

    await page.reload();
    await hydrated(page);
    await expect(row(page).getByRole('cell').nth(2)).toContainText('1', SLOW);
  });

  test('sends a test delivery and lists the recent deliveries', async () => {
    await row(page).getByRole('button', { name: 'Send test to PMS bookings' }).click();
    const dialog = page.getByRole('dialog', { name: 'Send a test to PMS bookings' });
    const payload = dialog.getByLabel('Payload (JSON)');
    await expect(payload).toHaveValue('{}', SLOW);
    await payload.fill('[1]');
    await dialog.getByRole('button', { name: 'Send test' }).click();
    await expect(dialog.getByText('Enter a JSON object.')).toBeVisible(SLOW);
    await payload.fill('{"reservationId":"AA-TEST"}');
    await dialog.getByRole('button', { name: 'Send test' }).click();
    await expect(page.getByText('Test delivery accepted')).toBeVisible(SLOW);
    await expect(dialog).toHaveCount(0);

    await row(page).getByRole('button', { name: 'More actions for PMS bookings' }).click();
    await page.getByRole('menuitem', { name: 'Recent deliveries' }).click();
    const deliveries = page.getByRole('dialog', { name: 'Recent deliveries to PMS bookings' });
    const list = deliveries.getByRole('table', { name: 'Recent deliveries' });
    await expect(list.getByRole('row')).toHaveCount(3, SLOW);
    await expect(list).toContainText('Test');
    await expect(list).toContainText('Accepted');
    await expectNoAxeViolations(page);
    await deliveries.getByRole('button', { name: 'Close' }).first().click();
    await expect(deliveries).toHaveCount(0);
    // A test delivery is not counted as received.
    await page.reload();
    await hydrated(page);
    await expect(row(page).getByRole('cell').nth(2)).toContainText('1');
  });

  test('rotates the secret: the old one is refused, the new one accepted', async () => {
    await row(page).getByRole('button', { name: 'More actions for PMS bookings' }).click();
    await page.getByRole('menuitem', { name: 'Rotate secret' }).click();
    const confirm = page.getByRole('dialog', { name: 'Rotate the secret of “PMS bookings”?' });
    await expect(confirm).toContainText('fail with 401 from now on');
    await confirm.getByRole('button', { name: 'Rotate secret' }).click();
    const shown = page.getByRole('dialog', { name: 'Secret rotated' });
    await expect(shown).toBeVisible(SLOW);
    const rotated = await shown.getByRole('textbox', { name: 'Signing secret' }).inputValue();
    expect(rotated).not.toBe(secret);
    await shown.getByRole('button', { name: 'Done' }).click();

    const body = JSON.stringify({ reservationId: 'AA-26002' });
    expect((await send(workspaceId, 'pms-bookings', secret, body)).status).toBe(401);
    expect((await send(workspaceId, 'pms-bookings', rotated, body)).status).toBe(202);
    secret = rotated;
  });

  test('disables and deletes the endpoint', async () => {
    await row(page).getByRole('button', { name: 'More actions for PMS bookings' }).click();
    await page.getByRole('menuitem', { name: 'Disable' }).click();
    await page
      .getByRole('dialog', { name: 'Disable “PMS bookings”?' })
      .getByRole('button', { name: 'Disable' })
      .click();
    await expect(row(page)).toContainText('Disabled', SLOW);
    const body = JSON.stringify({ reservationId: 'AA-26003' });
    expect((await send(workspaceId, 'pms-bookings', secret, body)).status).toBe(404);

    await row(page).getByRole('button', { name: 'More actions for PMS bookings' }).click();
    await page.getByRole('menuitem', { name: 'Delete' }).click();
    const confirm = page.getByRole('dialog', { name: 'Delete PMS bookings?' });
    await expect(confirm.getByRole('button', { name: 'Delete webhook' })).toBeDisabled();
    await confirm.getByLabel('Type PMS bookings to confirm').fill('PMS bookings');
    await confirm.getByRole('button', { name: 'Delete webhook' }).click();
    await expect(page.getByRole('heading', { name: 'No inbound webhooks' })).toBeVisible(SLOW);
  });

  test('has no axe violations in light and dark at 1440 px and 360 px', async () => {
    // One endpoint to show in the table.
    await page.getByRole('button', { name: 'Add endpoint' }).click();
    const dialog = page.getByRole('dialog', { name: 'Add inbound webhook' });
    await dialog.getByLabel('Name').fill('Housekeeping app with a long name');
    await dialog.getByLabel('Publishes event').fill('housekeeping.room.ready');
    await dialog.getByRole('button', { name: 'Create endpoint' }).click();
    await page
      .getByRole('dialog', { name: 'Endpoint created' })
      .getByRole('button', { name: 'Done' })
      .click();
    for (const theme of ['Light', 'Dark'] as const) {
      await page.setViewportSize(DESKTOP);
      await setTheme(page, theme);
      await page.goto(`${base}/developers/webhooks`);
      await hydrated(page);
      await expect(table(page)).toBeVisible();
      for (const viewport of [DESKTOP, MOBILE]) {
        await page.setViewportSize(viewport);
        await expectNoAxeViolations(page);
        const overflow = await page.evaluate(
          () => document.documentElement.scrollWidth - document.documentElement.clientWidth,
        );
        expect(overflow).toBeLessThanOrEqual(0);
      }
    }
    await page.setViewportSize(DESKTOP);
    await setTheme(page, 'Light');
  });
});
