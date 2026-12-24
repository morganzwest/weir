import AxeBuilder from '@axe-core/playwright';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import { type Browser, expect, type Page, test } from '@playwright/test';
import { linkFromEmail } from './mailpit';

// BUILD_PLAN T7.8: Developers > MCP server (FR-111, FR-33, D-13, D-41, D-164). An owner creates
// guest.checkin.early_request and a contracts:call key, sees the contract as the tool
// guest_checkin_early_request, runs the live handshake test with the keyboard (a wrong key is
// refused inline), copies a client config, then an MCP SDK client calls the tool against the real
// api and the event shows in Events with source MCP. axe in light and dark at 1440 px and 360 px.
// Needs the dev stack: Postgres migrated, Mailpit (see live.spec.ts).

const PASSWORD = 'correct horse battery staple';
const SLOW = { timeout: 20_000 };
const DESKTOP = { width: 1440, height: 900 };
const MOBILE = { width: 360, height: 780 };
const OVERVIEW = /\/([a-z0-9-]+)\/(ws_[0-9a-z]{26})\/overview$/;
const API_URL = process.env.WEB_E2E_API_URL ?? 'http://127.0.0.1:3101';
const CONTRACT = 'guest.checkin.early_request';
const TOOL = 'guest_checkin_early_request';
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
    permissions: ['clipboard-read', 'clipboard-write'],
    extraHTTPHeaders: { 'x-forwarded-for': `10.${octet()}.${octet()}.${octet()}` },
  });
  return context.newPage();
}

async function createAccount(page: Page) {
  const email = `mcp-${unique()}@nqg.example`;
  await page.goto('/sign-up');
  await hydrated(page);
  await page.getByLabel('Full name').fill('Morgan West');
  await page.getByLabel('Work email').fill(email);
  await page.getByLabel('Password', { exact: true }).fill(PASSWORD);
  await page.getByRole('checkbox', { name: 'I agree to the' }).check();
  await page.getByRole('button', { name: 'Continue' }).click();
  // The four-step sign-up wizard (T7.5, D-163): organisation, region, providers, invites.
  await page.getByLabel('Organisation name').fill(`MCP ${unique()}`);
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
  return { base: `/${slug}/${ws}`, ws };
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

const toastWith = (page: Page, text: string | RegExp) =>
  page.getByRole('region', { name: /Messages/ }).getByText(text);

test.describe('developers: MCP server', () => {
  test.describe.configure({ mode: 'serial', timeout: 150_000 });

  let page: Page;
  let base: string;
  let ws: string;
  let secret: string;

  test.beforeAll(async ({ browser }) => {
    page = await newPage(browser);
    ({ base, ws } = await createAccount(page));
  });

  test.afterAll(async () => {
    await page.context().close();
  });

  test('sets up a contract and a contracts:call key', async () => {
    await page.goto(`${base}/contracts`);
    await hydrated(page);
    await page.getByRole('button', { name: 'Create a contract' }).click();
    const contract = page.getByRole('dialog', { name: 'New contract' });
    await contract.getByLabel('Name', { exact: true }).fill(CONTRACT);
    await contract.getByLabel('Title').fill('Request early check-in');
    await contract.getByRole('button', { name: 'Create contract' }).click();
    await expect(toastWith(page, 'Contract created')).toBeVisible(SLOW);

    await page.goto(`${base}/developers/api-keys`);
    await hydrated(page);
    await page.getByRole('button', { name: 'Create key' }).click();
    const dialog = page.getByRole('dialog', { name: 'Create API key' });
    await dialog.getByLabel('Name').fill('Claude Desktop');
    await dialog.getByRole('checkbox', { name: /contracts:call/ }).check();
    await dialog.getByRole('button', { name: 'Create key' }).click();
    const shown = page.getByRole('dialog', { name: 'Copy your key now' });
    await expect(shown).toBeVisible(SLOW);
    secret = await shown.getByRole('textbox', { name: 'API key' }).inputValue();
    await shown.getByRole('button', { name: 'I’ve stored it' }).click();
  });

  test('shows the endpoint, the tools and the client configuration', async () => {
    await page.getByRole('link', { name: 'MCP server' }).click();
    await expect(page).toHaveURL(/\/developers\/mcp$/, SLOW);
    await hydrated(page);
    await expect(page.getByText('Workspace MCP server')).toBeVisible();
    await expect(page.getByRole('button', { name: /^Copy endpoint / })).toContainText(
      `/v1/mcp/${ws}`,
    );
    await expect(page.getByText('Streamable HTTP')).toBeVisible();
    await expect(
      page.getByText('1 contract, filtered by each key’s allowed contracts'),
    ).toBeVisible();
    const tools = page.getByRole('list', { name: 'Tools exposed' });
    await expect(tools.getByRole('link')).toHaveCount(1);
    await expect(tools).toContainText(TOOL);
    await expect(tools).toContainText('Request early check-in');

    await expect(page.getByRole('region', { name: 'Claude Desktop config' })).toContainText(
      'mcp-remote',
    );
    await page.getByRole('tab', { name: 'Claude Code' }).click();
    await expect(page.getByRole('region', { name: 'Claude Code config' })).toContainText(
      'claude mcp add --transport http weir',
    );
    await page.getByRole('button', { name: 'Copy Claude Code config' }).click();
    await expect(toastWith(page, 'Config copied')).toBeVisible();
  });

  test('runs the handshake test with the keyboard', async () => {
    await page.getByRole('button', { name: 'Test handshake' }).focus();
    await page.keyboard.press('Enter');
    const dialog = page.getByRole('dialog', { name: 'Test handshake' });
    await expect(dialog).toBeVisible();
    await expect(dialog.getByLabel('API key')).toBeFocused();
    await page.keyboard.type(`cdt_${'x'.repeat(40)}`);
    await page.keyboard.press('Enter');
    await expect(dialog.getByRole('alert')).toContainText('The API key was not accepted.', SLOW);
    await expectNoAxeViolations(page);

    await dialog.getByLabel('API key').fill(secret);
    await page.keyboard.press('Enter');
    await expect(dialog).toHaveCount(0, SLOW);
    await expect(toastWith(page, 'Handshake OK')).toBeVisible();
    await expect(
      toastWith(page, /initialize → tools\/list returned 1 tool in \d+ ms/),
    ).toBeVisible();
    await expect(page.getByText('Handshake OK').first()).toBeVisible();
    // The key is never on the page.
    await expect(page.getByText(secret)).toHaveCount(0);
  });

  test('an MCP client calls the tool and the event shows with source MCP', async () => {
    const client = new Client({ name: 'e2e', version: '1.0.0' });
    await client.connect(
      new StreamableHTTPClientTransport(new URL(`${API_URL}/v1/mcp/${ws}`), {
        requestInit: { headers: { Authorization: `Bearer ${secret}` } },
      }),
    );
    try {
      const result = await client.callTool({
        name: TOOL,
        arguments: { reservationId: 'AA-24811' },
      });
      expect(result.structuredContent).toMatchObject({ status: 'accepted' });
    } finally {
      await client.close();
    }

    await page.goto(`${base}/events`);
    await hydrated(page);
    const row = page.getByRole('row', { name: new RegExp(CONTRACT.replaceAll('.', '\\.')) });
    await expect(row.first()).toBeVisible(SLOW);
    // The source is the key (D-86's label) with the MCP kind's plug icon.
    await expect(
      row.first().locator('[data-slot="source-label"]').filter({ visible: true }),
    ).toHaveAttribute('data-kind', 'mcp');
  });

  test('has no axe violations in light and dark at 1440 px and 360 px', async () => {
    for (const theme of ['Light', 'Dark'] as const) {
      await page.setViewportSize(DESKTOP);
      await page.goto(`${base}/developers/mcp`);
      await hydrated(page);
      await setTheme(page, theme);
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
