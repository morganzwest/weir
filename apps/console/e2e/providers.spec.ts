import AxeBuilder from '@axe-core/playwright';
import { type Browser, expect, type Page, test } from '@playwright/test';
import { addMembership } from './db-fixtures';
import { linkFromEmail } from './mailpit';

// BUILD_PLAN T3.3: Settings > Model providers (SPEC FR-48, FR-121, prototype gov-pages.md §4.4,
// D-117). Keys are tested through the fake adapters (WEIR_MODEL_PROVIDERS=fake in
// playwright.config.ts): a key containing "invalid" is refused, "unavailable" fails as overloaded.
// Connect with a refused key (inline error, nothing saved), connect, rotate, set and clear the
// fallback, disconnect; the key never appears in the page; a viewer sees no buttons; the keyboard
// path; axe in light and dark at 1440 px and 360 px. Needs the dev stack: Postgres migrated,
// Mailpit, and Docker for the membership fixture.

const PASSWORD = 'correct horse battery staple';
const SLOW = { timeout: 30_000 };
const DESKTOP = { width: 1440, height: 900 };
const MOBILE = { width: 360, height: 780 };
const OVERVIEW = /\/([a-z0-9-]+)\/(ws_[0-9a-z]{26})\/overview$/;
const unique = () => `${Date.now().toString(36)}${Math.random().toString(36).slice(2, 6)}`;
const octet = () => Math.floor(Math.random() * 254) + 1;
const KEY = `sk-ant-api03-e2e-${unique()}-4f2c`;
const ROTATED = `sk-ant-api03-e2e-${unique()}-9a1b`;

interface Account {
  email: string;
  slug: string;
  ws: string;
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

async function signIn(page: Page, email: string) {
  await page.goto('/sign-in');
  await hydrated(page);
  await page.getByLabel('Work email').fill(email);
  await page.getByLabel('Password', { exact: true }).fill(PASSWORD);
  await page.getByRole('button', { name: 'Sign in' }).click();
  await expect(page).toHaveURL(OVERVIEW, SLOW);
}

async function createAccount(page: Page, prefix: string): Promise<Account> {
  const email = `${prefix}-${unique()}@nqg.example`;
  await page.goto('/sign-up');
  await hydrated(page);
  await page.getByLabel('Full name').fill('Morgan West');
  await page.getByLabel('Work email').fill(email);
  await page.getByLabel('Password', { exact: true }).fill(PASSWORD);
  await page.getByRole('checkbox', { name: 'I agree to the' }).check();
  await page.getByRole('button', { name: 'Continue' }).click();
  await page.getByLabel('Organisation name').fill(`Providers ${unique()}`);
  await page.getByRole('button', { name: 'Continue' }).click();
  await page.getByRole('button', { name: 'Continue' }).click();
  await page.getByRole('button', { name: 'Create organisation' }).click();
  await expect(page.getByRole('heading', { name: 'Check your email' })).toBeVisible(SLOW);
  const link = await linkFromEmail(email, 'Confirm your email');
  await page.goto(link.pathname + link.search);
  await expect(page.getByRole('heading', { name: 'Email verified' })).toBeVisible(SLOW);
  await signIn(page, email);
  const [, slug = '', ws = ''] = OVERVIEW.exec(new URL(page.url()).pathname) ?? [];
  return { email, slug, ws, base: `/${slug}/${ws}` };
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

const card = (page: Page, name: string) =>
  page
    .getByRole('list', { name: 'Model providers' })
    .getByRole('listitem')
    .filter({
      has: page.getByText(name, { exact: true }),
    });

async function openProviders(page: Page, account: Account) {
  await page.goto(`${account.base}/settings/providers`);
  await hydrated(page);
  await expect(page.getByRole('link', { name: 'Model providers' })).toHaveAttribute(
    'aria-current',
    'page',
  );
}

test.describe('Settings > Model providers', () => {
  test.describe.configure({ mode: 'serial' });
  let account: Account;

  test.beforeAll(async ({ browser }) => {
    test.setTimeout(120_000);
    const page = await newPage(browser);
    account = await createAccount(page, 'providers');
    await page.context().close();
  });

  test('connect after a refused key, rotate, fallback and disconnect', async ({ browser }) => {
    test.setTimeout(120_000);
    const page = await newPage(browser);
    await signIn(page, account.email);
    await openProviders(page, account);

    const anthropic = card(page, 'Anthropic');
    await expect(anthropic.getByText('Not connected', { exact: true })).toBeVisible();
    await expect(
      anthropic.getByText('Not connected. Agents cannot select its models.'),
    ).toBeVisible();

    // Too short: refused in the dialog before any call.
    await anthropic.getByRole('button', { name: 'Connect Anthropic' }).click();
    const dialog = page.getByRole('dialog', { name: 'Connect Anthropic' });
    await expect(
      dialog.getByText('The key is encrypted with your tenant key and never shown again.'),
    ).toBeVisible();
    const keyField = dialog.getByLabel('API key');
    await expect(keyField).toHaveAttribute('type', 'password');
    await keyField.fill('sk-short');
    await dialog.getByRole('button', { name: 'Test and save' }).click();
    await expect(dialog.getByText('That key looks too short.')).toBeVisible();
    await expect(keyField).toBeFocused();

    // Refused by the provider's test call: inline, nothing saved.
    await keyField.fill('sk-ant-api03-invalid-000000000');
    await dialog.getByRole('button', { name: 'Test and save' }).click();
    await expect(
      dialog.getByText('The provider refused this key. Check it and try again.'),
    ).toBeVisible(SLOW);
    await expect(keyField).toHaveAttribute('aria-invalid', 'true');

    // The provider is down: the reason, and still nothing saved.
    await keyField.fill('sk-ant-api03-unavailable-0000');
    await dialog.getByRole('button', { name: 'Test and save' }).click();
    await expect(
      dialog.getByText(
        'Anthropic did not answer the test call (unavailable). Try again in a moment.',
      ),
    ).toBeVisible(SLOW);

    // A good key with UK routing.
    await keyField.fill(KEY);
    await dialog.getByRole('combobox', { name: 'Data routing' }).click();
    await page.getByRole('option', { name: 'UK only' }).click();
    await dialog.getByRole('button', { name: 'Test and save' }).click();
    await expect(dialog).toHaveCount(0, SLOW);
    await expect(page.getByText('Anthropic connected', { exact: true })).toBeVisible();
    await expect(anthropic.getByText('Connected', { exact: true })).toBeVisible();
    await expect(anthropic.getByText('sk-ant…4f2c')).toBeVisible();
    await expect(anthropic.getByText('UK only')).toBeVisible();
    await expect(anthropic.getByText('No agents')).toBeVisible();

    // Rotate: same dialog, new title, the hint follows the new key.
    await anthropic.getByRole('button', { name: 'Rotate key for Anthropic' }).click();
    const rotate = page.getByRole('dialog', { name: 'Rotate key for Anthropic' });
    await rotate.getByLabel('API key').fill(ROTATED);
    await rotate.getByRole('button', { name: 'Test and save' }).click();
    await expect(rotate).toHaveCount(0, SLOW);
    await expect(anthropic.getByText('sk-ant…9a1b')).toBeVisible();

    // Survives a reload; the key itself is never in the page.
    await openProviders(page, account);
    await expect(card(page, 'Anthropic').getByText('sk-ant…9a1b')).toBeVisible();
    const html = await page.content();
    expect(html).not.toContain(KEY);
    expect(html).not.toContain(ROTATED);
    expect(html).not.toContain('cv2.');

    // Fallback: a model of a connected provider, then none.
    const fallback = page.getByRole('combobox', {
      name: 'Fallback when a provider is unavailable',
    });
    await expect(fallback).toHaveText('No fallback: retry, then fail the step');
    await fallback.click();
    await expect(page.getByRole('option', { name: /OpenAI/ })).toHaveCount(0);
    await page.getByRole('option', { name: 'Anthropic: claude-haiku-5-5' }).click();
    await expect(page.getByText('Fallback saved', { exact: true })).toBeVisible();
    await expect(page.getByText('Routed to Anthropic on outage.')).toBeVisible();
    await openProviders(page, account);
    await expect(fallback).toHaveText('Anthropic: claude-haiku-5-5');

    // Disconnect: confirmation, then the card and the fallback reset.
    await card(page, 'Anthropic').getByRole('button', { name: 'Disconnect Anthropic' }).click();
    const confirm = page.getByRole('dialog', { name: 'Disconnect Anthropic?' });
    await expect(confirm.getByText('No agents use it.')).toBeVisible();
    await confirm.getByRole('button', { name: 'Disconnect' }).click();
    await expect(confirm).toHaveCount(0, SLOW);
    await expect(page.getByText('Anthropic disconnected', { exact: true })).toBeVisible();
    await expect(card(page, 'Anthropic').getByText('Not connected', { exact: true })).toBeVisible();
    await expect(fallback).toHaveText('No fallback: retry, then fail the step');

    // The ledger shows what happened, never the key.
    await page.goto(`${account.base}/ledger`);
    await hydrated(page);
    await expect(page.getByText('Anthropic connected').first()).toBeVisible(SLOW);
    await expect(page.getByText('Anthropic key rotated').first()).toBeVisible();
    await expect(page.getByText('Fallback model changed').first()).toBeVisible();
    await expect(page.getByText('Anthropic disconnected').first()).toBeVisible();
    expect(await page.content()).not.toContain(ROTATED);
    await page.context().close();
  });

  test('a viewer sees the providers without buttons', async ({ browser }) => {
    test.setTimeout(120_000);
    const page = await newPage(browser);
    const viewer = await createAccount(page, 'providers-viewer');
    addMembership(account.slug, viewer.email, 'viewer');
    await openProviders(page, account);
    await expect(card(page, 'Anthropic')).toBeVisible();
    await expect(
      page.getByRole('button', { name: /^(Connect|Rotate key for|Disconnect) / }),
    ).toHaveCount(0);
    await expect(
      page.getByRole('combobox', { name: 'Fallback when a provider is unavailable' }),
    ).toBeDisabled();
    await page.context().close();
  });

  test('keyboard path and axe in light and dark at 1440 px and 360 px', async ({ browser }) => {
    test.setTimeout(150_000);
    const page = await newPage(browser);
    await signIn(page, account.email);
    await openProviders(page, account);

    // Keyboard only: open Connect for OpenAI, type a key, change routing, save.
    const connect = page.getByRole('button', { name: 'Connect OpenAI' });
    await connect.focus();
    await page.keyboard.press('Enter');
    const dialog = page.getByRole('dialog', { name: 'Connect OpenAI' });
    await expect(dialog.getByLabel('API key')).toBeFocused();
    await page.keyboard.type(`sk-proj-e2e-${unique()}-7777`);
    await page.keyboard.press('Tab');
    await expect(dialog.getByRole('combobox', { name: 'Data routing' })).toBeFocused();
    await page.keyboard.press('Enter');
    // Each key waits for the list it acts on: a key pressed before the listbox has opened (or
    // before the highlight has moved) is lost while the server is busy with other workers.
    await expect(page.getByRole('listbox')).toBeVisible();
    await page.keyboard.press('ArrowDown');
    await expect(page.getByRole('option', { name: 'UK only' })).toBeFocused();
    await page.keyboard.press('Enter');
    await expect(dialog.getByRole('combobox', { name: 'Data routing' })).toHaveText('UK only');
    await dialog.getByLabel('API key').focus();
    await page.keyboard.press('Enter');
    await expect(dialog).toHaveCount(0, SLOW);
    await expect(card(page, 'OpenAI').getByText('Connected', { exact: true })).toBeVisible();
    // Escape closes the confirmation and returns focus to its button.
    const disconnect = card(page, 'OpenAI').getByRole('button', { name: 'Disconnect OpenAI' });
    await disconnect.focus();
    await page.keyboard.press('Enter');
    await expect(page.getByRole('dialog', { name: 'Disconnect OpenAI?' })).toBeVisible();
    await page.keyboard.press('Escape');
    await expect(page.getByRole('dialog')).toHaveCount(0);
    await expect(disconnect).toBeFocused();

    for (const theme of ['Light', 'Dark'] as const) {
      await page.setViewportSize(DESKTOP);
      await setTheme(page, theme);
      for (const size of [DESKTOP, MOBILE]) {
        await page.setViewportSize(size);
        await openProviders(page, account);
        await expectNoAxeViolations(page);
        const width = await page.evaluate(() => document.documentElement.scrollWidth);
        expect(width).toBeLessThanOrEqual(size.width);
        await card(page, 'Google Gemini')
          .getByRole('button', { name: 'Connect Google Gemini' })
          .click();
        await expect(page.getByRole('dialog', { name: 'Connect Google Gemini' })).toBeVisible();
        await expectNoAxeViolations(page);
        await page.keyboard.press('Escape');
      }
    }
    await page.context().close();
  });
});
