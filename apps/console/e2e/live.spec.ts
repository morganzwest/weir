import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import AxeBuilder from '@axe-core/playwright';
import { type Browser, expect, type Page, test } from '@playwright/test';
import { linkFromEmail } from './mailpit';

// BUILD_PLAN T1.7 acceptance: an event sent by curl appears in an open console within 2 s
// (NFR-03). The console's live stream goes through the same-origin /v1/stream proxy to the api
// Playwright starts next to `next dev` (playwright.config.ts), authenticated by the session cookie.
// Also: the topbar live indicator (Live, Reconnecting), catch-up after a dropped connection, and
// axe in light and dark at 1440 px and 360 px. Needs the dev stack: Postgres migrated, Mailpit.

const PASSWORD = 'correct horse battery staple';
const SLOW = { timeout: 20_000 };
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
  const email = `live-${unique()}@nqg.example`;
  await page.goto('/sign-up');
  await hydrated(page);
  await page.getByLabel('Full name').fill('Morgan West');
  await page.getByLabel('Work email').fill(email);
  await page.getByLabel('Password', { exact: true }).fill(PASSWORD);
  await page.getByRole('checkbox', { name: 'I agree to the' }).check();
  await page.getByRole('button', { name: 'Continue' }).click();
  await page.getByLabel('Organisation name').fill(`Live ${unique()}`);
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
    ['run', 'key:create', '--', '--email', email, '--name', 'Live-E2E', '--scopes', 'events:write'],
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

/** What the curl in the Phase 1 demo does. */
async function curl(
  secret: string,
  idempotencyKey: string,
): Promise<{ id: string; status: number }> {
  const response = await fetch(`${API_URL}/v1/events`, {
    method: 'POST',
    headers: {
      authorization: `Bearer ${secret}`,
      'content-type': 'application/json',
      'idempotency-key': idempotencyKey,
    },
    body: JSON.stringify({
      name: 'guest.checkin.early_request',
      data: { reservationId: 'AA-24811', requestedTime: '12:30' },
    }),
  });
  const body = (await response.json()) as { event?: { id: string }; eventId?: string };
  return { id: body.event?.id ?? body.eventId ?? '', status: response.status };
}

const indicator = (page: Page) => page.locator('[data-live-status]');
// The Events table (T1.8) replaced T1.7's interim "Arriving now" card (D-91).
const arrivals = (page: Page) => page.getByRole('table', { name: 'Events' });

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

test.describe('live updates', () => {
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

  test('an event sent by curl appears in the open console within 2 s', async () => {
    await page.goto(`${base}/events`);
    await expect(page.getByRole('heading', { level: 1, name: 'Events' })).toBeVisible(SLOW);
    await expect(indicator(page)).toHaveAttribute('data-live-status', 'live', SLOW);
    await expect(page.getByRole('status').filter({ hasText: 'Live' })).toBeVisible();
    await expect(page.getByRole('heading', { name: 'No events yet' })).toBeVisible();

    const accepted = await curl(secret, `live-${unique()}`);
    expect(accepted.status).toBe(202);
    // NFR-03 is measured from the moment the gateway accepted the event: spawning curl under four
    // E2E workers can itself take most of a second, which is not the live path's latency (R8).
    const acceptedAt = Date.now();
    const row = arrivals(page).locator(`[data-event-id="${accepted.id}"]`);
    await expect(row).toBeVisible({ timeout: 2_000 });
    expect(Date.now() - acceptedAt).toBeLessThan(2_000);
    await expect(row.getByText('Accepted')).toBeVisible();

    // A duplicate is stored as blocked and arrives too, newest first.
    const key = `dup-${unique()}`;
    await curl(secret, key);
    const blocked = await curl(secret, key);
    expect(blocked.status).toBe(422);
    const blockedRow = arrivals(page).locator(`[data-event-id="${blocked.id}"]`);
    await expect(blockedRow.getByText('Blocked')).toBeVisible({ timeout: 2_000 });
    await expect(arrivals(page).locator('tbody tr').first()).toHaveAttribute(
      'data-event-id',
      blocked.id,
    );
  });

  test('shows Reconnecting when the stream drops and catches up when it is back', async () => {
    await page.goto(`${base}/events`);
    await expect(indicator(page)).toHaveAttribute('data-live-status', 'live', SLOW);
    await page.context().setOffline(true);
    await expect(indicator(page)).toHaveAttribute('data-live-status', 'reconnecting', SLOW);
    await expect(page.getByRole('status').filter({ hasText: 'Reconnecting' })).toBeVisible();

    // Sent while this tab is offline: replayed from Last-Event-ID after reconnecting.
    const missed = await curl(secret, `missed-${unique()}`);
    await page.context().setOffline(false);
    await expect(indicator(page)).toHaveAttribute('data-live-status', 'live', { timeout: 40_000 });
    await expect(arrivals(page).locator(`[data-event-id="${missed.id}"]`)).toBeVisible({
      timeout: 5_000,
    });
  });

  test('has no axe violations in light and dark at 1440 px and 360 px', async () => {
    await page.goto(`${base}/events`);
    await expect(indicator(page)).toHaveAttribute('data-live-status', 'live', SLOW);
    await hydrated(page);
    const sent = await curl(secret, `axe-${unique()}`);
    await expect(arrivals(page).locator(`[data-event-id="${sent.id}"]`)).toBeVisible(SLOW);
    for (const theme of ['Light', 'Dark'] as const) {
      await page.setViewportSize(DESKTOP);
      await setTheme(page, theme);
      for (const viewport of [DESKTOP, MOBILE]) {
        await page.setViewportSize(viewport);
        await expectNoAxeViolations(page);
        // The side panel's footer shows the word (D-354); at 360 px the panel gives way to the tab
        // bar, and pages with live data keep their own indicator.
        const word = indicator(page).getByText('Live', { exact: true });
        if (viewport === MOBILE) await expect(word).toBeHidden();
        else await expect(word).toBeVisible();
      }
    }
    await page.setViewportSize(DESKTOP);
    await setTheme(page, 'Light');
  });

  test('keeps the indicator out of the tab order', async () => {
    await page.goto(`${base}/overview`);
    await hydrated(page);
    await expect(indicator(page)).toHaveAttribute('data-live-status', 'live', SLOW);
    // Back from "Hide panel" in the panel footer: the indicator is a status, not a control.
    await page.getByRole('button', { name: 'Hide panel' }).focus();
    await page.keyboard.press('Shift+Tab');
    expect(
      await page.evaluate(() => document.activeElement?.closest('[data-live-status]') ?? null),
    ).toBeNull();
    expect(await indicator(page).locator('a, button, [tabindex]').count()).toBe(0);
  });
});
