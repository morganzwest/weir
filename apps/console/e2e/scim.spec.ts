import AxeBuilder from '@axe-core/playwright';
import { type Browser, expect, type Page, test } from '@playwright/test';
import { linkFromEmail } from './mailpit';

// BUILD_PLAN T7.4: Settings > Security, Provisioning (SCIM) (D-338) (FR-13, ADR 0003). An owner generates
// the SCIM token with the keyboard and copies it from the show-once dialog; the identity provider
// (fetch to the api) provisions a user and pushes a group with them in it; the owner maps the group
// to Builder from the keyboard and the member's role follows; the token is rotated (both work) and
// the old one revoked (401). axe in light and dark at 1440 px and 360 px. Needs the dev stack:
// Postgres migrated, Mailpit (see live.spec.ts).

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
  const email = `scim-${unique()}@nqg.example`;
  await page.goto('/sign-up');
  await hydrated(page);
  await page.getByLabel('Full name').fill('Morgan West');
  await page.getByLabel('Work email').fill(email);
  await page.getByLabel('Password', { exact: true }).fill(PASSWORD);
  await page.getByRole('checkbox', { name: 'I agree to the' }).check();
  await page.getByRole('button', { name: 'Continue' }).click();
  await page.getByLabel('Organisation name').fill(`Scim ${unique()}`);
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

function scim(token: string, method: string, path: string, body?: unknown) {
  return fetch(`${API_URL}/scim/v2${path}`, {
    method,
    headers: {
      authorization: `Bearer ${token}`,
      ...(body === undefined ? {} : { 'content-type': 'application/scim+json' }),
    },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  });
}

const card = (page: Page) =>
  page.locator('[data-slot="card"]', {
    has: page.getByRole('heading', { name: 'Provisioning (SCIM)' }),
  });

async function readToken(page: Page): Promise<string> {
  const dialog = page.getByRole('dialog', { name: 'Copy your SCIM token now' });
  await expect(dialog).toBeVisible(SLOW);
  const token = await dialog.getByRole('textbox', { name: 'SCIM token' }).inputValue();
  expect(token).toMatch(/^scim_[A-Za-z0-9_-]{43}$/);
  await dialog.getByRole('button', { name: 'I’ve stored it' }).click();
  await expect(dialog).toHaveCount(0);
  return token;
}

test.describe('settings: SCIM provisioning', () => {
  test.describe.configure({ mode: 'serial', timeout: 120_000 });

  let page: Page;
  let base: string;
  let token: string;
  let groupId: string;

  test.beforeAll(async ({ browser }) => {
    test.setTimeout(120_000);
    page = await newPage(browser);
    base = await createAccount(page);
  });

  test.afterAll(async () => {
    await page.context().close();
  });

  test('generates the token with the keyboard and shows it once', async () => {
    await page.goto(`${base}/settings/security`);
    await hydrated(page);
    await expect(card(page).getByRole('textbox', { name: 'SCIM base URL' })).toHaveValue(
      /\/scim\/v2$/,
    );
    await expect(card(page).getByRole('heading', { name: 'No groups yet' })).toBeVisible();
    await card(page).getByRole('button', { name: 'Generate token' }).focus();
    await page.keyboard.press('Enter');
    token = await readToken(page);
    const tokens = card(page).getByRole('table', { name: 'SCIM tokens' });
    await expect(tokens.getByRole('row')).toHaveCount(2);
    await expect(tokens).toContainText(`${token.slice(0, 12)}…`);
    await expect(tokens).toContainText('Active');
    expect((await scim(token, 'GET', '/Users')).status).toBe(200);
  });

  test('maps a pushed group to a role from the keyboard and the member follows', async () => {
    const user = await scim(token, 'POST', '/Users', {
      schemas: ['urn:ietf:params:scim:schemas:core:2.0:User'],
      userName: `pushed-${unique()}@nqg.example`,
      name: { givenName: 'Priya', familyName: 'Shah' },
      active: true,
    });
    expect(user.status).toBe(201);
    const memberId = ((await user.json()) as { id: string }).id;
    const group = await scim(token, 'POST', '/Groups', {
      schemas: ['urn:ietf:params:scim:schemas:core:2.0:Group'],
      displayName: 'Ops builders',
      members: [{ value: memberId }],
    });
    expect(group.status).toBe(201);
    groupId = ((await group.json()) as { id: string }).id;

    await page.reload();
    await hydrated(page);
    const groups = card(page).getByRole('table', { name: 'SCIM groups' });
    const row = groups.getByRole('row', { name: /Ops builders/ });
    await expect(row).toContainText('1');
    const select = row.getByRole('combobox', { name: 'Role for Ops builders' });
    await expect(select).toHaveText('No role');
    await select.focus();
    await page.keyboard.press('Enter');
    await page.getByRole('option', { name: 'Builder' }).focus();
    await page.keyboard.press('Enter');
    await expect(page.getByText('Ops builders now maps to Builder')).toBeVisible(SLOW);
    await expect(page.getByText('1 member’s role updated.')).toBeVisible();
    await expect(select).toHaveText('Builder');

    const after = await scim(token, 'GET', `/Users/${memberId}`);
    expect(((await after.json()) as { groups: { value: string }[] }).groups[0]?.value).toBe(
      groupId,
    );
    await page.reload();
    await hydrated(page);
    await expect(page.getByRole('row', { name: /Priya Shah/ })).toContainText('Builder');
  });

  test('passes axe in light and dark at desktop and mobile widths', async () => {
    for (const theme of ['Light', 'Dark'] as const) {
      await page.setViewportSize(DESKTOP);
      await setTheme(page, theme);
      await card(page).scrollIntoViewIfNeeded();
      await expectNoAxeViolations(page);
      await page.setViewportSize(MOBILE);
      await expect(card(page).getByRole('table', { name: 'SCIM groups' })).toBeVisible();
      await expectNoAxeViolations(page);
    }
    await page.setViewportSize(DESKTOP);
    await setTheme(page, 'Light');
  });

  test('rotates with an overlapping token and revokes the old one', async () => {
    await card(page).getByRole('button', { name: 'Rotate' }).click();
    const next = await readToken(page);
    expect((await scim(next, 'GET', '/Groups')).status).toBe(200);
    expect((await scim(token, 'GET', '/Groups')).status).toBe(200);

    const oldRow = card(page)
      .getByRole('table', { name: 'SCIM tokens' })
      .getByRole('row', { name: new RegExp(token.slice(0, 12)) });
    await oldRow.getByRole('button', { name: 'Revoke' }).click();
    const confirm = page.getByRole('dialog', { name: /^Revoke scim_/ });
    await expect(confirm).toContainText('stops provisioning until you give it a new token');
    await confirm.getByRole('button', { name: 'Revoke token' }).click();
    await expect(page.getByText('SCIM token revoked')).toBeVisible(SLOW);
    await expect(oldRow).toContainText('Revoked');
    expect((await scim(token, 'GET', '/Groups')).status).toBe(401);
    expect((await scim(next, 'GET', `/Groups/${groupId}`)).status).toBe(200);
  });
});
