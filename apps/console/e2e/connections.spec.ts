import { execFileSync } from 'node:child_process';
import { randomInt } from 'node:crypto';
import AxeBuilder from '@axe-core/playwright';
import { type Browser, expect, type Page, test } from '@playwright/test';
import { linkFromEmail } from './mailpit';

// BUILD_PLAN T7.10: outbound MCP connectors. An owner adds the stub PMS MCP server (run by
// playwright.config.ts) in Developers > Connections with the keyboard, sees its tools after the
// automatic test, enables both, overrides a risk tier; then adds the MCP tool to a flow from the
// builder palette and fills its arguments. axe in light and dark at 1440 px and 360 px on both
// pages. Needs the dev stack (Postgres migrated, Mailpit).

const PASSWORD = 'correct horse battery staple';
const SLOW = { timeout: 30_000 };
const DESKTOP = { width: 1440, height: 900 };
const MOBILE = { width: 360, height: 780 };
const OVERVIEW = /\/([a-z0-9-]+)\/(ws_[0-9a-z]{26})\/overview$/;
const CONTAINER = process.env.WEB_E2E_PG_CONTAINER ?? 'weir-dev-postgres-1';
const DATABASE = process.env.POSTGRES_DB ?? 'weir';
const STUB_URL = process.env.WEB_E2E_PMS_MCP_URL ?? 'http://127.0.0.1:4319/mcp';
const TYPEID_ALPHABET = '0123456789abcdefghjkmnpqrstvwxyz';
const unique = () => `${Date.now().toString(36)}${Math.random().toString(36).slice(2, 6)}`;
const octet = () => Math.floor(Math.random() * 254) + 1;

interface Account {
  slug: string;
  workspaceId: string;
  base: string;
}

function sql(query: string): string {
  return execFileSync(
    'docker',
    [
      'exec',
      '-i',
      CONTAINER,
      'psql',
      '-U',
      'postgres',
      '-d',
      DATABASE,
      '-v',
      'ON_ERROR_STOP=1',
      '-At',
    ],
    { input: query, encoding: 'utf8' },
  ).trim();
}

const literal = (value: string) => `'${value.replaceAll("'", "''")}'`;

/** A draft flow with an event trigger only, as the "New flow" dialog writes it. */
function addFlow(account: Account, name: string): string {
  let suffix = '0';
  for (let i = 0; i < 25; i += 1) suffix += TYPEID_ALPHABET[randomInt(TYPEID_ALPHABET.length)];
  const id = `flw_${suffix}`;
  const draft = {
    schemaVersion: 1,
    trigger: { kind: 'event', name: 'guest.message.received' },
    settings: { retries: 3, timeoutMinutes: 30, concurrency: 20, idempotency: '' },
    nodes: [
      {
        id: 'n1',
        type: 'trigger',
        name: 'Event: guest.message.received',
        x: 400,
        y: 40,
        cfg: { kind: 'event', name: 'guest.message.received' },
      },
    ],
    edges: [],
  };
  sql(
    `insert into flows (id, org_id, workspace_id, name, draft, draft_hash) select ${literal(id)}, id, ${literal(account.workspaceId)}, ${literal(name)}, ${literal(JSON.stringify(draft))}::jsonb, repeat('0', 64) from organisations where slug = ${literal(account.slug)};`,
  );
  return id;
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

async function createAccount(page: Page): Promise<Account> {
  const email = `connections-${unique()}@nqg.example`;
  await page.goto('/sign-up');
  await hydrated(page);
  await page.getByLabel('Full name').fill('Morgan West');
  await page.getByLabel('Work email').fill(email);
  await page.getByLabel('Password', { exact: true }).fill(PASSWORD);
  await page.getByRole('checkbox', { name: 'I agree to the' }).check();
  await page.getByRole('button', { name: 'Continue' }).click();
  await page.getByLabel('Organisation name').fill(`Connections ${unique()}`);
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
  const [, slug = '', workspaceId = ''] = OVERVIEW.exec(new URL(page.url()).pathname) ?? [];
  return { slug, workspaceId, base: `/${slug}/${workspaceId}` };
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

async function axeEverywhere(page: Page) {
  for (const theme of ['Light', 'Dark'] as const) {
    await page.setViewportSize(DESKTOP);
    await setTheme(page, theme);
    await expectNoAxeViolations(page);
    await page.setViewportSize(MOBILE);
    await expectNoAxeViolations(page);
    const overflow = await page.evaluate(
      () => document.documentElement.scrollWidth - document.documentElement.clientWidth,
    );
    expect(overflow).toBeLessThanOrEqual(1);
  }
  await page.setViewportSize(DESKTOP);
  await setTheme(page, 'Light');
}

test.describe('developers: MCP connections', () => {
  test.describe.configure({ mode: 'serial', timeout: 150_000 });

  let page: Page;
  let account: Account;

  test.beforeAll(async ({ browser }) => {
    test.setTimeout(150_000);
    page = await newPage(browser);
    account = await createAccount(page);
  });

  test.afterAll(async () => {
    await page?.context().close();
  });

  test('adds an MCP server with the keyboard, lists its tools and enables them', async () => {
    await page.goto(`${account.base}/developers/connections`);
    await hydrated(page);
    await expect(page.getByRole('link', { name: 'Connections' })).toHaveAttribute(
      'aria-current',
      'page',
    );
    await expect(page.getByRole('heading', { name: 'No connections yet' })).toBeVisible();
    await expectNoAxeViolations(page);

    await page.getByRole('button', { name: 'Add connection' }).focus();
    await page.keyboard.press('Enter');
    const dialog = page.getByRole('dialog', { name: 'Add connection' });
    await expect(dialog).toBeVisible();
    // A bad prefix is refused with the field's message.
    await dialog.getByLabel('Name').fill('Property system');
    await dialog.getByLabel('Contract prefix').fill('PMS!');
    await dialog.getByLabel('Server URL').fill(STUB_URL);
    await dialog.getByLabel('Token').fill('demo-pms-mcp-token');
    await dialog.getByRole('button', { name: 'Add and test' }).click();
    await expect(dialog.getByText(/lower case letters/)).toBeVisible(SLOW);
    await expect(dialog.getByLabel('Contract prefix')).toHaveAttribute('aria-invalid', 'true');

    await dialog.getByLabel('Contract prefix').fill('pms');
    await dialog.getByLabel('Contract prefix').press('Enter');
    await expect(dialog).toBeHidden(SLOW);

    const section = page.getByRole('listitem', { name: 'Property system' });
    await expect(section.getByText('Connected', { exact: true })).toBeVisible(SLOW);
    await expect(section.getByText('pms.get_availability')).toBeVisible();
    await expect(section.getByText('pms.create_hold')).toBeVisible();
    await expect(section.getByText('Read-only')).toBeVisible();
    await expect(section.getByText('Destructive')).toBeVisible();

    const enableRead = section.getByRole('switch', { name: 'Enable pms.get_availability' });
    await enableRead.focus();
    await page.keyboard.press('Space');
    await expect(enableRead).toBeChecked(SLOW);
    const enableHold = section.getByRole('switch', { name: 'Enable pms.create_hold' });
    await enableHold.click();
    await expect(enableHold).toBeChecked(SLOW);
    const approval = section.getByRole('switch', {
      name: 'Require approval for agents calling pms.create_hold',
    });
    await approval.click();
    await expect(approval).toBeChecked(SLOW);

    // The admin overrides the tier the hints suggest.
    await section.getByRole('combobox', { name: 'Risk tier of pms.get_availability' }).click();
    await page.getByRole('option', { name: 'Medium' }).click();
    await expect(
      section.getByRole('combobox', { name: 'Risk tier of pms.get_availability' }),
    ).toHaveText('Medium', SLOW);
    await section.getByRole('combobox', { name: 'Risk tier of pms.get_availability' }).click();
    await page.getByRole('option', { name: 'Suggested (Low)' }).click();
    await expect(
      section.getByRole('combobox', { name: 'Risk tier of pms.get_availability' }),
    ).toHaveText('Suggested (Low)', SLOW);

    // The tools are contracts now.
    expect(
      sql(
        `select string_agg(name || ':' || risk, ',' order by name) from contracts where workspace_id = ${literal(account.workspaceId)} and name like 'pms.%';`,
      ),
    ).toBe('pms.create_hold:high,pms.get_availability:low');

    await page.reload();
    await hydrated(page);
    await expect(page.getByRole('listitem', { name: 'Property system' })).toBeVisible();
    await axeEverywhere(page);
  });

  test('renames a connection and replaces its token, then deletes it with a typed confirmation', async () => {
    await page.goto(`${account.base}/developers/connections`);
    await hydrated(page);

    // Errors from a failed add do not come back when the dialog opens again.
    await page.getByRole('button', { name: 'Add connection' }).click();
    let dialog = page.getByRole('dialog', { name: 'Add connection' });
    await dialog.getByRole('button', { name: 'Add and test' }).click();
    await expect(dialog.getByLabel('Name')).toHaveAttribute('aria-invalid', 'true', SLOW);
    await expect(dialog.getByLabel('Name')).toBeFocused();
    await dialog.getByLabel('Name').fill('Abc');
    await expect(dialog.getByLabel('Name')).not.toHaveAttribute('aria-invalid', 'true');
    await dialog.getByRole('button', { name: 'Cancel' }).click();
    await page.getByRole('button', { name: 'Add connection' }).click();
    dialog = page.getByRole('dialog', { name: 'Add connection' });
    await expect(dialog.locator('[aria-invalid="true"]')).toHaveCount(0);
    await dialog.getByRole('button', { name: 'Cancel' }).click();

    // A name-only change is not re-tested.
    await page.getByRole('button', { name: 'Edit Property system' }).click();
    dialog = page.getByRole('dialog', { name: 'Edit connection' });
    await expect(dialog.getByText('pms.*')).toBeVisible();
    await expect(dialog.getByText('Bearer token')).toBeVisible();
    await dialog.getByLabel('Name').fill('Property management');
    await dialog.getByRole('button', { name: 'Save', exact: true }).click();
    await expect(dialog).toBeHidden(SLOW);
    await expect(page.getByText('Connection updated')).toBeVisible(SLOW);
    const section = page.getByRole('listitem', { name: 'Property management' });
    await expect(section).toBeVisible();

    // Replacing the token tests the connection straight away.
    await section.getByRole('button', { name: 'Edit Property management' }).click();
    dialog = page.getByRole('dialog', { name: 'Edit connection' });
    await dialog.getByRole('switch', { name: 'Replace credentials' }).click();
    await dialog.getByLabel('New token').fill('demo-pms-mcp-token');
    await expectNoAxeViolations(page);
    await dialog.getByRole('button', { name: 'Save and test' }).click();
    await expect(dialog).toBeHidden(SLOW);
    await expect(section.getByText('Connected', { exact: true })).toBeVisible(SLOW);
    const updates = sql(
      `select string_agg(summary, '|' order by seq) from ledger_entries where workspace_id = ${literal(account.workspaceId)} and type = 'connection.updated' and summary like 'MCP connection %updated';`,
    );
    expect(updates).toBe(
      'MCP connection “Property management” updated|MCP connection “Property management” updated',
    );
    expect(updates).not.toContain('demo-pms-mcp-token');

    // Two tools are enabled, so the name must be typed.
    await section.getByRole('button', { name: 'Delete Property management' }).click();
    const confirm = page.getByRole('dialog', { name: 'Delete Property management?' });
    await expect(confirm.getByRole('button', { name: 'Delete connection' })).toBeDisabled();
    const typed = confirm.getByLabel('Type Property management to confirm');
    await typed.fill('Property');
    await typed.press('Enter');
    await expect(typed).toHaveAttribute('aria-invalid', 'true');
    await expect(typed).toBeFocused();
    await confirm.getByRole('button', { name: 'Cancel' }).click();
    await expect(confirm).toBeHidden();
    await expect(section).toBeVisible();
  });

  test('adds an MCP tool step from the builder palette and fills its arguments', async () => {
    // The previous test renamed the connection.
    const id = addFlow(account, 'Availability');
    await page.goto(`${account.base}/flows/${id}`);
    await hydrated(page);
    await expect(
      page.getByRole('button', { name: 'Trigger: Event: guest.message.received' }),
    ).toBeVisible(SLOW);
    await page.getByRole('button', { name: 'Trigger: Event: guest.message.received' }).click();

    const palette = page.getByRole('complementary', { name: 'Step palette' });
    const entry = palette.getByRole('button', { name: /^Get availability/ });
    await expect(entry).toBeVisible(SLOW);
    await entry.focus();
    await page.keyboard.press('Enter');
    const added = page.getByRole('button', { name: 'MCP tool: Get availability' });
    await expect(added).toBeVisible(SLOW);

    const inspector = page.getByRole('complementary', { name: 'Inspector' });
    await expect(inspector.getByText('On Property management, read-only')).toBeVisible();
    await expect(inspector.getByText('From', { exact: true })).toBeVisible();
    await expect(inspector.getByText('Building (optional)')).toBeVisible();

    await page.getByRole('button', { name: 'Save draft' }).click();
    await expect
      .poll(() =>
        sql(
          `select n->>'type' || ':' || (n->'cfg'->>'contract') from flows, jsonb_array_elements(draft->'nodes') n where id = ${literal(id)} and n->>'type' = 'mcp';`,
        ),
      )
      .toBe('mcp:pms.get_availability');

    await axeEverywhere(page);
  });
});
