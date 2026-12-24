import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import AxeBuilder from '@axe-core/playwright';
import { type Browser, expect, type Page, test } from '@playwright/test';
import { linkFromEmail } from './mailpit';

// BUILD_PLAN T4.5 (SPEC FR-24, FR-122, prototype shell §3.7, D-133): the notifications bell. A
// blocked event sent by curl reaches the owner's open console live (the unread dot and
// "Notifications, {n} unread"); the menu lists it with the prototype's words; selecting it marks
// it read and opens the event; "Mark all read" clears the rest with a toast; the keyboard path;
// and axe in light and dark at 1440 px and 360 px with the menu open. Needs the dev stack:
// Postgres migrated, Mailpit, and the api Playwright starts next to `next dev`.

const PASSWORD = 'correct horse battery staple';
const SLOW = { timeout: 20_000 };
const LIVE = { timeout: 10_000 };
const DESKTOP = { width: 1440, height: 900 };
const MOBILE = { width: 360, height: 780 };
const OVERVIEW = /\/([a-z0-9-]+)\/(ws_[0-9a-z]{26})\/overview$/;
const API_URL = process.env.WEB_E2E_API_URL ?? 'http://127.0.0.1:3101';
const coreDir = fileURLToPath(new URL('../../../packages/core', import.meta.url));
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
  const email = `bell-${unique()}@nqg.example`;
  await page.goto('/sign-up');
  await hydrated(page);
  await page.getByLabel('Full name').fill('Morgan West');
  await page.getByLabel('Work email').fill(email);
  await page.getByLabel('Password', { exact: true }).fill(PASSWORD);
  await page.getByRole('checkbox', { name: 'I agree to the' }).check();
  await page.getByRole('button', { name: 'Continue' }).click();
  await page.getByLabel('Organisation name').fill(`Bell ${unique()}`);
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

/** An events:write key from the temporary admin script (D-86). */
function createKey(email: string): string {
  const output = execFileSync(
    'pnpm',
    ['run', 'key:create', '--', '--email', email, '--name', 'Bell-E2E', '--scopes', 'events:write'],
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

async function send(secret: string, name: string, key: string) {
  const response = await fetch(`${API_URL}/v1/events`, {
    method: 'POST',
    headers: {
      authorization: `Bearer ${secret}`,
      'content-type': 'application/json',
      'idempotency-key': key,
    },
    body: JSON.stringify({ name, data: { reservationId: 'AA-24811' } }),
  });
  const body = (await response.json()) as { event?: { id: string }; eventId?: string };
  return { id: body.event?.id ?? body.eventId ?? '', status: response.status };
}

/** A duplicate of an accepted event is stored as blocked (FR-22 Idempotency, FR-24). */
async function blockedEvent(secret: string, name: string) {
  const key = `bell-${unique()}`;
  expect((await send(secret, name, key)).status).toBe(202);
  const blocked = await send(secret, name, key);
  expect(blocked.status).toBe(422);
  return blocked.id;
}

const bell = (page: Page) => page.locator('[data-notifications-bell]');
const menu = (page: Page) => page.getByRole('menu', { name: 'Notifications' });

async function expectNoAxeViolations(page: Page, include?: string) {
  const builder = new AxeBuilder({ page });
  if (include) builder.include(include);
  const { violations } = await builder.analyze();
  expect(
    violations.map((v) => ({ rule: v.id, targets: v.nodes.map((n) => n.target.join(' ')) })),
  ).toEqual([]);
}

async function setTheme(page: Page, theme: 'Light' | 'Dark') {
  await page.getByRole('button', { name: 'Account menu' }).click();
  await page.getByRole('menuitemradio', { name: theme }).click();
  await expect(page.getByRole('menu')).toHaveCount(0);
}

test.describe('notifications bell', () => {
  test.describe.configure({ mode: 'serial', timeout: 120_000 });

  let page: Page;
  let base: string;
  let secret: string;

  test.beforeAll(async ({ browser }) => {
    test.setTimeout(240_000);
    page = await newPage(browser);
    const account = await createAccount(page);
    base = account.base;
    secret = createKey(account.email);
  });

  test.afterAll(async () => {
    await page?.context().close();
  });

  test('starts caught up', async () => {
    await page.goto(`${base}/overview`);
    await hydrated(page);
    await expect(bell(page)).toHaveAccessibleName('Notifications');
    await expect(page.locator('[data-unread-dot]')).toHaveCount(0);
    await bell(page).click();
    await expect(menu(page)).toContainText('You’re all caught up.');
    await expect(menu(page).getByRole('menuitem', { name: 'Mark all read' })).toHaveCount(0);
    await page.keyboard.press('Escape');
    await expect(menu(page)).toHaveCount(0);
    await expect(bell(page)).toBeFocused();
  });

  test('a blocked event reaches the open console live and opens from the bell', async () => {
    await page.goto(`${base}/overview`);
    await hydrated(page);
    await expect(page.locator('[data-live-status]')).toHaveAttribute(
      'data-live-status',
      'live',
      SLOW,
    );
    const eventId = await blockedEvent(secret, 'guest.checkin.early_request');
    await expect(bell(page)).toHaveAccessibleName('Notifications, 1 unread', LIVE);
    await expect(page.locator('[data-unread-dot]')).toBeVisible();

    await bell(page).click();
    const item = menu(page).getByRole('menuitem', { name: /Guardrail blocked an event/ });
    await expect(item).toContainText('●');
    await expect(item).toContainText('Guardrail blocked an event: guest.checkin.early_request');
    await expect(item).toContainText('Duplicate');
    await expect(item).toContainText(/just now|\ds ago/);
    await item.click();
    await expect(page).toHaveURL(`${base}/events?event=${eventId}`, SLOW);
    // The event sheet opened over the page (it hides the rest from assistive technology).
    await expect(page.getByRole('dialog')).toBeVisible(SLOW);
    await expect(bell(page)).toHaveAttribute('aria-label', 'Notifications', LIVE);
    await expect(page.locator('[data-unread-dot]')).toHaveCount(0);
    await page.keyboard.press('Escape');
    await expect(page.getByRole('dialog')).toHaveCount(0);

    await bell(page).click();
    const read = menu(page).locator('[data-notification]');
    await expect(read).toHaveCount(1);
    await expect(read).not.toHaveAttribute('data-unread', 'true');
    await expect(read).not.toContainText('●');
    await page.keyboard.press('Escape');
  });

  test('marks all read with the keyboard, for this member only', async () => {
    await page.goto(`${base}/runs`);
    await hydrated(page);
    await expect(page.locator('[data-live-status]')).toHaveAttribute(
      'data-live-status',
      'live',
      SLOW,
    );
    await blockedEvent(secret, 'guest.checkout.late_request');
    await blockedEvent(secret, 'guest.refund.requested');
    await expect(bell(page)).toHaveAccessibleName('Notifications, 2 unread', LIVE);

    // Keyboard only: focus the bell, open with Enter, move to "Mark all read" and choose it.
    await bell(page).focus();
    await page.keyboard.press('Enter');
    await expect(menu(page)).toBeVisible();
    const markAll = menu(page).getByRole('menuitem', { name: 'Mark all read' });
    await expect(markAll).toBeVisible();
    await expect(menu(page).locator('[data-unread="true"]')).toHaveCount(2);
    // Newest first.
    await expect(menu(page).locator('[data-notification]').first()).toContainText(
      'guest.refund.requested',
    );
    for (let i = 0; i < 5 && !(await markAll.evaluate((el) => el === document.activeElement)); i++)
      await page.keyboard.press('ArrowDown');
    await expect(markAll).toBeFocused();
    await page.keyboard.press('Enter');
    await expect(menu(page)).toHaveCount(0);
    await expect(page.getByText('All notifications read')).toBeVisible();
    await expect(bell(page)).toHaveAccessibleName('Notifications', LIVE);
    await expect(page.locator('[data-unread-dot]')).toHaveCount(0);

    // A fresh load agrees: nothing unread is left.
    await page.reload();
    await hydrated(page);
    await expect(bell(page)).toHaveAccessibleName('Notifications', SLOW);
  });

  test('has no axe violations with the menu open in light and dark at 1440 px and 360 px', async () => {
    await page.goto(`${base}/overview`);
    await hydrated(page);
    await expect(page.locator('[data-live-status]')).toHaveAttribute(
      'data-live-status',
      'live',
      SLOW,
    );
    await blockedEvent(secret, 'guest.housekeeping.requested');
    await expect(bell(page)).toHaveAccessibleName('Notifications, 1 unread', LIVE);
    for (const theme of ['Light', 'Dark'] as const) {
      await page.setViewportSize(DESKTOP);
      await setTheme(page, theme);
      for (const viewport of [DESKTOP, MOBILE]) {
        await page.setViewportSize(viewport);
        await expectNoAxeViolations(page);
        await bell(page).click();
        await expect(menu(page)).toBeVisible();
        const box = await menu(page).boundingBox();
        expect(box?.width ?? 0).toBeLessThanOrEqual(viewport.width);
        await expectNoAxeViolations(page, '[role="menu"]');
        await page.keyboard.press('Escape');
        await expect(menu(page)).toHaveCount(0);
      }
    }
    await page.setViewportSize(DESKTOP);
    await setTheme(page, 'Light');
  });
});
