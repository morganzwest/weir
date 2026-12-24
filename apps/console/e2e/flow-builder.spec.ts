import { execFileSync } from 'node:child_process';
import { randomInt } from 'node:crypto';
import AxeBuilder from '@axe-core/playwright';
import { type Browser, expect, type Locator, type Page, test } from '@playwright/test';
import { linkFromEmail } from './mailpit';

// BUILD_PLAN T5.1 and T5.2: the flow builder's store and canvas (SPEC FR-62, FR-65, prototype
// build-pages §3, D-143). Drag a step from the palette, connect it, delete it and undo; select
// steps from the keyboard and add after the selection; save the draft and the reload prompt when
// someone else saved first; axe in light and dark at 1440 px and 360 px. Flows are written into
// the database because the Flows list arrives with T5.5. Needs the dev stack and Docker.

const PASSWORD = 'correct horse battery staple';
const SLOW = { timeout: 30_000 };
const DESKTOP = { width: 1440, height: 900 };
const MOBILE = { width: 360, height: 780 };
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

function stored(id: string): { revision: number; nodes: number; edges: number } {
  const [revision, nodes, edges] = sql(
    `select draft_revision, jsonb_array_length(draft->'nodes'), jsonb_array_length(draft->'edges') from flows where id = ${literal(id)};`,
  ).split('|');
  return { revision: Number(revision), nodes: Number(nodes), edges: Number(edges) };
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
const handle = (page: Page, nodeId: string, kind: 'source' | 'target') =>
  page.locator(`.react-flow__node[data-id="${nodeId}"] .react-flow__handle.${kind}`).first();

async function dragBetween(page: Page, from: Locator, to: Locator) {
  const a = await from.boundingBox();
  const b = await to.boundingBox();
  if (!a || !b) throw new Error('handle not visible');
  await page.mouse.move(a.x + a.width / 2, a.y + a.height / 2);
  await page.mouse.down();
  await page.mouse.move(b.x + b.width / 2, b.y + b.height / 2 - 10, { steps: 8 });
  await page.mouse.move(b.x + b.width / 2, b.y + b.height / 2, { steps: 4 });
  await page.mouse.up();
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

test.describe('Flow builder', () => {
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

  test('drags a step on, connects it, deletes it, undoes and saves the draft', async () => {
    const id = addFlow(account, 'Guest replies');
    await openBuilder(page, account, id);
    await expect(page.getByRole('textbox', { name: 'Flow name' })).toHaveValue('Guest replies');

    const pane = page.locator('.react-flow__pane');
    const box = await pane.boundingBox();
    if (!box) throw new Error('canvas not visible');
    await page
      .getByRole('complementary', { name: 'Step palette' })
      .getByRole('button', { name: /^Emit event/ })
      .dragTo(pane, { targetPosition: { x: box.width / 2, y: box.height - 120 } });
    const emit = step(page, 'Emit event: Emit event');
    await expect(emit).toBeVisible();
    await expect(page.locator('.react-flow__edge')).toHaveCount(0);

    await dragBetween(page, handle(page, 'n1', 'source'), handle(page, 'n2', 'target'));
    await expect(
      page.getByRole('button', {
        name: 'Connection from Event: guest.message.received to Emit event',
      }),
    ).toBeVisible();

    await emit.click();
    await expect(emit).toHaveAttribute('aria-pressed', 'true');
    await page.keyboard.press('Delete');
    await expect(emit).toHaveCount(0);
    await expect(page.getByText('Deleted “Emit event”')).toBeVisible();
    await expect(page.locator('.react-flow__edge')).toHaveCount(0);

    await page.keyboard.press('ControlOrMeta+z');
    await expect(emit).toBeVisible();
    await expect(page.locator('.react-flow__edge')).toHaveCount(1);
    await expect(page.getByText('Unpublished changes')).toBeVisible();

    await page.keyboard.press('ControlOrMeta+s');
    await expect(page.getByText('Draft saved')).toBeVisible();
    await expect.poll(() => stored(id)).toEqual({ revision: 2, nodes: 2, edges: 1 });
  });

  test('selects from the keyboard, adds after the selection and duplicates', async () => {
    const id = addFlow(account, 'Keyboard flow');
    await openBuilder(page, account, id);
    const trigger = step(page, 'Trigger: Event: guest.message.received');
    await trigger.focus();
    await page.keyboard.press('Enter');
    await expect(trigger).toHaveAttribute('aria-pressed', 'true');
    const inspector = page.getByRole('complementary', { name: 'Inspector' });
    await expect(inspector.getByText(/^Trigger\s*·\s*n1$/)).toBeVisible();

    // Click to add: after the selected step, connected from its free port, then selected.
    const delay = page
      .getByRole('complementary', { name: 'Step palette' })
      .getByRole('button', { name: /^Delay/ });
    await delay.focus();
    await page.keyboard.press('Enter');
    const added = step(page, 'Delay: Delay');
    await expect(added).toHaveAttribute('aria-pressed', 'true');
    await expect(
      page.getByRole('button', { name: 'Connection from Event: guest.message.received to Delay' }),
      // A straight vertical edge has a zero-width box, so attached rather than visible.
    ).toBeAttached();

    await added.focus();
    await page.keyboard.press('ControlOrMeta+d');
    await expect(step(page, 'Delay: Delay (copy)')).toHaveAttribute('aria-pressed', 'true');
    await page.keyboard.press('Escape');
    await expect(step(page, 'Delay: Delay (copy)')).toHaveAttribute('aria-pressed', 'false');

    // The trigger can't be deleted.
    await trigger.focus();
    await page.keyboard.press('Enter');
    await page.keyboard.press('Delete');
    await expect(page.getByText('The trigger can’t be deleted')).toBeVisible();
    await expect(trigger).toBeVisible();
  });

  test('offers to reload when someone else saved first', async () => {
    const id = addFlow(account, 'Two editors');
    await openBuilder(page, account, id);
    // Another editor saves: the stored revision moves on.
    sql(`update flows set draft_revision = draft_revision + 1 where id = ${literal(id)};`);
    await page
      .getByRole('complementary', { name: 'Step palette' })
      .getByRole('button', { name: /^HTTP request/ })
      .click();
    await expect(step(page, 'HTTP request: HTTP request')).toBeVisible();
    await page.getByRole('button', { name: 'Save draft' }).click();
    const dialog = page.getByRole('dialog', { name: 'This draft changed elsewhere' });
    await expect(dialog).toBeVisible();
    await dialog.getByRole('button', { name: 'Reload draft' }).click();
    await expect(dialog).toHaveCount(0);
    await expect(step(page, 'HTTP request: HTTP request')).toHaveCount(0);
    expect(stored(id)).toEqual({ revision: 2, nodes: 1, edges: 0 });
    // Saving again now uses the reloaded revision.
    await page
      .getByRole('complementary', { name: 'Step palette' })
      .getByRole('button', { name: /^HTTP request/ })
      .click();
    await page.keyboard.press('ControlOrMeta+s');
    await expect(page.getByText('Draft saved')).toBeVisible();
    await expect.poll(() => stored(id).revision).toBe(3);
  });

  test('passes axe in light and dark at desktop and mobile widths', async () => {
    const id = addFlow(account, 'Accessible flow');
    for (const theme of ['Light', 'Dark'] as const) {
      await page.setViewportSize(DESKTOP);
      await openBuilder(page, account, id);
      await setTheme(page, theme);
      await step(page, 'Trigger: Event: guest.message.received').click();
      await expectNoAxeViolations(page);

      await page.setViewportSize(MOBILE);
      await openBuilder(page, account, id);
      await expectNoAxeViolations(page);
      await page.getByRole('button', { name: 'Show step palette' }).click();
      await expect(page.getByRole('complementary', { name: 'Step palette' })).toBeVisible();
      await expectNoAxeViolations(page);
      expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(
        MOBILE.width,
      );
    }
  });
});
