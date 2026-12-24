import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import AxeBuilder from '@axe-core/playwright';
import { type Browser, expect, type Locator, type Page, test } from '@playwright/test';
import { addMembership } from './db-fixtures';
import { linkFromEmail } from './mailpit';

// BUILD_PLAN T1.8: the Events page (SPEC FR-20, FR-25, FR-26, prototype main-pages.md §2 and §4,
// D-07, D-08). Send from the dialog, filters in the URL (search, source, name, status tabs with
// counts), pause and resume, load more, the event sheet (Overview checks, Payload), replay, role
// gating, the keyboard path and axe in light and dark at 1440 px and 360 px. Needs the dev stack:
// Postgres migrated, Mailpit, and Docker for the viewer membership fixture.

const PASSWORD = 'correct horse battery staple';
const SLOW = { timeout: 20_000 };
const DESKTOP = { width: 1440, height: 900 };
const MOBILE = { width: 360, height: 780 };
const OVERVIEW = /\/([a-z0-9-]+)\/(ws_[0-9a-z]{26})\/overview$/;
const API_URL = process.env.WEB_E2E_API_URL ?? 'http://127.0.0.1:3101';
const coreDir = fileURLToPath(new URL('../../../packages/core', import.meta.url));
const unique = () => `${Date.now().toString(36)}${Math.random().toString(36).slice(2, 6)}`;
const octet = () => Math.floor(Math.random() * 254) + 1;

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
    permissions: ['clipboard-read', 'clipboard-write'],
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

async function createAccount(page: Page, label: string): Promise<Account> {
  const email = `events-${label}-${unique()}@nqg.example`;
  await page.goto('/sign-up');
  await hydrated(page);
  await page.getByLabel('Full name').fill('Morgan West');
  await page.getByLabel('Work email').fill(email);
  await page.getByLabel('Password', { exact: true }).fill(PASSWORD);
  await page.getByRole('checkbox', { name: 'I agree to the' }).check();
  await page.getByRole('button', { name: 'Continue' }).click();
  await page.getByLabel('Organisation name').fill(`Events ${unique()}`);
  await page.getByRole('button', { name: 'Continue' }).click();
  await page.getByRole('button', { name: 'Continue' }).click();
  await page.getByRole('button', { name: 'Create organisation' }).click();
  await expect(page.getByRole('heading', { name: 'Check your email' })).toBeVisible(SLOW);
  const link = await linkFromEmail(email, 'Confirm your email');
  await page.goto(link.pathname + link.search);
  await expect(page.getByRole('heading', { name: 'Email verified' })).toBeVisible(SLOW);
  await signIn(page, email);
  const [, slug = '', ws = ''] = OVERVIEW.exec(new URL(page.url()).pathname) ?? [];
  return { email, slug, base: `/${slug}/${ws}` };
}

/** An events:write key from the temporary admin script (D-86). */
function createKey(email: string): string {
  const output = execFileSync(
    'pnpm',
    [
      'run',
      'key:create',
      '--',
      '--email',
      email,
      '--name',
      'Events-E2E',
      '--scopes',
      'events:write',
    ],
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

async function curl(secret: string, name: string, data: object = {}): Promise<string> {
  const response = await fetch(`${API_URL}/v1/events`, {
    method: 'POST',
    headers: { authorization: `Bearer ${secret}`, 'content-type': 'application/json' },
    body: JSON.stringify({ name, data }),
  });
  const body = (await response.json()) as { event?: { id: string }; eventId?: string };
  const id = body.event?.id ?? body.eventId;
  if (!id) throw new Error(`POST /v1/events answered ${response.status}`);
  return id;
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

async function openEvents(page: Page, path: string) {
  await page.goto(path);
  // A shared `?event=` link can open the modal sheet before this check, which hides the page
  // heading from the accessibility tree, so the heading is looked up hidden or not.
  await expect(
    page.getByRole('heading', { level: 1, name: 'Events', includeHidden: true }),
  ).toBeVisible(SLOW);
  await hydrated(page);
  await expect(page.locator('[data-live-status]')).toHaveAttribute(
    'data-live-status',
    'live',
    SLOW,
  );
}

const table = (page: Page) => page.getByRole('table', { name: 'Events' });
const row = (page: Page, id: string) => table(page).locator(`tr[data-event-id="${id}"]`);
const sheet = (page: Page) => page.getByTestId('event-sheet');
const tab = (page: Page, name: string) => page.getByRole('tab', { name: new RegExp(`^${name}`) });
const toastWith = (page: Page, text: string | RegExp) =>
  page.getByRole('region', { name: /Messages/ }).getByText(text);

async function sendFromDialog(
  page: Page,
  name: string,
  options: { payload?: string; key?: string } = {},
): Promise<Locator> {
  await page.getByRole('button', { name: 'Send event' }).first().click();
  const dialog = page.getByRole('dialog', { name: 'Send an event' });
  await expect(dialog).toBeVisible();
  await dialog.getByLabel('Event name').fill(name);
  if (options.payload === undefined) {
    await dialog.getByRole('button', { name: 'Insert sample' }).click();
  } else {
    await dialog.getByLabel('Payload (JSON)').fill(options.payload);
  }
  if (options.key) await dialog.getByLabel('Idempotency key').fill(options.key);
  await dialog.getByRole('button', { name: 'Send event' }).click();
  await expect(dialog).toHaveCount(0);
  return dialog;
}

test.describe('events page', () => {
  test.describe.configure({ mode: 'serial', timeout: 120_000 });

  let page: Page;
  let owner: Account;
  let secret: string;

  test.beforeAll(async ({ browser }) => {
    test.setTimeout(240_000);
    page = await newPage(browser);
    owner = await createAccount(page, 'owner');
    secret = createKey(owner.email);
  });

  test.afterAll(async () => {
    await page?.context().close();
  });

  test('starts empty and sends an event from the dialog as the signed-in person', async () => {
    await openEvents(page, `${owner.base}/events`);
    await expect(page.getByRole('heading', { name: 'No events yet' })).toBeVisible();
    await expect(tab(page, 'All')).toContainText('0');

    // Validation: the prototype's messages, inline, focus on the first invalid field.
    await page.getByRole('button', { name: 'Send event' }).first().click();
    const dialog = page.getByRole('dialog', { name: 'Send an event' });
    await expect(
      dialog.getByText(
        'Publish an event through the gateway as you. It is validated, permission-checked and recorded on the ledger like any other.',
      ),
    ).toBeVisible();
    await expect(dialog.getByLabel('Event name')).toHaveValue('custom.event');
    await expect(dialog.getByLabel('Payload (JSON)')).toHaveValue('{\n  "example": true\n}');
    await expect(dialog.getByText('No contract or flow listens to this event yet.')).toBeVisible();
    await expect(dialog.getByLabel('Send as')).toHaveCount(0);
    await dialog.getByLabel('Event name').fill('Guest Issue');
    await dialog.getByLabel('Payload (JSON)').fill('{"unit":');
    await dialog.getByRole('button', { name: 'Send event' }).click();
    await expect(
      dialog.getByText('Event names are lower case, dot separated, e.g. guest.issue.report'),
    ).toBeVisible();
    await expect(dialog.getByText(/^Payload is not valid JSON: /)).toBeVisible();
    await expect(dialog.getByLabel('Event name')).toBeFocused();
    await expect(dialog.getByLabel('Payload (JSON)')).toHaveAttribute('aria-invalid', 'true');
    await dialog.getByRole('button', { name: 'Cancel' }).click();

    await sendFromDialog(page, 'guest.issue.report');
    await expect(toastWith(page, 'Event accepted')).toBeVisible();
    await expect(toastWith(page, /^evt_[0-9a-z]{26} triggered 0 runs\.$/)).toBeVisible();
    const first = table(page).locator('tbody tr').first();
    await expect(first).toContainText('guest.issue.report', SLOW);
    await expect(first).toContainText('Morgan West');
    await expect(first).toContainText('Accepted');
    await expect(first).toHaveAttribute('data-fresh', 'true');
    await expect(tab(page, 'All')).toContainText('1');
  });

  test('shows a blocked duplicate and filters by status, name, source and search in the URL', async () => {
    await openEvents(page, `${owner.base}/events`);
    await sendFromDialog(page, 'billing.refund.request', { key: 'AA-24811:refund' });
    await expect(toastWith(page, 'Event accepted')).toBeVisible();
    await sendFromDialog(page, 'billing.refund.request', { key: 'AA-24811:refund' });
    await expect(toastWith(page, 'Gateway blocked the event')).toBeVisible();
    await expect(toastWith(page, /^Duplicate: same idempotency key as evt_/)).toBeVisible();
    const apiId = await curl(secret, 'pms.booking.created', { reservationId: 'AA-25901' });
    await expect(row(page, apiId)).toBeVisible(SLOW);
    await expect(row(page, apiId)).toContainText('API key cdt_');

    await expect(tab(page, 'All')).toContainText('4');
    await expect(tab(page, 'Accepted')).toContainText('3');
    await expect(tab(page, 'Blocked')).toContainText('1');

    await tab(page, 'Blocked').click();
    await expect(page).toHaveURL(/status=blocked/);
    await expect(table(page).locator('tbody tr')).toHaveCount(1);
    await expect(table(page).locator('tbody tr')).toContainText('Blocked');
    await page.getByRole('button', { name: 'Clear filters' }).click();
    await expect(page).not.toHaveURL(/status=/);
    await expect(table(page).locator('tbody tr')).toHaveCount(4);

    await page.getByRole('combobox', { name: 'Event name' }).click();
    await page.getByRole('option', { name: 'pms.booking.created' }).click();
    await expect(page).toHaveURL(/name=pms\.booking\.created/);
    await expect(table(page).locator('tbody tr')).toHaveCount(1);
    await page.getByRole('combobox', { name: 'Source' }).click();
    await page.getByRole('option', { name: 'People and API' }).click();
    await expect(page).toHaveURL(/source=people/);
    await expect(table(page).locator('tbody tr')).toHaveCount(1);
    await page.getByRole('combobox', { name: 'Source' }).click();
    await page.getByRole('option', { name: 'Agents' }).click();
    await expect(page.getByRole('heading', { name: 'No matching events' })).toBeVisible();
    await page.getByRole('button', { name: 'Clear filters' }).last().click();
    await expect(table(page).locator('tbody tr')).toHaveCount(4);

    // Search reaches the payload; a shared link opens the same view.
    await page.getByRole('searchbox', { name: 'Search events' }).fill('aa-25901');
    await expect(page).toHaveURL(/q=aa-25901/);
    await expect(table(page).locator('tbody tr')).toHaveCount(1);
    await openEvents(page, `${owner.base}/events?q=aa-25901&source=people`);
    await expect(page.getByRole('searchbox', { name: 'Search events' })).toHaveValue('aa-25901');
    await expect(page.getByRole('combobox', { name: 'Source' })).toHaveText('People and API');
    await expect(table(page).locator('tbody tr')).toHaveCount(1);
  });

  test('pauses the view while events keep arriving and shows them on resume', async () => {
    await openEvents(page, `${owner.base}/events`);
    const pause = page.getByRole('button', { name: 'Pause stream' });
    await pause.click();
    const resume = page.getByRole('button', { name: 'Resume stream' });
    await expect(resume).toHaveAttribute('aria-pressed', 'true');
    await expect(page.getByText(/^Stream paused at \d{2}:\d{2}:\d{2}$/)).toBeVisible();
    // The server has named the cut-off (D-96) before anything else arrives.
    await expect(
      page.getByRole('status').filter({ hasText: 'Stream paused at' }),
    ).not.toHaveAttribute('aria-busy', 'true', SLOW);
    await expect(page.getByText('0 new events arrived since.', { exact: false })).toBeVisible();

    const arrived = await curl(secret, 'guest.message.received', { message: 'Hi' });
    await expect(
      page.getByText(
        '1 new event arrived since. Events are still processed; only this view is frozen.',
      ),
    ).toBeVisible(SLOW);
    await expect(row(page, arrived)).toHaveCount(0);
    // Counts freeze with the view.
    await expect(tab(page, 'All')).toContainText('4');

    await page.getByRole('button', { name: 'Show 1' }).click();
    await expect(page.getByRole('button', { name: 'Pause stream' })).toHaveAttribute(
      'aria-pressed',
      'false',
    );
    await expect(row(page, arrived)).toBeVisible(SLOW);
    await expect(row(page, arrived)).toHaveAttribute('data-fresh', 'true');
    await expect(table(page).locator('tbody tr').first()).toHaveAttribute('data-event-id', arrived);
    await expect(tab(page, 'All')).toContainText('5');
  });

  test('opens the event sheet with checks and payload, and copies the ID', async () => {
    await openEvents(page, `${owner.base}/events?status=blocked`);
    const blocked = table(page).locator('tbody tr').first();
    const blockedId = (await blocked.getAttribute('data-event-id')) ?? '';
    await blocked.click();
    await expect(page).toHaveURL(new RegExp(`event=${blockedId}`));
    const panel = sheet(page);
    await expect(panel.getByRole('heading', { name: 'billing.refund.request' })).toBeVisible();
    await expect(panel.getByText(blockedId)).toBeVisible();
    await expect(panel.getByText('Blocked by the gateway')).toBeVisible();
    await expect(panel.getByText(/^Duplicate: same idempotency key as evt_/).first()).toBeVisible();
    await expect(panel.getByText('AA-24811:refund')).toBeVisible();
    await expect(panel.getByText('Origin of the chain')).toBeVisible();
    await expect(panel.getByRole('definition').filter({ hasText: '0 of 8' })).toBeVisible();
    const checks = panel.locator('tr[data-check]');
    await expect(checks).toHaveCount(8);
    await expect(checks.first()).toContainText('PassedAuthenticationSigned-in console user');
    await expect(checks.last()).toContainText('FailedIdempotency');
    await expect(
      panel.getByText('Nothing: blocked events never reach flows or agents.'),
    ).toBeVisible();

    await panel.getByRole('button', { name: 'Copy ID' }).click();
    await expect(toastWith(page, 'Event ID copied')).toBeVisible();
    expect(await page.evaluate(() => navigator.clipboard.readText())).toBe(blockedId);

    await panel.getByRole('tab', { name: 'Payload' }).click();
    await expect(panel.getByText(/^\d+ bytes$/)).toBeVisible();
    await expect(panel.getByRole('region', { name: 'Event payload' })).toContainText(
      '"reservationId": "AA-24811"',
    );
    await expect(panel.getByRole('link', { name: 'Ledger' })).toHaveAttribute(
      'href',
      /\/ledger\?q=cor_/,
    );

    // A shared link opens the sheet on the tab last used; Escape closes it.
    await openEvents(page, `${owner.base}/events?event=${blockedId}`);
    await expect(
      sheet(page).getByRole('heading', { name: 'billing.refund.request' }),
    ).toBeVisible();
    await page.keyboard.press('Escape');
    await expect(sheet(page)).toHaveCount(0);
    await expect(page).not.toHaveURL(/event=/);

    await openEvents(page, `${owner.base}/events?event=evt_00000000000000000000000000`);
    await expect(toastWith(page, 'Event not found')).toBeVisible();
  });

  test('replays an event with the same correlation and a replay badge', async () => {
    await openEvents(page, `${owner.base}/events?name=guest.issue.report`);
    const original = table(page).locator('tbody tr').first();
    const originalId = (await original.getAttribute('data-event-id')) ?? '';
    const correlation = (await original.locator('td').nth(3).textContent()) ?? '';
    await original.click();
    await sheet(page).getByRole('button', { name: 'Replay event' }).click();
    const confirm = page.getByRole('dialog', { name: 'Replay this event?' });
    await expect(
      confirm.getByText(
        'A new event is sent with the same data and correlation. All checks run again except idempotency.',
      ),
    ).toBeVisible();
    await confirm.getByRole('button', { name: 'Replay event' }).click();
    await expect(toastWith(page, 'Replayed')).toBeVisible();
    await expect(sheet(page)).toHaveCount(0);

    const replay = table(page).locator('tbody tr').first();
    await expect(replay).not.toHaveAttribute('data-event-id', originalId, SLOW);
    await expect(replay).toContainText('replay');
    await expect(replay).toContainText('Morgan West (replay)');
    await expect(replay.locator('td').nth(3)).toHaveText(correlation);
    await replay.click();
    await expect(sheet(page).locator('tr[data-check="Idempotency"]')).toContainText(
      'Bypassed for replay',
    );
    await page.keyboard.press('Escape');
  });

  test('loads more by cursor past the first 100 rows', async () => {
    for (let i = 0; i < 100; i += 1) await curl(secret, 'load.more.test', { i });
    await openEvents(page, `${owner.base}/events`);
    await expect(table(page).locator('tbody tr')).toHaveCount(100);
    const more = page.getByRole('button', { name: /^Load \d+ more of \d+$/ });
    await expect(more).toBeVisible();
    const total = Number((await tab(page, 'All').textContent())?.replace(/\D/g, ''));
    await expect(more).toHaveText(`Load ${total - 100} more of ${total - 100}`);
    await more.click();
    await expect(table(page).locator('tbody tr')).toHaveCount(total);
    await expect(page.getByText(`${total} events`, { exact: true })).toBeVisible();
  });

  test('works from the keyboard: open the sheet from a row, close it, focus returns', async () => {
    await openEvents(page, `${owner.base}/events?name=pms.booking.created`);
    const button = table(page).locator('tbody tr').first().getByRole('button');
    await button.focus();
    await page.keyboard.press('Enter');
    await expect(sheet(page)).toBeVisible();
    await expect(sheet(page).getByRole('button', { name: 'Replay event' })).toBeVisible();
    await page.keyboard.press('Escape');
    await expect(sheet(page)).toHaveCount(0);
    await expect(button).toBeFocused();

    const send = page.getByRole('button', { name: 'Send event' }).first();
    await send.focus();
    await page.keyboard.press('Enter');
    const dialog = page.getByRole('dialog', { name: 'Send an event' });
    await expect(dialog.getByLabel('Event name')).toBeFocused();
    await page.keyboard.press('Escape');
    await expect(dialog).toHaveCount(0);
    await expect(send).toBeFocused();
  });

  test('has no axe violations in light and dark at 1440 px and 360 px', async () => {
    await openEvents(page, `${owner.base}/events`);
    for (const theme of ['Light', 'Dark'] as const) {
      await page.setViewportSize(DESKTOP);
      await setTheme(page, theme);
      for (const viewport of [DESKTOP, MOBILE]) {
        await page.setViewportSize(viewport);
        await expectNoAxeViolations(page);
      }
      await page.setViewportSize(DESKTOP);
      await page.getByRole('button', { name: 'Pause stream' }).click();
      await expectNoAxeViolations(page);
      await page.getByRole('button', { name: 'Resume stream' }).click();
      await table(page).locator('tbody tr').first().click();
      await expect(sheet(page).getByRole('tab', { name: 'Overview' })).toBeVisible();
      await sheet(page).getByRole('tab', { name: 'Overview' }).click();
      await expectNoAxeViolations(page);
      await sheet(page).getByRole('tab', { name: 'Payload' }).click();
      await expectNoAxeViolations(page);
      await page.keyboard.press('Escape');
      await page.getByRole('button', { name: 'Send event' }).first().click();
      await expect(page.getByRole('dialog', { name: 'Send an event' })).toBeVisible();
      await expectNoAxeViolations(page);
      await page.keyboard.press('Escape');
      await page.setViewportSize(MOBILE);
      await table(page).locator('tbody tr').first().click();
      await expect(sheet(page)).toBeVisible();
      await expectNoAxeViolations(page);
      await page.keyboard.press('Escape');
    }
    await page.setViewportSize(DESKTOP);
    await setTheme(page, 'Light');
  });

  test('lets a viewer read but not send or replay', async ({ browser }) => {
    const viewerPage = await newPage(browser);
    const viewer = await createAccount(viewerPage, 'viewer');
    addMembership(owner.slug, viewer.email, 'viewer');
    await openEvents(viewerPage, `${owner.base}/events?name=pms.booking.created`);
    await expect(viewerPage.getByRole('button', { name: 'Send event' })).toHaveCount(0);
    await expect(table(viewerPage).locator('tbody tr')).toHaveCount(1);
    await table(viewerPage).locator('tbody tr').first().click();
    await expect(sheet(viewerPage).getByRole('button', { name: 'Copy ID' })).toBeVisible();
    await expect(sheet(viewerPage).getByRole('button', { name: 'Replay event' })).toHaveCount(0);
    await viewerPage.context().close();
  });
});

test.describe('events page live edge cases', () => {
  test.describe.configure({ mode: 'serial', timeout: 120_000 });

  let page: Page;
  let owner: Account;
  let secret: string;

  test.beforeAll(async ({ browser }) => {
    test.setTimeout(240_000);
    page = await newPage(browser);
    owner = await createAccount(page, 'edges');
    secret = createKey(owner.email);
  });

  test.afterAll(async () => {
    await page?.context().close();
  });

  test('cuts the paused view at the newest stored event, not the browser clock (D-96)', async ({
    browser,
  }) => {
    const before = await curl(secret, 'guest.message.received', { message: 'Before' });
    // A browser clock an hour ahead of the servers: a cut-off taken from it would hide arrivals.
    const skewed = await newPage(browser);
    await skewed.clock.install({ time: new Date(Date.now() + 60 * 60_000) });
    await signIn(skewed, owner.email);
    await openEvents(skewed, `${owner.base}/events`);
    await expect(row(skewed, before)).toBeVisible();

    await skewed.getByRole('button', { name: 'Pause stream' }).click();
    const banner = skewed.getByRole('status').filter({ hasText: 'Stream paused at' });
    await expect(banner).not.toHaveAttribute('aria-busy', 'true', SLOW);
    await expect(banner).toContainText('0 new events arrived since.');
    const arrived = await curl(secret, 'guest.message.received', { message: 'After' });
    await expect(
      skewed.getByText(
        '1 new event arrived since. Events are still processed; only this view is frozen.',
      ),
    ).toBeVisible(SLOW);
    await expect(row(skewed, arrived)).toHaveCount(0);
    await expect(tab(skewed, 'All')).toContainText('1');

    await skewed.getByRole('button', { name: 'Show 1' }).click();
    await expect(row(skewed, arrived)).toBeVisible(SLOW);
    await expect(tab(skewed, 'All')).toContainText('2');
    await skewed.context().close();
  });

  test('shows live rows again after the table emptied under the pointer', async () => {
    const shown = await curl(secret, 'guest.message.received', { message: 'Read me' });
    await openEvents(page, `${owner.base}/events`);
    await expect(row(page, shown)).toBeVisible();
    // Pointer inside the table: arrivals are held while it is read.
    await table(page).locator('tbody tr').first().hover();
    // A search that matches nothing removes the table under the pointer (no pointer leave).
    const token = `stuck-${unique()}`;
    await page.getByRole('searchbox', { name: 'Search events' }).fill(token);
    await expect(page.getByRole('heading', { name: 'No matching events' })).toBeVisible();
    await page.mouse.move(5, 5);

    const first = await curl(secret, 'guest.message.received', { message: token });
    await expect(row(page, first)).toBeVisible(SLOW);
    // Nobody is reading the new table: the next arrival shows at once, not held forever.
    const second = await curl(secret, 'guest.message.received', { message: token });
    await expect(row(page, second)).toBeVisible(SLOW);
    await expect(table(page).locator('tbody tr').first()).toHaveAttribute('data-event-id', second);
  });
});
