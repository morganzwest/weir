import { execFileSync } from 'node:child_process';
import { readFile } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import AxeBuilder from '@axe-core/playwright';
import { type Browser, expect, type Page, test } from '@playwright/test';
import { tamperLedgerEntry } from './db-fixtures';
import { linkFromEmail } from './mailpit';

// BUILD_PLAN T1.9: the Audit ledger page (FR-90..94). Verify integrity passes on the data a real
// workspace writes (sign-up, an API key, events sent by curl) and fails after a row is tampered
// with in the database; Export view downloads the current view as JSON Lines; the entry sheet
// verifies one entry and links to its subject; axe in light and dark at 1440 px and 360 px.
// Needs the dev stack: Postgres migrated, Mailpit (see live.spec.ts).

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
    acceptDownloads: true,
    extraHTTPHeaders: { 'x-forwarded-for': `10.${octet()}.${octet()}.${octet()}` },
  });
  return context.newPage();
}

async function createAccount(page: Page) {
  const email = `ledger-${unique()}@nqg.example`;
  await page.goto('/sign-up');
  await hydrated(page);
  await page.getByLabel('Full name').fill('Morgan West');
  await page.getByLabel('Work email').fill(email);
  await page.getByLabel('Password', { exact: true }).fill(PASSWORD);
  await page.getByRole('checkbox', { name: 'I agree to the' }).check();
  await page.getByRole('button', { name: 'Continue' }).click();
  await page.getByLabel('Organisation name').fill(`Ledger ${unique()}`);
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
  return { email, workspaceId: ws, base: `/${slug}/${ws}` };
}

/** Creates an events:write key with the temporary admin script (D-86) and returns the secret. */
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
      'Ledger-E2E',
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

async function sendEvent(secret: string): Promise<string> {
  const response = await fetch(`${API_URL}/v1/events`, {
    method: 'POST',
    headers: {
      authorization: `Bearer ${secret}`,
      'content-type': 'application/json',
      'idempotency-key': `ledger-${unique()}`,
    },
    body: JSON.stringify({
      name: 'guest.checkin.early_request',
      data: { reservationId: 'AA-24811', requestedTime: '12:30' },
    }),
  });
  expect(response.status).toBeLessThan(300);
  const body = (await response.json()) as { event?: { id: string }; eventId?: string };
  return body.event?.id ?? body.eventId ?? '';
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

const table = (page: Page) => page.getByRole('table', { name: 'Ledger entries' });
const rows = (page: Page) => table(page).locator('tbody tr');
const result = (page: Page) => page.getByTestId('ledger-verify-result');

test.describe('audit ledger', () => {
  test.describe.configure({ mode: 'serial', timeout: 120_000 });

  let page: Page;
  let base: string;
  let workspaceId: string;
  let eventId: string;

  test.beforeAll(async ({ browser }) => {
    // Sign-up, verification, sign-in, key:create and two sends: `next dev` compiles several
    // routes on first use, so the hook needs more than the default 30 s under a parallel run.
    test.setTimeout(240_000);
    page = await newPage(browser);
    const account = await createAccount(page);
    base = account.base;
    workspaceId = account.workspaceId;
    const secret = createKey(account.email);
    eventId = await sendEvent(secret);
    await sendEvent(secret);
  });

  test.afterAll(async () => {
    await page?.context().close();
  });

  test('lists entries newest first, filters by type and searches', async () => {
    await page.goto(`${base}/ledger`);
    await hydrated(page);
    await expect(page.getByRole('heading', { level: 1, name: 'Audit ledger' })).toBeVisible();
    await expect(rows(page).first()).toContainText('event.received');
    const seqs = await rows(page).evaluateAll((trs) => trs.map((tr) => Number(tr.dataset.seq)));
    expect(seqs).toEqual([...seqs].sort((a, b) => b - a));
    await expect(page.getByText(/entries · page 1 of 1/)).toBeVisible();

    await page.getByRole('combobox', { name: 'Entry type' }).click();
    await page.getByRole('option', { name: 'Configuration' }).click();
    await expect(page).toHaveURL(/type=configuration/);
    // The first filtered request may wait for `next dev` to compile the list route.
    await expect(rows(page).filter({ hasText: 'event.received' })).toHaveCount(0, SLOW);
    await expect(rows(page).filter({ hasText: 'key.created' })).toHaveCount(1);

    await page.getByRole('button', { name: 'Clear', exact: true }).click();
    await page.getByRole('searchbox', { name: 'Search ledger' }).fill('Ledger-E2E');
    await expect(page).toHaveURL(/q=Ledger-E2E/);
    await expect(rows(page)).toHaveCount(1, SLOW);
    await expect(rows(page).first()).toContainText('key.created');

    await page.getByRole('searchbox', { name: 'Search ledger' }).fill('no such entry anywhere');
    await expect(page.getByRole('heading', { name: 'No entries match' })).toBeVisible();
    await page.getByRole('button', { name: 'Clear', exact: true }).click();
    await expect(page.getByRole('searchbox', { name: 'Search ledger' })).toHaveValue('');
    await expect(rows(page).first()).toBeVisible();
  });

  test('opens an entry with its verification, subject link and correlation filter', async () => {
    await page.goto(`${base}/ledger`);
    await hydrated(page);
    const row = rows(page).filter({ hasText: 'event.received' }).last();
    await row.getByRole('button').click();
    const sheet = page.getByRole('dialog');
    await expect(sheet.getByRole('heading', { name: /^Entry #\d+$/ })).toBeVisible();
    await expect(page).toHaveURL(/entry=\d+/);
    await expect(sheet.getByTestId('ledger-entry-check')).toContainText('Hash verified');
    await expect(sheet.getByRole('link', { name: eventId })).toHaveAttribute(
      'href',
      `${base}/events?event=${eventId}`,
    );
    await expect(sheet.getByRole('region', { name: 'Entry payload' })).toContainText('AA-24811');

    // The correlation link filters the list by it and closes the sheet.
    const correlation = sheet.getByRole('button', { name: /^cor_/ });
    const correlationId = (await correlation.textContent()) ?? '';
    await correlation.click();
    await expect(page.getByRole('dialog')).toHaveCount(0);
    await expect(page.getByRole('searchbox', { name: 'Search ledger' })).toHaveValue(correlationId);
    await expect(rows(page)).toHaveCount(1);

    // Keyboard: the summary is a button; Escape closes the sheet.
    await rows(page).first().getByRole('button').focus();
    await page.keyboard.press('Enter');
    await expect(page.getByRole('dialog')).toBeVisible();
    await page.keyboard.press('Escape');
    await expect(page.getByRole('dialog')).toHaveCount(0);
    await expect(page).not.toHaveURL(/entry=/);
  });

  test('verifies the chain and records ledger.verified', async () => {
    await page.goto(`${base}/ledger`);
    await hydrated(page);
    const total = Number(await rows(page).first().getAttribute('data-seq'));
    await page.getByRole('button', { name: 'Verify integrity' }).click();
    await expect(result(page)).toContainText(`Chain intact: ${total} entries verified`, SLOW);
    await expect(result(page)).toContainText(
      'Redacted entries verify through their retained digests.',
    );
    await expect(rows(page).first()).toContainText('ledger.verified', SLOW);
    await expect(rows(page).first()).toContainText(`Integrity check: ${total} entries, 0 failures`);
    await result(page).getByRole('button', { name: 'Dismiss' }).click();
    await expect(result(page)).toHaveCount(0);
  });

  test('exports the current view as JSON Lines and records it', async () => {
    await page.goto(`${base}/ledger?type=events`);
    await hydrated(page);
    await expect(rows(page)).toHaveCount(2);
    const downloading = page.waitForEvent('download');
    await page.getByRole('button', { name: 'Export view' }).click();
    const download = await downloading;
    expect(download.suggestedFilename()).toMatch(
      new RegExp(`^ledger-${workspaceId}-\\d{8}T\\d{6}Z\\.jsonl$`),
    );
    const text = await readFile((await download.path()) ?? '', 'utf8');
    const lines = text
      .trim()
      .split('\n')
      .map((line) => JSON.parse(line) as { seq: number; type: string; hash: string });
    expect(lines).toHaveLength(2);
    expect(lines.every((line) => line.type === 'event.received')).toBe(true);
    expect(lines[0]?.seq).toBeLessThan(lines[1]?.seq ?? 0);
    expect(text).not.toContain('AA-24811');

    await page.goto(`${base}/ledger?type=privacy`);
    await expect(rows(page).first()).toContainText('ledger.exported');
    await expect(rows(page).first()).toContainText('Exported 2 ledger entries');
  });

  test('reports a tampered row as a break and flags it in the sheet', async () => {
    await page.goto(`${base}/ledger?type=configuration`);
    await hydrated(page);
    const keyRow = rows(page).filter({ hasText: 'key.created' });
    const seq = Number(await keyRow.getAttribute('data-seq'));
    tamperLedgerEntry(workspaceId, seq);

    await page.goto(`${base}/ledger`);
    await hydrated(page);
    await page.getByRole('button', { name: 'Verify integrity' }).click();
    await expect(result(page)).toContainText('1 entry failed verification', SLOW);
    await expect(result(page)).toContainText(
      `First break at #${seq}. Investigate before relying on this range.`,
    );
    await result(page)
      .getByRole('button', { name: `View entry #${seq}` })
      .click();
    const sheet = page.getByRole('dialog');
    await expect(sheet.getByTestId('ledger-entry-check')).toContainText('Hash mismatch');
    await expect(sheet.getByTestId('ledger-entry-check')).toContainText(
      'The payload no longer matches its digest.',
    );
    await page.keyboard.press('Escape');
    await expect(rows(page).first()).toContainText('1 failures', SLOW);
  });

  test('has no axe violations in light and dark at 1440 px and 360 px', async () => {
    await page.goto(`${base}/ledger`);
    await hydrated(page);
    await page.getByRole('button', { name: 'Verify integrity' }).click();
    await expect(result(page)).toContainText('failed verification', SLOW);
    for (const theme of ['Light', 'Dark'] as const) {
      await page.setViewportSize(DESKTOP);
      await setTheme(page, theme);
      for (const viewport of [DESKTOP, MOBILE]) {
        await page.setViewportSize(viewport);
        await expectNoAxeViolations(page);
        await rows(page).first().getByRole('button').click();
        await expect(page.getByRole('dialog').getByTestId('ledger-entry-check')).toBeVisible();
        await expectNoAxeViolations(page);
        await page.keyboard.press('Escape');
        await expect(page.getByRole('dialog')).toHaveCount(0);
      }
    }
    await page.setViewportSize(DESKTOP);
    await setTheme(page, 'Light');
  });
});
