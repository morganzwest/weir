import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import AxeBuilder from '@axe-core/playwright';
import { type Browser, expect, type Locator, type Page, test } from '@playwright/test';
import { addMembership } from './db-fixtures';
import { linkFromEmail } from './mailpit';

// BUILD_PLAN T3.2: the Contracts list and the Contract page (SPEC FR-30..34, prototype
// agents-pages.md §4 and §5, D-41, D-115, D-119). Create a contract with the field builder (and
// its validation copy), publish a new version with a change note, grant and revoke an API key's
// access with the high-risk and restriction confirmations, call the contract, deprecate and
// reactivate, a viewer's read-only page, the keyboard path, and axe in light and dark at 1440 px
// and 360 px. Needs the dev stack: Postgres migrated, Mailpit, and Docker for the fixtures.

const PASSWORD = 'correct horse battery staple';
const SLOW = { timeout: 30_000 };
const DESKTOP = { width: 1440, height: 900 };
const MOBILE = { width: 360, height: 780 };
const OVERVIEW = /\/([a-z0-9-]+)\/(ws_[0-9a-z]{26})\/overview$/;
const DETAIL = /\/contracts\/(ctr_[0-9a-z]{26})(\?.*)?$/;
const coreDir = fileURLToPath(new URL('../../../packages/core', import.meta.url));
const unique = () => `${Date.now().toString(36)}${Math.random().toString(36).slice(2, 6)}`;
const octet = () => Math.floor(Math.random() * 254) + 1;
const REFUND = 'billing.refund.request';
const ISSUE = 'guest.issue.report';
const KEY_NAME = 'Contracts-E2E';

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

async function createAccount(page: Page, label: string): Promise<Account> {
  const email = `contracts-${label}-${unique()}@nqg.example`;
  await page.goto('/sign-up');
  await hydrated(page);
  await page.getByLabel('Full name').fill('Morgan West');
  await page.getByLabel('Work email').fill(email);
  await page.getByLabel('Password', { exact: true }).fill(PASSWORD);
  await page.getByRole('checkbox', { name: 'I agree to the' }).check();
  await page.getByRole('button', { name: 'Continue' }).click();
  await page.getByLabel('Organisation name').fill(`Contracts ${unique()}`);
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
  const [, slug = ''] = OVERVIEW.exec(new URL(page.url()).pathname) ?? [];
  const ws = OVERVIEW.exec(new URL(page.url()).pathname)?.[2] ?? '';
  return { email, slug, base: `/${slug}/${ws}` };
}

/** A contracts:call key with no allow-list (every active contract), from the admin script (D-86). */
function createKey(email: string): void {
  const output = execFileSync(
    'pnpm',
    ['run', 'key:create', '--', '--email', email, '--name', KEY_NAME, '--scopes', 'contracts:call'],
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
  if (!/cdt_[0-9a-z]{40}/.test(output)) throw new Error('key:create printed no secret');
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

async function live(page: Page) {
  await hydrated(page);
  await expect(page.locator('[data-live-status]')).toHaveAttribute(
    'data-live-status',
    'live',
    SLOW,
  );
}

const toastWith = (page: Page, text: string | RegExp) =>
  page.getByRole('region', { name: /Messages/ }).getByText(text);
const tab = (page: Page, name: string) => page.getByRole('tab', { name, exact: true });
const fieldRows = (dialog: Locator) => dialog.locator('li[data-field-row]');

async function chooseOption(scope: Locator, page: Page, label: string, option: string) {
  await scope.getByRole('combobox', { name: label }).click();
  await page.getByRole('option', { name: option, exact: true }).click();
}

test.describe('Contracts and the Contract page', () => {
  test.describe.configure({ mode: 'serial', timeout: 180_000 });
  let page: Page;
  let account: Account;
  let refundUrl: string;

  test.beforeAll(async ({ browser }) => {
    test.setTimeout(240_000);
    page = await newPage(browser);
    account = await createAccount(page, 'owner');
    createKey(account.email);
  });

  test.afterAll(async () => {
    await page?.context().close();
  });

  test('creates a contract with the field builder', async () => {
    await page.goto(`${account.base}/contracts`);
    await live(page);
    await expect(page.getByRole('heading', { name: 'Contracts', level: 1 })).toBeVisible();
    await expect(page.getByRole('heading', { name: 'No contracts yet' })).toBeVisible();

    await page.getByRole('button', { name: 'Create a contract' }).click();
    const dialog = page.getByRole('dialog', { name: 'New contract' });
    await expect(dialog).toBeVisible();
    await expect(
      dialog.getByText('A contract is the only way an agent can make something happen.'),
    ).toBeVisible();
    // The prototype's starting field.
    await expect(fieldRows(dialog)).toHaveCount(1);
    await expect(fieldRows(dialog).first().getByLabel('Field name')).toHaveValue('reservationId');

    // Validation copy, focused on the first invalid field.
    await dialog.getByLabel('Name', { exact: true }).fill('Billing Refund');
    await dialog.getByLabel('Title').fill('ab');
    await dialog.getByRole('button', { name: 'Create contract' }).click();
    await expect(
      dialog.getByText(
        'Name must be lower case and dot separated, e.g. guest.checkout.late_request',
      ),
    ).toBeVisible();
    await expect(dialog.getByText('Add a title.')).toBeVisible();
    // The title comes first now, so the first invalid input is the title (D-308).
    await expect(dialog.getByLabel('Title')).toBeFocused();

    await dialog.getByLabel('Name', { exact: true }).fill(REFUND);
    await dialog.getByLabel('Title').fill('Request a refund');
    await dialog
      .getByLabel('When should an agent use it?')
      .fill('Raise a refund for Finance to approve.');
    await dialog.getByRole('radio', { name: /^High/ }).click();
    await dialog.getByLabel('A person must approve each call').check();
    await dialog.getByLabel('Approval policy').fill('Always, by Finance');

    await dialog.getByRole('button', { name: 'Add field' }).click();
    const amount = fieldRows(dialog).nth(1);
    await expect(amount.getByLabel('Field name')).toBeFocused();
    await amount.getByLabel('Field name').fill('amount');
    await chooseOption(amount, page, 'Type', 'Number');
    await amount.getByLabel('Required').check();
    await amount.getByLabel('Description').fill('Requested amount');

    await dialog.getByRole('button', { name: 'Add field' }).click();
    const currency = fieldRows(dialog).nth(2);
    await currency.getByLabel('Field name').fill('currency');
    await chooseOption(currency, page, 'Type', 'One of a list');
    await dialog.getByRole('button', { name: 'Create contract' }).click();
    await expect(dialog.getByText('Add at least one option.')).toBeVisible();
    const options = currency.getByRole('textbox', { name: 'Options' });
    await options.fill('GBP | EUR | DKK');
    await options.press('Enter');
    await expect(currency.getByRole('button', { name: 'Remove EUR' })).toBeVisible();
    await currency.getByLabel('Required').check();

    await dialog.getByRole('button', { name: 'Create contract' }).click();
    // The toast shows while the contract page loads (4.2 s); a cold `next dev` compile of that
    // page can outlast it, so it is checked before waiting for the navigation.
    await expect(toastWith(page, 'Contract created')).toBeVisible(SLOW);
    await expect(page).toHaveURL(DETAIL, SLOW);
    refundUrl = new URL(page.url()).pathname;
    await expect(page.getByRole('heading', { name: REFUND, level: 1 })).toBeVisible();
    await expect(
      page.getByText('Request a refund. Raise a refund for Finance to approve.'),
    ).toBeVisible();
    await expect(page.getByText('High risk').first()).toBeVisible();

    const fields = page.getByRole('table', { name: 'Input fields' });
    await expect(fields.locator('tbody tr')).toHaveCount(3);
    await expect(fields).toContainText('One of: GBP, EUR, DKK');
    await expect(page.getByRole('region', { name: 'JSON Schema' })).toContainText(
      '"additionalProperties": false',
    );

    // A name that is taken is refused under the name.
    await page.goto(`${account.base}/contracts`);
    await live(page);
    await page.getByRole('button', { name: 'New contract' }).click();
    const again = page.getByRole('dialog', { name: 'New contract' });
    await again.getByLabel('Name', { exact: true }).fill(REFUND);
    await again.getByLabel('Title').fill('Duplicate');
    await again.getByRole('button', { name: 'Create contract' }).click();
    await expect(
      again.getByText('A contract with this name already exists in the workspace.'),
    ).toBeVisible(SLOW);
    // A second, low-risk contract for the key restriction later.
    await again.getByLabel('Name', { exact: true }).fill(ISSUE);
    await again.getByLabel('Title').fill('Report a fault');
    await again.getByRole('radio', { name: /^Low/ }).click();
    await again.getByRole('button', { name: 'Create contract' }).click();
    await expect(page).toHaveURL(DETAIL, SLOW);

    await page.goto(`${account.base}/contracts`);
    await live(page);
    const table = page.getByRole('table', { name: 'Contracts' });
    await expect(table.locator('tbody tr')).toHaveCount(2);
    const refundRow = table.locator('tbody tr', { hasText: REFUND });
    await expect(refundRow).toContainText('Request a refund');
    await expect(refundRow).toContainText('High risk');
    await expect(refundRow).toContainText('People and API only');
    await expect(refundRow).toContainText('None');
    await expect(refundRow).toContainText('Active');
  });

  test('publishes a new version with a change note', async () => {
    await page.goto(refundUrl);
    await live(page);
    await page.getByRole('button', { name: 'New version' }).click();
    const dialog = page.getByRole('dialog', { name: `New version of ${REFUND}` });
    await expect(
      dialog.getByText(
        'Publishes v2. Callers using fields you remove will be refused by the gateway.',
      ),
    ).toBeVisible();
    await expect(dialog.getByLabel('Name', { exact: true })).toHaveAttribute('readonly', '');
    await expect(fieldRows(dialog)).toHaveCount(3);

    await dialog.getByRole('button', { name: 'Add field' }).click();
    const reason = fieldRows(dialog).nth(3);
    await reason.getByLabel('Field name').fill('reason');
    await reason.getByLabel('Description').fill('Why the guest is asking');
    await dialog.getByRole('button', { name: 'Publish v2' }).click();
    await expect(dialog.getByText('Add a change note.')).toBeVisible();
    await expect(dialog.getByLabel('Change note')).toBeFocused();
    await dialog.getByLabel('Change note').fill('Added the reason');
    await dialog.getByRole('button', { name: 'Publish v2' }).click();
    await expect(dialog).toHaveCount(0, SLOW);
    await expect(toastWith(page, 'v2 published')).toBeVisible();
    await expect(page.getByText('v2', { exact: true }).first()).toBeVisible();

    await tab(page, 'Versions').click();
    await expect(page).toHaveURL(/\?tab=versions$/);
    const versions = page.getByRole('list', { name: 'Versions' }).getByRole('listitem');
    await expect(versions).toHaveCount(2);
    await expect(versions.first()).toContainText('Added the reason');
    await expect(versions.first()).toContainText('Current');
    await expect(versions.first()).toContainText('Morgan West');
    await expect(versions.nth(1)).toContainText('First version');

    // Lowering a high-risk contract asks first; cancelling publishes nothing.
    await page.getByRole('button', { name: 'New version' }).click();
    const lower = page.getByRole('dialog', { name: `New version of ${REFUND}` });
    await lower.getByRole('radio', { name: /^Medium/ }).click();
    await lower.getByLabel('Change note').fill('Lower risk');
    await lower.getByRole('button', { name: 'Publish v3' }).click();
    const confirm = page.getByRole('dialog', { name: 'Lower the risk tier?' });
    await expect(confirm).toBeVisible();
    await confirm.getByRole('button', { name: 'Cancel' }).click();
    await expect(confirm).toHaveCount(0);
    await lower.getByRole('button', { name: 'Cancel' }).click();
    await expect(versions).toHaveCount(2);
  });

  test('grants and revokes an API key with the confirmations', async () => {
    await page.goto(`${refundUrl}?tab=access`);
    await live(page);
    await expect(tab(page, 'Access')).toHaveAttribute('aria-selected', 'true');
    await expect(page.getByText('No agents in this workspace yet.')).toBeVisible();
    await expect(
      page.getByText(
        'Flows for high-risk contracts must include a human approval step (guardrails).',
      ),
    ).toBeVisible();
    await expect(page.getByText('No flow yet. Calls are recorded but nothing runs.')).toBeVisible();

    const keySwitch = page.getByRole('switch', {
      name: `Allow API key ${KEY_NAME} to call ${REFUND}`,
    });
    await expect(keySwitch).toBeChecked();
    await expect(page.getByRole('list', { name: 'API keys' })).toContainText(
      'Every active contract',
    );

    // Off for a key that can call everything: it gets a list, after a confirmation.
    await keySwitch.click();
    const restrict = page.getByRole('dialog', { name: 'Give this key a list of contracts?' });
    await expect(restrict).toBeVisible();
    await restrict.getByRole('button', { name: 'Revoke access' }).click();
    await expect(toastWith(page, 'Access revoked')).toBeVisible(SLOW);
    await expect(keySwitch).not.toBeChecked();
    await expect(page.getByRole('list', { name: 'API keys' })).toContainText('1 contract');

    // On for a high-risk contract: cancelling leaves it off.
    await keySwitch.click();
    const grant = page.getByRole('dialog', { name: 'Grant a high-risk contract?' });
    await expect(grant).toContainText(`API key ${KEY_NAME} will be able to call ${REFUND}`);
    await grant.getByRole('button', { name: 'Cancel' }).click();
    await expect(grant).toHaveCount(0);
    await expect(keySwitch).not.toBeChecked();

    await keySwitch.click();
    await page
      .getByRole('dialog', { name: 'Grant a high-risk contract?' })
      .getByRole('button', { name: 'Grant' })
      .click();
    await expect(toastWith(page, 'Access granted')).toBeVisible(SLOW);
    await expect(keySwitch).toBeChecked();
    await expect(page.getByRole('list', { name: 'API keys' })).toContainText('2 contracts');
  });

  test('shows the MCP tool and calls the contract from the page', async () => {
    await page.goto(`${refundUrl}?tab=expose`);
    await live(page);
    await expect(page.getByRole('region', { name: 'MCP tool definition' })).toContainText(
      '"name": "billing_refund_request"',
    );
    await expect(page.getByRole('region', { name: 'HTTP API example' })).toContainText(
      `/v1/contracts/${REFUND}`,
    );
    await expect(page.getByText('functionDeclarations[].parameters')).toBeVisible();

    await tab(page, 'Recent calls').click();
    await expect(page.getByRole('heading', { name: 'No calls yet' })).toBeVisible();
    await page.getByRole('button', { name: 'Call contract' }).click();
    const send = page.getByRole('dialog', { name: 'Send an event' });
    await expect(send.getByLabel('Event name')).toHaveValue(REFUND);
    await expect(send.getByLabel('Payload (JSON)')).toHaveValue(/"amount": 100/);
    await send.getByRole('button', { name: 'Send event' }).click();
    await expect(toastWith(page, 'Event accepted')).toBeVisible(SLOW);
    const calls = page.getByRole('table', { name: 'Recent calls' });
    await expect(calls.locator('tbody tr')).toHaveCount(1, SLOW);
    await expect(calls).toContainText('reservationId=…');
    await expect(calls).toContainText('Accepted');
    await calls.locator('tbody tr').first().click();
    await expect(page.getByTestId('event-sheet')).toBeVisible();
    await page.keyboard.press('Escape');
    await expect(page.getByTestId('event-sheet')).toHaveCount(0);

    // The list counts the call.
    await page.goto(`${account.base}/contracts`);
    await live(page);
    const refundRow = page
      .getByRole('table', { name: 'Contracts' })
      .locator('tbody tr', { hasText: REFUND });
    await expect(refundRow.locator('td').nth(4)).toHaveText('1');
  });

  test('deprecates and reactivates with confirmation', async () => {
    await page.goto(refundUrl);
    await live(page);
    await page.getByRole('button', { name: 'More contract actions' }).click();
    await page.getByRole('menuitem', { name: 'Deprecate' }).click();
    const confirm = page.getByRole('dialog', { name: 'Deprecate contract?' });
    await expect(confirm).toContainText('The gateway refuses new calls');
    await confirm.getByRole('button', { name: 'Deprecate' }).click();
    await expect(toastWith(page, 'Contract deprecated')).toBeVisible(SLOW);
    await expect(page.getByText('Deprecated').first()).toBeVisible();
    await expect(page.getByRole('button', { name: 'New version' })).toHaveCount(0);

    await page.getByRole('button', { name: 'More contract actions' }).click();
    await page.getByRole('menuitem', { name: 'Reactivate' }).click();
    await page
      .getByRole('dialog', { name: 'Reactivate contract?' })
      .getByRole('button', { name: 'Reactivate' })
      .click();
    await expect(toastWith(page, 'Contract reactivated')).toBeVisible(SLOW);
    await expect(page.getByRole('button', { name: 'New version' })).toBeVisible();
  });

  test('works from the keyboard', async () => {
    await page.goto(`${account.base}/contracts`);
    await live(page);
    const button = page.getByRole('button', { name: 'New contract' });
    await button.focus();
    await page.keyboard.press('Enter');
    const dialog = page.getByRole('dialog', { name: 'New contract' });
    await expect(dialog).toBeVisible();
    await page.keyboard.press('Escape');
    await expect(dialog).toHaveCount(0);
    await expect(button).toBeFocused();

    const link = page.getByRole('link', { name: REFUND });
    await link.focus();
    await page.keyboard.press('Enter');
    await expect(page).toHaveURL(DETAIL, SLOW);
    await live(page);
    await tab(page, 'Schema').focus();
    await page.keyboard.press('ArrowRight');
    await expect(tab(page, 'Access')).toHaveAttribute('aria-selected', 'true');
  });

  test('passes axe in light and dark at desktop and mobile widths', async () => {
    for (const theme of ['Light', 'Dark'] as const) {
      await page.setViewportSize(DESKTOP);
      await page.goto(`${account.base}/contracts`);
      await live(page);
      await setTheme(page, theme);
      await expectNoAxeViolations(page);
      await page.getByRole('button', { name: 'New contract' }).click();
      await expect(page.getByRole('dialog', { name: 'New contract' })).toBeVisible();
      await expectNoAxeViolations(page);
      await page.keyboard.press('Escape');

      for (const name of ['schema', 'access', 'expose', 'versions', 'calls']) {
        await page.goto(`${refundUrl}?tab=${name}`);
        await live(page);
        await expectNoAxeViolations(page);
      }
      await page.getByRole('button', { name: 'New version' }).click();
      await expect(page.getByRole('dialog', { name: `New version of ${REFUND}` })).toBeVisible();
      await expectNoAxeViolations(page);
      await page.keyboard.press('Escape');

      await page.setViewportSize(MOBILE);
      await page.goto(`${account.base}/contracts`);
      await live(page);
      await expectNoAxeViolations(page);
      expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(
        MOBILE.width,
      );
      await page.goto(`${refundUrl}?tab=access`);
      await live(page);
      await expectNoAxeViolations(page);
      expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(
        MOBILE.width,
      );
    }
    await page.setViewportSize(DESKTOP);
  });

  test('gives a viewer a read-only page', async ({ browser }) => {
    const viewerPage = await newPage(browser);
    const viewer = await createAccount(viewerPage, 'viewer');
    addMembership(account.slug, viewer.email, 'viewer');
    await viewerPage.goto(`${account.base}/contracts`);
    await live(viewerPage);
    await expect(viewerPage.getByRole('button', { name: 'New contract' })).toHaveCount(0);
    await viewerPage.getByRole('link', { name: REFUND }).click();
    await expect(viewerPage).toHaveURL(DETAIL, SLOW);
    await live(viewerPage);
    await expect(viewerPage.getByRole('button', { name: 'New version' })).toHaveCount(0);
    await expect(viewerPage.getByRole('button', { name: 'Call contract' })).toHaveCount(0);
    await tab(viewerPage, 'Access').click();
    await expect(viewerPage.getByText('You have view-only access.').first()).toBeVisible();
    await expect(
      viewerPage.getByRole('switch', { name: `Allow API key ${KEY_NAME} to call ${REFUND}` }),
    ).toBeDisabled();
    await viewerPage.goto(`${account.base}/contracts/ctr_00000000000000000000000000`);
    await expect(viewerPage.getByRole('heading', { name: 'Contract not found' })).toBeVisible();
    await viewerPage.context().close();
  });
});
