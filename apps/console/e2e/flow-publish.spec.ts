import { execFileSync } from 'node:child_process';
import AxeBuilder from '@axe-core/playwright';
import { type Browser, expect, type Page, test } from '@playwright/test';
import { linkFromEmail } from './mailpit';

// BUILD_PLAN T5.5: the Flows list, publish v1 then v+1 with the diff and change note, version
// history, a draft test run (FR-66, FR-67, FR-68, FR-69, D-16, D-32, D-152), the Definition view
// and delete with typed confirmation; axe in light and dark at 1440 px and 360 px on the Flows
// list, the builder's top bar and the publish dialog. Needs the dev stack and Docker.

const PASSWORD = 'correct horse battery staple';
const SLOW = { timeout: 30_000 };
const DESKTOP = { width: 1440, height: 900 };
const MOBILE = { width: 360, height: 780 };
const OVERVIEW = /\/([a-z0-9-]+)\/(ws_[0-9a-z]{26})\/overview$/;
const BUILDER = /\/flows\/(flw_[0-9a-z]{26})$/;
const CONTAINER = process.env.WEB_E2E_PG_CONTAINER ?? 'weir-dev-postgres-1';
const DATABASE = process.env.POSTGRES_DB ?? 'weir';
const unique = () => `${Date.now().toString(36)}${Math.random().toString(36).slice(2, 6)}`;
const octet = () => Math.floor(Math.random() * 254) + 1;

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

async function createAccount(page: Page): Promise<string> {
  const email = `publish-${unique()}@nqg.example`;
  await page.goto('/sign-up');
  await hydrated(page);
  await page.getByLabel('Full name').fill('Morgan West');
  await page.getByLabel('Work email').fill(email);
  await page.getByLabel('Password', { exact: true }).fill(PASSWORD);
  await page.getByRole('checkbox', { name: 'I agree to the' }).check();
  await page.getByRole('button', { name: 'Continue' }).click();
  await page.getByLabel('Organisation name').fill(`Publish ${unique()}`);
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
  return `/${slug}/${workspaceId}`;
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

const step = (page: Page, name: string) => page.getByRole('button', { name, exact: true });

test.describe('Flows: publish, versions and test runs', () => {
  test.describe.configure({ mode: 'serial', timeout: 240_000 });
  let page: Page;
  let base: string;
  let flowId: string;

  test.beforeAll(async ({ browser }) => {
    test.setTimeout(180_000);
    page = await newPage(browser);
    base = await createAccount(page);
  });

  test.afterAll(async () => {
    await page?.context().close();
  });

  test('creates a flow, publishes v1 and v2 with the diff, and restores v1', async () => {
    await page.goto(`${base}/flows`);
    await hydrated(page);
    await expect(page.getByRole('heading', { name: 'No flows yet' })).toBeVisible(SLOW);
    await page.getByRole('button', { name: 'New flow' }).click();
    const create = page.getByRole('dialog', { name: 'New flow' });
    await create.getByLabel('Name', { exact: true }).fill('Late check-out');
    await create.getByLabel('Event name').fill('guest.checkout.late_request');
    await create.getByRole('button', { name: 'Create and open' }).click();
    await expect(page).toHaveURL(BUILDER, SLOW);
    flowId = BUILDER.exec(new URL(page.url()).pathname)?.[1] ?? '';
    await hydrated(page);

    // The lone trigger is an error: live validation shows the issue badge and the dialog.
    const trigger = step(page, 'Trigger: Event: guest.checkout.late_request');
    await expect(page.getByRole('button', { name: '1 issue' })).toBeVisible(SLOW);
    await page.getByRole('button', { name: 'Publish', exact: true }).click();
    const fix = page.getByRole('dialog', { name: 'Fix errors before publishing' });
    await expect(fix.getByText('Connect the trigger to the first step.')).toBeVisible();
    await fix.getByRole('button', { name: /^Go to/ }).click();
    await expect(trigger).toHaveAttribute('aria-pressed', 'true');

    await page
      .getByRole('complementary', { name: 'Step palette' })
      .getByRole('button', { name: /^Delay/ })
      .click();
    await expect(step(page, 'Delay: Delay')).toBeVisible();
    await expect(page.getByRole('button', { name: '1 issue' })).toHaveCount(0, SLOW);

    await page.getByRole('button', { name: 'Publish', exact: true }).click();
    let publish = page.getByRole('dialog', { name: 'Publish v1' });
    await expect(publish.getByText('This makes the flow active')).toBeVisible();
    await expect(publish.getByText('Added Delay')).toBeVisible();
    // The change note is optional (D-352): v1 publishes without one.
    await publish.getByRole('button', { name: 'Publish v1' }).click();
    await expect(page.getByText('v1 is live')).toBeVisible(SLOW);
    await expect(page.getByText('v1 live')).toBeVisible();

    // v+1: duplicate the delay, connect nothing new; the diff lists the added step.
    await step(page, 'Delay: Delay').click();
    await page.keyboard.press('ControlOrMeta+d');
    await expect(step(page, 'Delay: Delay (copy)')).toBeVisible();
    await page.getByRole('button', { name: 'Publish', exact: true }).click();
    publish = page.getByRole('dialog', { name: 'Publish v2' });
    await expect(publish.getByText('No runs are in flight.')).toBeVisible();
    await expect(publish.getByText('Added Delay (copy)')).toBeVisible(SLOW);
    await publish.getByLabel('Change note').fill('Second delay');
    await publish.getByRole('button', { name: 'Publish v2' }).click();
    await expect(page.getByText('v2 is live')).toBeVisible(SLOW);
    expect(
      sql(
        `select string_agg(version::text || ':' || note, ',' order by version) from flow_versions where flow_id = '${flowId}';`,
      ),
    ).toBe('1:,2:Second delay');
    const ledger = sql(
      `select count(*) from ledger_entries where type = 'flow.published' and subject->>'id' = '${flowId}';`,
    );
    expect(ledger).toBe('2');

    // Version history: v2 live, v1 restorable into the draft (undoable).
    await page.getByRole('button', { name: 'More flow actions' }).click();
    await page.getByRole('menuitem', { name: 'Version history' }).click();
    const sheet = page.getByRole('dialog', { name: 'Version history' });
    await expect(sheet.getByText('Second delay')).toBeVisible(SLOW);
    await expect(sheet.getByText('Live', { exact: true })).toBeVisible();
    await sheet.getByRole('button', { name: 'Restore to draft v1' }).click();
    await expect(page.getByText('v1 restored as a draft')).toBeVisible();
    await expect(step(page, 'Delay: Delay (copy)')).toHaveCount(0);
    await expect(page.getByText('Unpublished changes')).toBeVisible();

    // Definition view: read-only JSON of the draft, version 3 while unpublished.
    await page.getByRole('button', { name: 'Definition', exact: true }).click();
    const definition = page.getByRole('region', { name: 'Flow definition' });
    await expect(definition).toContainText('"version": 3');
    await expect(definition).toContainText('"status": "draft"');
    await page.getByRole('button', { name: 'Copy', exact: true }).click();
    await expect(page.getByText('Definition copied')).toBeVisible();
    await page.getByRole('button', { name: 'Canvas', exact: true }).click();
    await expect(step(page, 'Delay: Delay')).toBeVisible();
  });

  test('starts a test run of the draft labelled test', async () => {
    await page.getByRole('button', { name: 'Test run', exact: true }).click();
    const dialog = page.getByRole('dialog', { name: 'Test run' });
    await expect(dialog.getByText('Emit steps are not sent.')).toBeVisible();
    const payload = dialog.getByLabel('Trigger payload');
    await expect(payload).toHaveValue(/AA-24811/);
    await payload.fill('{');
    await dialog.getByRole('button', { name: 'Start test run' }).click();
    await expect(dialog.getByText(/^Not valid JSON: /)).toBeVisible();
    await payload.fill('{ "reservationId": "AA-24811" }');
    await dialog.getByRole('button', { name: 'Start test run' }).click();
    await expect(page.getByText('Test run started')).toBeVisible(SLOW);
    // The unsaved restore was saved first, and the run executes that revision (D-16).
    const row = sql(
      `select r.test, coalesce(r.flow_version::text, 'null'), r.draft_revision = f.draft_revision, e.test from runs r join flows f on f.id = r.flow_id join events e on e.id = r.event_id where r.flow_id = '${flowId}';`,
    );
    expect(row).toBe('t|null|t|t');
  });

  test('lists, searches and deletes with typed confirmation; passes axe', async () => {
    await page.goto(`${base}/flows`);
    await hydrated(page);
    const table = page.getByRole('table', { name: 'Flows' });
    await expect(table.getByRole('link', { name: 'Late check-out' })).toBeVisible(SLOW);
    await expect(table.getByText('v2')).toBeVisible();
    await page.getByRole('tab', { name: /Draft/ }).click();
    await expect(page.getByRole('heading', { name: 'No flows match' })).toBeVisible(SLOW);
    await page.getByRole('tab', { name: /All/ }).click();
    await page.getByLabel('Search flows').fill('late_request');
    await expect(table.getByRole('link', { name: 'Late check-out' })).toBeVisible(SLOW);

    for (const theme of ['Light', 'Dark'] as const) {
      await page.setViewportSize(DESKTOP);
      await setTheme(page, theme);
      for (const size of [DESKTOP, MOBILE]) {
        await page.setViewportSize(size);
        await page.goto(`${base}/flows`);
        await hydrated(page);
        await expect(page.getByRole('table', { name: 'Flows' })).toBeVisible(SLOW);
        await expectNoAxeViolations(page);
        await page.goto(`${base}/flows/${flowId}`);
        await hydrated(page);
        await expect(step(page, 'Delay: Delay')).toBeAttached(SLOW);
        // The shell hydrates before the builder chunk in dev: retry until the click lands.
        await expect(async () => {
          await page.getByRole('button', { name: 'Publish', exact: true }).click();
          await expect(page.getByRole('dialog', { name: 'Publish v3' })).toBeVisible({
            timeout: 5_000,
          });
        }).toPass(SLOW);
        await expect(page.getByText('Removed Delay (copy)')).toBeVisible(SLOW);
        await expectNoAxeViolations(page);
        await page.keyboard.press('Escape');
        expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(
          size.width,
        );
      }
    }

    await page.setViewportSize(DESKTOP);
    await page.goto(`${base}/flows`);
    await hydrated(page);
    await page.getByRole('button', { name: 'Actions for Late check-out' }).click();
    await page.getByRole('menuitem', { name: 'Delete' }).click();
    const confirm = page.getByRole('dialog', { name: 'Delete Late check-out?' });
    await confirm.getByLabel('Type Late check-out to confirm').fill('Late');
    await confirm.getByRole('button', { name: 'Delete flow' }).click();
    await expect(confirm.getByText('Type the flow name exactly to confirm.')).toBeVisible();
    await confirm.getByLabel('Type Late check-out to confirm').fill('Late check-out');
    await confirm.getByRole('button', { name: 'Delete flow' }).click();
    await expect(page.getByText('Flow deleted')).toBeVisible(SLOW);
    await expect(page.getByRole('heading', { name: 'No flows yet' })).toBeVisible(SLOW);
    // Runs and ledger entries stay (FR-69).
    expect(sql(`select count(*) from runs where flow_id = '${flowId}';`)).toBe('1');
  });
});
