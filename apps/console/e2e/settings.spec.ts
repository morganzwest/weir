import AxeBuilder from '@axe-core/playwright';
import { type Browser, expect, type Page, test } from '@playwright/test';
import { addInvoice, setUsage } from './db-fixtures';
import { linkFromEmail } from './mailpit';

// BUILD_PLAN T7.9: Settings > General, Workspaces, Billing and usage, Data and privacy (FR-04,
// FR-120, prototype gov-pages §4, D-159). An owner saves the organisation name and time zone,
// creates, renames, archives (typed confirmation) and restores a workspace, sees usage and
// invoices, asks to change plan and requests the organisation export. Keyboard for the forms; axe
// in light and dark at 1440 px and 360 px on every tab. Needs the dev stack (see live.spec.ts).

const PASSWORD = 'correct horse battery staple';
const SLOW = { timeout: 20_000 };
const DESKTOP = { width: 1440, height: 900 };
const MOBILE = { width: 360, height: 780 };
const OVERVIEW = /\/([a-z0-9-]+)\/(ws_[0-9a-z]{26})\/overview$/;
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
  const email = `settings-${unique()}@nqg.example`;
  await page.goto('/sign-up');
  await hydrated(page);
  await page.getByLabel('Full name').fill('Morgan West');
  await page.getByLabel('Work email').fill(email);
  await page.getByLabel('Password', { exact: true }).fill(PASSWORD);
  await page.getByRole('checkbox', { name: 'I agree to the' }).check();
  await page.getByRole('button', { name: 'Continue' }).click();
  await page.getByLabel('Organisation name').fill(`Settings ${unique()}`);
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
  return { slug, ws, base: `/${slug}/${ws}` };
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

/** axe in both themes at both widths, ending in light at desktop width. */
async function axeEverywhere(page: Page) {
  for (const theme of ['Dark', 'Light'] as const) {
    await page.setViewportSize(DESKTOP);
    await setTheme(page, theme);
    for (const viewport of [DESKTOP, MOBILE]) {
      await page.setViewportSize(viewport);
      await expectNoAxeViolations(page);
    }
  }
  await page.setViewportSize(DESKTOP);
}

test.describe('settings', () => {
  test.describe.configure({ mode: 'serial', timeout: 150_000 });

  let page: Page;
  let account: { slug: string; ws: string; base: string };

  test.beforeAll(async ({ browser }) => {
    test.setTimeout(180_000);
    page = await newPage(browser);
    account = await createAccount(page);
  });

  test.afterAll(async () => {
    await page?.context().close();
  });

  test('General: saves the name and time zone by keyboard', async () => {
    await page.goto(`${account.base}/settings/general`);
    await hydrated(page);
    const form = page.getByRole('form', { name: 'Organisation' });
    await expect(form.getByRole('textbox', { name: 'URL' })).toHaveValue(
      `app.weir.morganwest.me/${account.slug}`,
    );
    await expect(form.getByRole('textbox', { name: 'Data region' })).toHaveValue('Ireland (EU)');
    await expect(form.getByRole('textbox', { name: 'Currency' })).toHaveValue(
      'Pound sterling (GBP)',
    );
    await axeEverywhere(page);

    const name = form.getByRole('textbox', { name: 'Name', exact: true });
    await name.focus();
    await page.keyboard.press('ControlOrMeta+a');
    await page.keyboard.type('Q');
    await page.keyboard.press('Enter');
    await expect(form.getByText('Organisation name is required')).toBeVisible();

    await page.keyboard.press('ControlOrMeta+a');
    await page.keyboard.type('Northquay Group');
    await page.keyboard.press('Tab');
    await page.keyboard.press('Tab');
    await page.keyboard.press('Tab');
    const zone = form.getByRole('combobox', { name: 'Time zone' });
    await expect(zone).toBeFocused();
    await page.keyboard.press('Enter');
    await page.getByRole('option', { name: 'Europe/Copenhagen' }).press('Enter');
    await expect(zone).toContainText('Europe/Copenhagen');
    await form.getByRole('button', { name: 'Save' }).press('Enter');
    await expect(page.getByText('Organisation saved')).toBeVisible(SLOW);

    await page.goto(`${account.base}/settings/general`);
    await expect(name).toHaveValue('Northquay Group', SLOW);
    await expect(zone).toContainText('Europe/Copenhagen');
    await page.goto(`${account.base}/ledger`);
    await expect(
      page
        .getByRole('table', { name: 'Ledger entries' })
        .getByText('Organisation settings changed: name, time zone'),
    ).toBeVisible(SLOW);
  });

  test('Workspaces: create, rename, archive with typed confirmation and restore', async () => {
    await page.goto(`${account.base}/settings/workspaces`);
    await hydrated(page);
    const list = page.getByRole('list', { name: 'Workspaces' });
    await expect(list.getByRole('heading', { name: 'Production' })).toBeVisible();
    await expect(list.getByText('Current')).toBeVisible();
    await expect(list.getByText('Primary')).toBeVisible();
    await expect(list.getByRole('button', { name: 'Archive Production' })).toHaveCount(0);
    await axeEverywhere(page);

    await page.getByRole('button', { name: 'New workspace' }).press('Enter');
    const create = page.getByRole('dialog', { name: 'New workspace' });
    await expect(
      create.getByRole('checkbox', { name: 'Copy guardrail policies from Production' }),
    ).toBeChecked();
    await expectNoAxeViolations(page);
    await create.getByRole('textbox', { name: 'Name' }).fill('production');
    await create.getByRole('textbox', { name: 'Name' }).press('Enter');
    await expect(create.getByText('A workspace with this name already exists.')).toBeVisible(SLOW);
    await create.getByRole('textbox', { name: 'Name' }).fill('Staging');
    await create.getByRole('textbox', { name: 'Name' }).press('Enter');
    await expect(page.getByText('Workspace created')).toBeVisible(SLOW);
    // The new workspace is now the current one.
    await expect(page).not.toHaveURL(new RegExp(account.ws), SLOW);
    await expect(page).toHaveURL(/\/settings\/workspaces$/, SLOW);
    const staging = page
      .getByRole('list', { name: 'Workspaces' })
      .getByRole('listitem')
      .filter({
        has: page.getByRole('heading', { name: 'Staging' }),
      });
    await expect(staging.getByText('Current')).toBeVisible(SLOW);

    await page.getByRole('button', { name: 'Rename Staging' }).press('Enter');
    const rename = page.getByRole('dialog', { name: 'Rename workspace' });
    await rename.getByRole('textbox', { name: 'Name' }).fill('Pre-production');
    await rename.getByRole('textbox', { name: 'Name' }).press('Enter');
    await expect(page.getByText('Workspace renamed')).toBeVisible(SLOW);
    await expect(
      page
        .getByRole('list', { name: 'Workspaces' })
        .getByRole('heading', { name: 'Pre-production' }),
    ).toBeVisible(SLOW);

    await page.getByRole('button', { name: 'Archive Pre-production' }).press('Enter');
    const archive = page.getByRole('dialog', { name: 'Archive Pre-production?' });
    await expect(archive).toContainText('stops accepting events');
    await expectNoAxeViolations(page);
    const typed = archive.getByRole('textbox', { name: 'Type Pre-production to confirm' });
    await typed.fill('Pre');
    await typed.press('Enter');
    await expect(archive.getByText('Type the workspace name exactly to confirm.')).toBeVisible();
    await typed.fill('Pre-production');
    await typed.press('Enter');
    await expect(page.getByText('Workspace archived')).toBeVisible(SLOW);
    // Archiving the current workspace goes to the primary one.
    await expect(page).toHaveURL(`${account.base}/settings/workspaces`, SLOW);
    const archived = page.getByRole('region', { name: 'Archived' });
    await expect(archived.getByText('Pre-production')).toBeVisible(SLOW);
    await expectNoAxeViolations(page);

    await archived.getByRole('button', { name: 'Restore Pre-production' }).press('Enter');
    await expect(page.getByText('Workspace restored')).toBeVisible(SLOW);
    await expect(page.getByRole('region', { name: 'Archived' })).toHaveCount(0, SLOW);
  });

  test('Billing and usage: usage, plan request and invoices', async () => {
    await page.goto(`${account.base}/settings/billing`);
    await hydrated(page);
    await expect(page.getByRole('heading', { name: 'Trial plan' })).toBeVisible();
    await expect(
      page.getByText('Usage is counted nightly. Figures appear after the first count.'),
    ).toBeVisible();
    await expect(page.getByText('No invoices yet')).toBeVisible();

    setUsage(account.slug, 1234, 56);
    addInvoice(account.slug, `INV-${unique().toUpperCase()}`, 184_000);
    await page.reload();
    await hydrated(page);
    const usage = page.getByRole('definition').filter({ hasText: '1,234' });
    await expect(usage).toBeVisible(SLOW);
    await expect(page.getByText('3.2 MB')).toBeVisible();
    await expect(page.getByRole('cell', { name: '£1,840.00' })).toBeVisible();
    await expect(page.getByRole('cell', { name: 'Paid' })).toBeVisible();
    await axeEverywhere(page);

    await page.getByRole('button', { name: 'Change plan' }).press('Enter');
    const dialog = page.getByRole('dialog', { name: 'Talk to us about your plan' });
    await expect(dialog.getByRole('radio', { name: /Business/ })).toBeChecked();
    await expectNoAxeViolations(page);
    await dialog.getByRole('radio', { name: /Team/ }).check();
    await dialog.getByRole('button', { name: 'Send request' }).press('Enter');
    await expect(page.getByText('Request sent')).toBeVisible(SLOW);
    await page.reload();
    await expect(page.getByText(/Change to Team requested on/)).toBeVisible(SLOW);
  });

  test('Data and privacy: links and the organisation export request', async () => {
    await page.goto(`${account.base}/settings/privacy`);
    await hydrated(page);
    await expect(page.getByRole('heading', { name: 'Tenant isolation' })).toBeVisible();
    await expect(page.getByText('Customer-managed key')).toHaveCount(0);
    await expect(page.getByRole('link', { name: 'Open data subject requests' })).toHaveAttribute(
      'href',
      `${account.base}/ledger?tab=dsar`,
    );
    await axeEverywhere(page);

    await page.getByRole('button', { name: 'Request export' }).press('Enter');
    const dialog = page.getByRole('dialog', { name: 'Request a full export?' });
    await expect(dialog).toContainText('Owners get a download link by email within 24 hours.');
    await expectNoAxeViolations(page);
    await dialog.getByRole('button', { name: 'Request export' }).press('Enter');
    await expect(page.getByText('Export requested')).toBeVisible(SLOW);
    await expect(page.getByText(/Last requested/)).toBeVisible();

    await page.getByRole('button', { name: 'Request export' }).press('Enter');
    await page
      .getByRole('dialog', { name: 'Request a full export?' })
      .getByRole('button', { name: 'Request export' })
      .press('Enter');
    await expect(
      page.getByText('An export was already requested in the last 24 hours.'),
    ).toBeVisible(SLOW);
  });
});
