import { execFileSync } from 'node:child_process';
import { randomInt } from 'node:crypto';
import AxeBuilder from '@axe-core/playwright';
import { type Browser, expect, type Page, test } from '@playwright/test';
import { linkFromEmail } from './mailpit';

// BUILD_PLAN T5.2 (SPEC FR-62, D-157): right-click menus on the flow canvas. Adds a step at
// the pointer from the canvas menu, connects from a port menu, inserts a step into a connection,
// duplicates and deletes from a step's menu, finds the trigger's Delete disabled with the reason,
// opens a step's menu with Shift+F10 and runs axe with a menu open. Needs the dev stack and Docker.

const PASSWORD = 'correct horse battery staple';
const SLOW = { timeout: 30_000 };
const DESKTOP = { width: 1440, height: 900 };
const OVERVIEW = /\/([a-z0-9-]+)\/(ws_[0-9a-z]{26})\/overview$/;
const CONTAINER = process.env.WEB_E2E_PG_CONTAINER ?? 'weir-dev-postgres-1';
const DATABASE = process.env.POSTGRES_DB ?? 'weir';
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

function flowId(): string {
  let suffix = '0';
  for (let i = 0; i < 25; i += 1) suffix += TYPEID_ALPHABET[randomInt(TYPEID_ALPHABET.length)];
  return `flw_${suffix}`;
}

/** A draft flow with an event trigger only, written as the T5.5 "New flow" dialog would. */
function addFlow(account: Account, name: string): string {
  const id = flowId();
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
  const email = `flows-${unique()}@nqg.example`;
  await page.goto('/sign-up');
  await hydrated(page);
  await page.getByLabel('Full name').fill('Morgan West');
  await page.getByLabel('Work email').fill(email);
  await page.getByLabel('Password', { exact: true }).fill(PASSWORD);
  await page.getByRole('checkbox', { name: 'I agree to the' }).check();
  await page.getByRole('button', { name: 'Continue' }).click();
  await page.getByLabel('Organisation name').fill(`Flows ${unique()}`);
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

async function openBuilder(page: Page, account: Account, id: string) {
  await page.goto(`${account.base}/flows/${id}`);
  await hydrated(page);
  await expect(
    page.getByRole('button', { name: 'Trigger: Event: guest.message.received' }),
  ).toBeVisible(SLOW);
}

const step = (page: Page, name: string) => page.getByRole('button', { name, exact: true });

async function expectNoAxeViolations(page: Page) {
  const { violations } = await new AxeBuilder({ page }).analyze();
  expect(
    violations.map((v) => ({ rule: v.id, targets: v.nodes.map((n) => n.target.join(' ')) })),
  ).toEqual([]);
}

const menu = (page: Page, name: string) => page.getByRole('menu', { name, exact: true });
const item = (page: Page, name: string | RegExp) =>
  page.getByRole('menuitem', typeof name === 'string' ? { name, exact: true } : { name });

async function centre(page: Page, selector: string) {
  const box = await page.locator(selector).boundingBox();
  if (!box) throw new Error(`${selector} not visible`);
  return { x: box.x + box.width / 2, y: box.y + box.height / 2 };
}

test.describe('Flow canvas context menus', () => {
  test.describe.configure({ mode: 'serial', timeout: 120_000 });
  let page: Page;
  let account: Account;

  test.beforeAll(async ({ browser }) => {
    test.setTimeout(180_000);
    page = await newPage(browser);
    account = await createAccount(page);
  });

  test.afterAll(async () => {
    await page?.context().close();
  });

  test('adds, connects, inserts, duplicates and deletes from the menus', async () => {
    const id = addFlow(account, 'Menu flow');
    await openBuilder(page, account, id);

    // The canvas menu adds a step where it was opened.
    const pane = page.locator('.react-flow__pane');
    const box = await pane.boundingBox();
    if (!box) throw new Error('canvas not visible');
    const point = { x: box.x + box.width / 2 + 200, y: box.y + box.height - 160 };
    await page.mouse.click(point.x, point.y, { button: 'right' });
    await expect(menu(page, 'Canvas')).toBeVisible();
    await expect(item(page, /^Paste/)).toBeDisabled();
    await item(page, 'Add step here').hover();
    await item(page, 'Delay').click();
    const delay = step(page, 'Delay: Delay');
    await expect(delay).toBeVisible();
    await expect(menu(page, 'Canvas')).toHaveCount(0);
    const placed = await centre(page, '.react-flow__node[data-id="n2"]');
    expect(Math.abs(placed.x - point.x)).toBeLessThan(40);
    expect(Math.abs(placed.y - point.y)).toBeLessThan(40);

    // A port menu connects the trigger to the new step.
    await page
      .locator('.react-flow__node[data-id="n1"] .react-flow__handle.source')
      .click({ button: 'right' });
    await expect(menu(page, 'Output')).toBeVisible();
    await item(page, 'Connect to existing step').hover();
    await item(page, 'Delay').click();
    await expect(
      page.getByRole('button', { name: 'Connection from Event: guest.message.received to Delay' }),
    ).toBeAttached();

    // A connection menu splices a step in, keeping both ends connected.
    const from = await centre(page, '.react-flow__node[data-id="n1"] .react-flow__handle.source');
    const to = await centre(page, '.react-flow__node[data-id="n2"] .react-flow__handle.target');
    await page.mouse.click((from.x + to.x) / 2, (from.y + to.y) / 2, { button: 'right' });
    await expect(menu(page, 'Connection')).toBeVisible();
    await item(page, 'Insert step here').hover();
    // The submenu's own search box (the palette has one with the same name).
    await page.getByRole('menu').getByRole('searchbox', { name: 'Find a step' }).fill('emit');
    await item(page, 'Emit event').click();
    await expect(step(page, 'Emit event: Emit event')).toBeVisible();
    await expect(
      page.getByRole('button', {
        name: 'Connection from Event: guest.message.received to Emit event',
      }),
    ).toBeAttached();
    await expect(
      page.getByRole('button', { name: 'Connection from Emit event to Delay' }),
    ).toBeAttached();

    // A step menu duplicates and deletes.
    await delay.click({ button: 'right' });
    await expect(menu(page, 'Delay')).toBeVisible();
    await item(page, /^Duplicate/).click();
    const copy = step(page, 'Delay: Delay (copy)');
    await expect(copy).toBeVisible();
    await copy.click({ button: 'right' });
    await item(page, /^Delete step/).click();
    await expect(copy).toHaveCount(0);
    await expect(page.getByText('Deleted “Delay (copy)”')).toBeVisible();

    // The trigger can't be deleted: the item says why.
    await step(page, 'Trigger: Event: guest.message.received').click({ button: 'right' });
    await expect(menu(page, 'Event: guest.message.received')).toBeVisible();
    const remove = item(page, /^Delete step/);
    await expect(remove).toBeDisabled();
    await expect(remove).toHaveAttribute(
      'title',
      'Every flow needs a trigger. Change its type instead.',
    );
    await page.keyboard.press('Escape');
    await expect(page.getByRole('menu')).toHaveCount(0);
  });

  test('opens from the keyboard and passes axe with a menu open', async () => {
    const id = addFlow(account, 'Keyboard menu flow');
    await openBuilder(page, account, id);
    const trigger = step(page, 'Trigger: Event: guest.message.received');
    await trigger.focus();
    await page.keyboard.press('Shift+F10');
    await expect(menu(page, 'Event: guest.message.received')).toBeVisible();
    await expect(item(page, 'Edit trigger')).toBeFocused();
    await page.keyboard.press('Escape');
    await expect(page.getByRole('menu')).toHaveCount(0);
    await expect(trigger).toBeFocused();

    // The canvas itself takes focus and opens its menu from the keyboard too.
    await page.getByRole('application', { name: 'Flow canvas' }).focus();
    await page.keyboard.press('Shift+F10');
    await expect(menu(page, 'Canvas')).toBeVisible();
    await page.keyboard.press('Escape');

    const pane = page.locator('.react-flow__pane');
    const box = await pane.boundingBox();
    if (!box) throw new Error('canvas not visible');
    await page.mouse.click(box.x + 120, box.y + box.height - 160, { button: 'right' });
    await expect(menu(page, 'Canvas')).toBeVisible();
    await expectNoAxeViolations(page);
    await page.keyboard.press('Escape');
  });
});
