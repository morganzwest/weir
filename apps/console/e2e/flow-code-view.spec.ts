import { execFileSync } from 'node:child_process';
import { randomInt } from 'node:crypto';
import AxeBuilder from '@axe-core/playwright';
import { type Browser, expect, type Page, test } from '@playwright/test';
import { linkFromEmail } from './mailpit';

// BUILD_PLAN T5.6 (SPEC FR-63, build-pages §3.12, D-186): the flow builder's Code view. Switch
// views, read the generated TypeScript, copy it, download it as a .ts file, reach it from the
// keyboard; axe in light and dark at 1440 px and 360 px. Needs the dev stack and Docker.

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
  await context.grantPermissions(['clipboard-read', 'clipboard-write']);
  return context.newPage();
}

async function createAccount(page: Page): Promise<Account> {
  const email = `code-${unique()}@nqg.example`;
  await page.goto('/sign-up');
  await hydrated(page);
  await page.getByLabel('Full name').fill('Morgan West');
  await page.getByLabel('Work email').fill(email);
  await page.getByLabel('Password', { exact: true }).fill(PASSWORD);
  await page.getByRole('checkbox', { name: 'I agree to the' }).check();
  await page.getByRole('button', { name: 'Continue' }).click();
  await page.getByLabel('Organisation name').fill(`Code ${unique()}`);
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

/** A flow with a record step and a condition, written as the builder saves drafts. */
function addFlow(account: Account, name: string): string {
  const id = flowId();
  const trigger = { kind: 'event', name: 'guest.message.received' };
  const draft = {
    schemaVersion: 1,
    trigger,
    settings: { retries: 3, timeoutMinutes: 30, concurrency: 20, idempotency: '{{ event.id }}' },
    nodes: [
      {
        id: 'n1',
        type: 'trigger',
        name: 'Event: guest.message.received',
        x: 400,
        y: 40,
        cfg: trigger,
      },
      {
        id: 'n2',
        type: 'record',
        name: 'Look up reservation',
        x: 400,
        y: 180,
        cfg: {
          connector: 'pms',
          op: 'get',
          object: 'reservation',
          key: '{{ event.data.reservationId }}',
        },
      },
      {
        id: 'n3',
        type: 'condition',
        name: 'Checked in?',
        x: 400,
        y: 320,
        cfg: { stepNodeId: 'n2', field: 'status', op: 'eq', value: 'in_house' },
      },
      {
        id: 'n4',
        type: 'emit',
        name: 'Ask for a reply',
        x: 400,
        y: 460,
        cfg: {
          event: 'guest.reply.requested',
          data: { unit: '{{ steps["Look up reservation"].unit }}' },
        },
      },
    ],
    edges: [
      { id: 'n1-n2-out', from: 'n1', to: 'n2', port: 'out' },
      { id: 'n2-n3-out', from: 'n2', to: 'n3', port: 'out' },
      { id: 'n3-n4-true', from: 'n3', to: 'n4', port: 'true' },
    ],
  };
  sql(
    `insert into flows (id, org_id, workspace_id, name, draft, draft_hash) select ${literal(id)}, id, ${literal(account.workspaceId)}, ${literal(name)}, ${literal(JSON.stringify(draft))}::jsonb, repeat('0', 64) from organisations where slug = ${literal(account.slug)};`,
  );
  return id;
}

async function openCode(page: Page, account: Account, id: string) {
  await page.goto(`${account.base}/flows/${id}`);
  await hydrated(page);
  await expect(
    page.getByRole('button', { name: 'Trigger: Event: guest.message.received' }),
  ).toBeVisible(SLOW);
  // The shell hydrates before the builder chunk in dev: retry until the click lands.
  await expect(async () => {
    await page.getByRole('button', { name: 'Code', exact: true }).click();
    await expect(page.getByRole('region', { name: 'Flow code' })).toBeVisible({ timeout: 5_000 });
  }).toPass(SLOW);
}

test.describe('Flow builder Code view', () => {
  test.describe.configure({ mode: 'serial', timeout: 180_000 });
  let page: Page;
  let account: Account;
  let id: string;

  test.beforeAll(async ({ browser }) => {
    // Sign-up and the first compile of the builder on a cold `next dev` take longer than 30 s.
    test.setTimeout(180_000);
    page = await newPage(browser);
    account = await createAccount(page);
    id = addFlow(account, 'Reply when checked in');
  });

  test.afterAll(async () => {
    await page?.context().close();
  });

  test('shows the draft as TypeScript, copies it and downloads it', async () => {
    await openCode(page, account, id);
    const code = page.getByRole('region', { name: 'Flow code' });
    await expect(page.getByText('Same definition, as TypeScript')).toBeVisible();
    await expect(page.getByText(/The code is read-only for now/)).toBeVisible();
    await expect(code).toContainText('import { flow, event } from "@weirlabs/sdk";');
    await expect(code).toContainText('// Reply when checked in · draft');
    await expect(code).toContainText('const lookUpReservation = step.record("Look up reservation"');
    await expect(code).toContainText('step: lookUpReservation');
    await expect(code).toContainText('unit: lookUpReservation.unit');

    // Copy puts the whole module on the clipboard.
    await page.getByRole('button', { name: 'Copy', exact: true }).click();
    await expect(page.getByText('Code copied')).toBeVisible();
    // The Windows clipboard turns line feeds into CRLF.
    const clipboard = await page.evaluate(() => navigator.clipboard.readText());
    const copied = clipboard.replaceAll('\r\n', '\n');
    expect(copied).toMatch(/^import \{ flow, event \} from "@weir\/sdk";\n/);
    expect(copied).toContain('idempotencyKey: (event) => event.id,');

    const download = page.waitForEvent('download');
    await page.getByRole('button', { name: 'Download .ts', exact: true }).click();
    const file = await download;
    expect(file.suggestedFilename()).toBe('reply-when-checked-in.ts');
    await expect(page.getByText('reply-when-checked-in.ts downloaded')).toBeVisible();

    // The code region is reachable and scrollable from the keyboard.
    await code.focus();
    await expect(code).toBeFocused();

    // Definition view, then back to the canvas.
    await page.getByRole('button', { name: 'Definition', exact: true }).click();
    await expect(page.getByRole('region', { name: 'Flow definition' })).toContainText(
      '"stepNodeId": "n2"',
    );
    await page.getByRole('button', { name: 'Canvas', exact: true }).click();
    await expect(
      page.getByRole('button', { name: 'Trigger: Event: guest.message.received' }),
    ).toBeVisible();
  });

  test('passes axe in light and dark at 1440 px and 360 px', async () => {
    for (const theme of ['Light', 'Dark'] as const) {
      await page.setViewportSize(DESKTOP);
      await setTheme(page, theme);
      for (const size of [DESKTOP, MOBILE]) {
        await page.setViewportSize(size);
        await openCode(page, account, id);
        await expectNoAxeViolations(page);
        expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(
          size.width,
        );
      }
    }
  });
});
