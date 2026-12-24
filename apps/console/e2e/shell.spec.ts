import AxeBuilder from '@axe-core/playwright';
import { type Browser, expect, type Page, test } from '@playwright/test';
import { addMembership, addWorkspace } from './db-fixtures';
import { linkFromEmail } from './mailpit';

// BUILD_PLAN T1.3: the app shell. Sidebar groups and items, breadcrumbs, the organisation and
// workspace switcher (memberships only), the account menu (theme, keyboard shortcuts, sign out
// with confirmation), the command palette (Cmd/Ctrl+K), the notifications bell, toasts and the
// collapsible sidebar that becomes a drawer at 900 px and below. Keyboard only where it matters,
// axe in light and dark at 1440 px and 360 px. Needs the dev stack: Postgres migrated
// (`pnpm db:migrate`), Mailpit, and Docker for the fixture workspace and membership.

const PASSWORD = 'correct horse battery staple';
const SLOW = { timeout: 20_000 };
const DESKTOP = { width: 1440, height: 900 };
const MOBILE = { width: 360, height: 780 };
const OVERVIEW = /\/([a-z0-9-]+)\/(ws_[0-9a-z]{26})\/overview$/;
const unique = () => `${Date.now().toString(36)}${Math.random().toString(36).slice(2, 6)}`;
const octet = () => Math.floor(Math.random() * 254) + 1;

interface Account {
  email: string;
  organisation: string;
  slug: string;
  ws: string;
  base: string;
}

/** Each page with its rail section (D-354). */
const PAGES = [
  ['approvals', 'Approvals', 'Operate'],
  ['overview', 'Overview', 'Operate'],
  ['runs', 'Runs', 'Operate'],
  ['events', 'Events', 'Operate'],
  ['flows', 'Flows', 'Build'],
  ['agents', 'Agents', 'Build'],
  ['contracts', 'Contracts', 'Build'],
  ['knowledge', 'Knowledge', 'Build'],
  ['ledger', 'Audit ledger', 'Govern'],
  ['guardrails', 'Guardrails', 'Govern'],
  ['developers', 'Developers', 'Platform'],
  ['settings', 'Settings', 'Platform'],
] as const;

async function expectNoAxeViolations(page: Page, include?: string) {
  const builder = new AxeBuilder({ page });
  if (include) builder.include(include);
  const { violations } = await builder.analyze();
  expect(
    violations.map((v) => ({ rule: v.id, targets: v.nodes.map((n) => n.target.join(' ')) })),
  ).toEqual([]);
}

/** Waits until React has attached handlers, so the first click or key press is not lost. */
async function hydrated(page: Page) {
  await page.waitForFunction(() =>
    Array.from(document.querySelectorAll('button')).some((button) =>
      Object.keys(button).some((key) => key.startsWith('__react')),
    ),
  );
}

async function newPage(browser: Browser, options: Parameters<Browser['newContext']>[0] = {}) {
  const context = await browser.newContext({
    viewport: DESKTOP,
    reducedMotion: 'reduce',
    ...options,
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

/** Signs up and verifies a new owner; returns their organisation and primary workspace. */
async function createAccount(page: Page, label: string): Promise<Account> {
  const email = `shell-${label.toLowerCase()}-${unique()}@nqg.example`;
  const organisation = `${label} ${unique()}`;
  await page.goto('/sign-up');
  await hydrated(page);
  await page.getByLabel('Full name').fill('Morgan West');
  await page.getByLabel('Work email').fill(email);
  await page.getByLabel('Password', { exact: true }).fill(PASSWORD);
  await page.getByRole('checkbox', { name: 'I agree to the' }).check();
  await page.getByRole('button', { name: 'Continue' }).click();
  await page.getByLabel('Organisation name').fill(organisation);
  await page.getByRole('button', { name: 'Continue' }).click();
  await page.getByRole('button', { name: 'Continue' }).click();
  await page.getByRole('button', { name: 'Create organisation' }).click();
  await expect(page.getByRole('heading', { name: 'Check your email' })).toBeVisible(SLOW);
  const link = await linkFromEmail(email, 'Confirm your email');
  await page.goto(link.pathname + link.search);
  await expect(page.getByRole('heading', { name: 'Email verified' })).toBeVisible(SLOW);
  await signIn(page, email);
  const [, slug = '', ws = ''] = OVERVIEW.exec(new URL(page.url()).pathname) ?? [];
  return { email, organisation, slug, ws, base: `/${slug}/${ws}` };
}

async function openShell(page: Page, path: string) {
  await page.goto(path);
  await expect(page.getByRole('heading', { level: 1 })).toBeVisible(SLOW);
  await hydrated(page);
}

async function setTheme(page: Page, theme: 'Light' | 'Dark' | 'System') {
  await page.getByRole('button', { name: 'Account menu' }).click();
  await page.getByRole('menuitemradio', { name: theme }).click();
  await expect(page.getByRole('menu')).toHaveCount(0);
}

const sections = (page: Page) => page.getByRole('navigation', { name: 'Sections' });
const rail = (page: Page, name: string) =>
  sections(page).getByRole('button', { name, exact: false }).first();
const panel = (page: Page, section: string) =>
  page.getByRole('navigation', { name: `${section} pages` });
const crumbs = (page: Page) => page.getByRole('navigation', { name: 'Breadcrumb' });

test.describe('app shell', () => {
  test.describe.configure({ mode: 'serial', timeout: 120_000 });

  let owner: Account;
  let other: Account;
  let stagingId: string;
  let page: Page;

  test.beforeAll(async ({ browser }) => {
    test.setTimeout(240_000);
    const otherPage = await newPage(browser);
    other = await createAccount(otherPage, 'Other');
    await otherPage.context().close();
    page = await newPage(browser);
    owner = await createAccount(page, 'Shell');
    // States the console cannot create yet: a second workspace and a second membership.
    stagingId = addWorkspace(owner.slug, 'Staging');
    addMembership(other.slug, owner.email);
  });

  test.afterAll(async () => {
    await page?.context().close();
  });

  test('shows four sections on the rail and opens every page from the side panel', async () => {
    await openShell(page, `${owner.base}/overview`);
    await expect(sections(page).getByRole('button')).toHaveText([
      'Operate',
      'Build',
      'Govern',
      'Platform',
    ]);
    await expect(rail(page, 'Operate')).toHaveAttribute('aria-expanded', 'true');
    await expect(panel(page, 'Operate').getByRole('list', { name: 'Needs you' })).toBeVisible();

    for (const [key, title, section] of PAGES) {
      // Choosing a section shows its pages without leaving the page (D-354).
      if (!(await panel(page, section).isVisible())) {
        const from = page.url();
        await rail(page, section).click();
        await expect(panel(page, section)).toBeVisible();
        expect(page.url()).toBe(from);
      }
      const nav = panel(page, section);
      await nav.getByRole('link', { name: title, exact: true }).click();
      const expected =
        key === 'settings' ? `${owner.base}/settings/general` : `${owner.base}/${key}`;
      await expect(page).toHaveURL(expected, SLOW);
      await expect(page.getByRole('heading', { level: 1, name: title, exact: true })).toBeVisible(
        SLOW,
      );
      await expect(page).toHaveTitle(`${title === 'Settings' ? 'Settings' : title} · Weir`);
      await expect(nav.getByRole('link', { name: title, exact: true })).toHaveAttribute(
        'aria-current',
        'page',
      );
      await expect(nav.locator('[aria-current="page"]')).toHaveCount(1);
      await expect(crumbs(page)).toHaveText(`${section}/${title}`);
      await expect(rail(page, section)).toHaveAttribute('aria-current', 'true');
    }
    // The top bar has no live chip (owner, D-354); the panel footer shows the stream's state.
    await expect(page.locator('header').first().getByRole('status')).toHaveCount(0);
  });

  test('shows the empty states and the settings tabs', async () => {
    await openShell(page, `${owner.base}/flows`);
    await expect(page.getByRole('heading', { name: 'No flows yet' })).toBeVisible();
    await openShell(page, `${owner.base}/overview`);
    await expect(
      page.getByText(
        'Live view of Production: what is coming in, what is running and what needs a person.',
      ),
    ).toBeVisible();

    // D-338: the side rail, grouped by what each page changes, then You > Profile.
    await openShell(page, `${owner.base}/settings/members`);
    const rail = page.getByRole('navigation', { name: 'Settings' });
    await expect(rail.getByRole('link')).toHaveText([
      'Integrations',
      'Hand-off rules',
      'General',
      'Workspaces',
      'Members',
      'Security',
      'Model providers',
      'Billing and usage',
      'Data and privacy',
      'Profile',
    ]);
    await expect(rail.getByRole('link', { name: 'Members' })).toHaveAttribute(
      'aria-current',
      'page',
    );
    await expect(page.getByRole('heading', { level: 1, name: 'Members' })).toBeVisible();
    await expect(page.getByText('Organisation · every workspace')).toBeVisible();
    await rail.getByRole('searchbox', { name: 'Find a page in Settings' }).fill('sso');
    await expect(rail.getByRole('link')).toHaveText(['Security']);
    const missing = await page.goto(`${owner.base}/settings/nope`);
    expect(missing?.status()).toBe(404);
    await expect(page.getByRole('heading', { name: 'Page not found' })).toBeVisible(SLOW);
  });

  test('works from the keyboard: skip to the view, palette, shortcuts', async () => {
    await openShell(page, `${owner.base}/overview`);

    // The first Tab stop skips the rail, panel and top bar to the page.
    await page.locator('body').focus();
    await page.keyboard.press('Tab');
    const skip = page.getByRole('link', { name: 'Skip to content' });
    await expect(skip).toBeFocused();
    await page.keyboard.press('Enter');
    await expect(page.locator('main#view')).toBeFocused();

    // Every panel link is reachable with Tab and shows a focus ring.
    await page.getByRole('button', { name: 'Switch workspace or organisation' }).focus();
    await page.keyboard.press('Tab');
    const first = panel(page, 'Operate').getByRole('link', { name: 'Approvals' });
    await expect(first).toBeFocused();
    const ring = await first.evaluate((el) => getComputedStyle(el).boxShadow);
    expect(ring).not.toBe('none');
    for (let step = 0; step < 4; step += 1) await page.keyboard.press('Tab');
    await expect(panel(page, 'Operate').getByRole('link', { name: 'Events' })).toBeFocused();
    await page.keyboard.press('Enter');
    await expect(page).toHaveURL(`${owner.base}/events`, SLOW);

    // Ctrl+K (this browser is not on a Mac) opens the palette, also from an input.
    await page.keyboard.press('Control+k');
    const palette = page.getByRole('dialog', { name: 'Command palette' });
    await expect(palette).toBeVisible();
    const search = palette.getByRole('combobox', { name: 'Search' });
    await expect(search).toBeFocused();
    // Twelve pages, the actions this owner may run, three themes and Keyboard shortcuts (D-194).
    await expect(palette.getByRole('option')).toHaveCount(21);
    await search.fill('zzz');
    await expect(palette.getByText('No results for “zzz”.')).toBeVisible();
    await search.fill('LEDGER');
    await expect(palette.getByRole('option')).toHaveText([
      'Audit ledger',
      'Verify ledger integrity',
    ]);
    await page.keyboard.press('Enter');
    await expect(palette).toHaveCount(0);
    await expect(page).toHaveURL(`${owner.base}/ledger`, SLOW);
    // A screen reader starts on the new page, not on the control it came from.
    await expect(page.locator('main#view')).toBeFocused();

    // Toggle: the same keys close it again; Esc does too.
    await page.keyboard.press('Control+k');
    await expect(palette).toBeVisible();
    await page.keyboard.press('Control+k');
    await expect(palette).toHaveCount(0);
    await page.keyboard.press('Control+k');
    await page.keyboard.press('ArrowDown');
    await page.keyboard.press('Enter');
    await expect(page).toHaveURL(`${owner.base}/events`, SLOW);

    // Search button shows the platform shortcut and opens the palette.
    const searchButton = page.getByRole('button', { name: 'Search or type a command' });
    await expect(searchButton).toContainText('Ctrl K');
    await searchButton.click();
    await expect(palette).toBeVisible();
    await page.keyboard.press('Escape');
    await expect(palette).toHaveCount(0);
    await expect(searchButton).toBeFocused();

    // Help and docs from the keyboard, then the shortcuts dialog (D-354).
    await page.getByRole('button', { name: 'Help and docs' }).focus();
    await page.keyboard.press('Enter');
    const menu = page.getByRole('menu');
    await expect(menu).toBeVisible();
    await expect(menu.getByRole('menuitem')).toHaveText([
      /^Documentation/,
      /^What’s new/,
      'Setup guide',
      'Keyboard shortcuts',
    ]);
    await menu.getByRole('menuitem', { name: 'Keyboard shortcuts' }).focus();
    await page.keyboard.press('Enter');
    const shortcuts = page.getByRole('dialog', { name: 'Keyboard shortcuts' });
    await expect(shortcuts).toBeVisible();
    // Grouped (D-194): "Everywhere" heads the first rows, "Flow builder" the builder's keys.
    await expect(shortcuts.getByRole('rowheader', { name: 'Everywhere' })).toBeVisible();
    await expect(shortcuts.getByRole('row').nth(2)).toHaveText(/Ctrl K\s*Search and commands/);
    await expect(shortcuts.getByRole('row', { name: /F2\s*Rename selected step/ })).toBeVisible();
    await shortcuts.getByRole('button', { name: 'Close' }).last().click();
    await expect(shortcuts).toHaveCount(0);
  });

  test('switches theme between light, dark and system, and keeps it', async () => {
    await page.emulateMedia({ colorScheme: 'light' });
    await openShell(page, `${owner.base}/overview`);
    const html = page.locator('html');
    await expect(html).not.toHaveClass(/\bdark\b/);

    await setTheme(page, 'Dark');
    await expect(html).toHaveClass(/\bdark\b/);
    await page.reload();
    await expect(html).toHaveClass(/\bdark\b/);

    await setTheme(page, 'System');
    await expect(html).not.toHaveClass(/\bdark\b/);
    await page.emulateMedia({ colorScheme: 'dark' });
    await expect(html).toHaveClass(/\bdark\b/);

    await setTheme(page, 'Light');
    await expect(html).not.toHaveClass(/\bdark\b/);
    // The palette offers the same choices.
    await page.keyboard.press('Control+k');
    await page.getByRole('combobox', { name: 'Search' }).fill('dark theme');
    await page.keyboard.press('Enter');
    await expect(html).toHaveClass(/\bdark\b/);

    await setTheme(page, 'System');
    await page.emulateMedia({ colorScheme: 'light' });
    await expect(html).not.toHaveClass(/\bdark\b/);
  });

  test('hides the side panel with its button or "[", and remembers it', async () => {
    await openShell(page, `${owner.base}/runs`);
    const aside = page.locator('aside');
    expect((await aside.boundingBox())?.width).toBe(64 + 224 + 1);

    const toggle = page.getByRole('button', { name: 'Side panel' });
    await expect(toggle).toHaveAttribute('aria-expanded', 'true');
    await toggle.click();
    await expect(toggle).toHaveAttribute('aria-expanded', 'false');
    await expect.poll(async () => (await aside.boundingBox())?.width).toBe(64);
    // The rail still names the section and shows it as current.
    await expect(rail(page, 'Operate')).toHaveAttribute('aria-current', 'true');
    await rail(page, 'Operate').focus();
    await expect(page.getByRole('tooltip', { name: 'Operate' })).toBeVisible();

    await page.reload();
    await expect.poll(async () => (await aside.boundingBox())?.width).toBe(64);
    await page.locator('main#view').focus();
    await page.keyboard.press('[');
    await expect.poll(async () => (await aside.boundingBox())?.width).toBe(64 + 224 + 1);
    // Choosing the section already shown hides the panel; another section shows it again.
    await rail(page, 'Operate').click();
    await expect.poll(async () => (await aside.boundingBox())?.width).toBe(64);
    await rail(page, 'Govern').click();
    await expect(panel(page, 'Govern')).toBeVisible();
    await expect(page).toHaveURL(`${owner.base}/runs`);
    // "[" is typed, not caught, in a text field.
    await page.keyboard.press('Control+k');
    await page.getByRole('combobox', { name: 'Search' }).press('[');
    await expect(page.getByRole('combobox', { name: 'Search' })).toHaveValue('[');
    await page.keyboard.press('Escape');
    await expect(panel(page, 'Govern')).toBeVisible();
  });

  test('switches workspace and organisation among memberships only', async () => {
    await openShell(page, `${owner.base}/events`);
    const switcher = page.getByRole('button', { name: 'Switch workspace or organisation' });
    await expect(switcher).toContainText('Production');
    await expect(switcher).toContainText(`${owner.organisation} · Trial`);

    await switcher.click();
    const menu = page.getByRole('menu');
    await expect(menu.getByRole('menuitem')).toHaveText([
      'Production(current)',
      'Staging',
      // An owner may create workspaces (workspaces:manage, D-89).
      'New workspace',
      ...[owner.organisation, other.organisation]
        .sort((a, b) => a.localeCompare(b, 'en-GB', { sensitivity: 'base' }))
        .map((name) => (name === owner.organisation ? `${name}Trial(current)` : `${name}Trial`)),
      'Organisation settings',
    ]);
    // "New workspace" opens the Settings dialog from the switcher; Cancel returns to the switcher.
    await menu.getByRole('menuitem', { name: 'New workspace' }).click();
    const create = page.getByRole('dialog', { name: 'New workspace' });
    await expect(create.getByRole('textbox', { name: 'Name' })).toHaveAttribute(
      'placeholder',
      'e.g. Staging',
    );
    await expect(
      create.getByRole('checkbox', { name: 'Copy guardrail policies from Production' }),
    ).toBeChecked();
    await create.getByRole('button', { name: 'Cancel' }).click();
    await expect(create).toHaveCount(0);
    await expect(switcher).toBeFocused();
    await switcher.click();
    // The workspace keeps the page and drops to its list; a toast confirms it.
    await menu.getByRole('menuitem', { name: 'Staging' }).click();
    await expect(page).toHaveURL(`/${owner.slug}/${stagingId}/events`, SLOW);
    await expect(page.getByText('Switched workspace')).toBeVisible();
    await expect(crumbs(page)).toHaveText('Operate/Events');
    await expect(switcher).toContainText('Staging');

    await switcher.click();
    await page.getByRole('menuitem', { name: other.organisation }).click();
    await expect(page).toHaveURL(`${other.base}/overview`, SLOW);
    await expect(page.getByText('Switched organisation')).toBeVisible();
    await expect(
      page.getByText(`${other.organisation}. Data, keys and ledgers are fully separate.`),
    ).toBeVisible();
    await expect(switcher).toContainText(`${other.organisation} · Trial`);

    await switcher.click();
    await page.getByRole('menuitem', { name: 'Organisation settings' }).click();
    await expect(page).toHaveURL(`${other.base}/settings/general`, SLOW);
  });

  test('opens the notifications menu (T4.5)', async () => {
    await openShell(page, `${owner.base}/overview`);
    await page.getByRole('button', { name: 'Notifications' }).click();
    const panel = page.getByRole('menu', { name: 'Notifications' });
    await expect(panel).toContainText('You’re all caught up.');
    await page.keyboard.press('Escape');
    await expect(panel).toHaveCount(0);
  });

  test('shows a not found page inside the shell for unknown pages', async () => {
    const response = await page.goto(`${owner.base}/runs/run_123/extra`);
    expect(response?.status()).toBe(404);
    await expect(page.getByRole('heading', { level: 1, name: 'Page not found' })).toBeVisible(SLOW);
    await expect(crumbs(page)).toHaveText('Not found');
    await page.getByRole('link', { name: 'Go to overview' }).click();
    await expect(page).toHaveURL(`${owner.base}/overview`, SLOW);
  });

  for (const theme of ['light', 'dark'] as const) {
    for (const [width, viewport] of [
      ['1440', DESKTOP],
      ['360', MOBILE],
    ] as const) {
      test(`has no axe violations in ${theme} theme at ${width} px`, async ({ browser }) => {
        const axePage = await newPage(browser, { viewport, colorScheme: theme });
        try {
          await signIn(axePage, owner.email);
          for (const path of ['overview', 'flows', 'settings/general', 'nope']) {
            await openShell(axePage, `${owner.base}/${path}`);
            if (theme === 'dark') await expect(axePage.locator('html')).toHaveClass(/\bdark\b/);
            await expectNoAxeViolations(axePage);
          }

          await openShell(axePage, `${owner.base}/overview`);
          // At 360 px the menus live in the tab bar's More sheet.
          const drawer = axePage.getByRole('dialog', { name: 'More' });
          if (viewport === MOBILE) {
            await axePage.getByRole('button', { name: 'Operate' }).click();
            await expect(axePage.getByRole('dialog', { name: 'Operate' })).toBeVisible();
            await expectNoAxeViolations(axePage);
            await axePage.keyboard.press('Escape');
            await axePage.getByRole('button', { name: 'More' }).click();
            await expect(drawer).toBeVisible();
            await expectNoAxeViolations(axePage);
          }
          const menus =
            viewport === MOBILE
              ? ['Switch workspace or organisation', 'Help and docs', 'Account menu']
              : ['Switch workspace or organisation', 'Help and docs', 'Account menu', 'New'];
          for (const name of menus) {
            await axePage.getByRole('button', { name }).click();
            await expect(axePage.getByRole('menu')).toBeVisible();
            await expectNoAxeViolations(axePage, '[role="menu"]');
            await axePage.keyboard.press('Escape');
            await expect(axePage.getByRole('menu')).toHaveCount(0);
          }
          if (viewport === MOBILE) {
            await axePage.keyboard.press('Escape');
            await expect(drawer).toHaveCount(0);
          }

          await axePage.keyboard.press('Control+k');
          await expect(axePage.getByRole('dialog', { name: 'Command palette' })).toBeVisible();
          await expectNoAxeViolations(axePage);
          await axePage.keyboard.press('Escape');
          await expect(axePage.getByRole('dialog')).toHaveCount(0);

          await axePage.getByRole('button', { name: 'Notifications' }).click();
          await expect(axePage.getByRole('menu', { name: 'Notifications' })).toBeVisible();
          await expectNoAxeViolations(axePage, '[role="menu"]');
          await axePage.keyboard.press('Escape');
        } finally {
          await axePage.context().close();
        }
      });
    }
  }
});

test.describe('app shell at 360 px', () => {
  test.describe.configure({ timeout: 120_000 });

  test('uses a tab bar with sheets, closes them on navigation and shows only the current crumb', async ({
    browser,
  }) => {
    const page = await newPage(browser, { viewport: MOBILE });
    try {
      const account = await createAccount(page, 'Mobile');
      await openShell(page, `${account.base}/overview`);
      await expect(page.locator('aside')).toBeHidden();
      await expect(crumbs(page).getByText('Operate')).toBeHidden();
      await expect(crumbs(page).getByText('Overview')).toBeVisible();
      // The search button is an icon only.
      const search = page.getByRole('button', { name: 'Search or type a command' });
      expect((await search.boundingBox())?.width).toBeLessThanOrEqual(44);

      const tabs = page.getByRole('navigation', { name: 'Sections' });
      await expect(tabs.getByRole('button')).toHaveText([
        'Operate',
        'Build',
        'Govern',
        'Platform',
        'More',
      ]);
      for (const tab of await tabs.getByRole('button').all()) {
        expect((await tab.boundingBox())?.height).toBeGreaterThanOrEqual(44);
      }
      const govern = tabs.getByRole('button', { name: 'Govern' });
      await expect(govern).toHaveAttribute('aria-expanded', 'false');
      await govern.click();
      const sheet = page.getByRole('dialog', { name: 'Govern' });
      await expect(sheet).toBeVisible();
      await sheet.getByRole('link', { name: 'Audit ledger' }).click();
      await expect(page).toHaveURL(`${account.base}/ledger`, SLOW);
      await expect(sheet).toHaveCount(0);
      await expect(govern).toHaveAttribute('aria-current', 'true');
      await expect(crumbs(page)).toHaveText('Audit ledger', { useInnerText: true });

      // Nothing overflows sideways at 360 px.
      const overflow = await page.evaluate(
        () => document.documentElement.scrollWidth - document.documentElement.clientWidth,
      );
      expect(overflow).toBe(0);

      // Sign out from the account menu in More, with confirmation.
      const more = tabs.getByRole('button', { name: 'More' });
      const drawer = page.getByRole('dialog', { name: 'More' });
      await more.click();
      await drawer.getByRole('button', { name: 'Account menu' }).click();
      await page.getByRole('menuitem', { name: 'Sign out' }).click();
      const confirm = page.getByRole('dialog', { name: 'Sign out?' });
      await expect(confirm).toContainText('You will need to sign in again to continue.');
      await confirm.getByRole('button', { name: 'Cancel' }).click();
      await expect(confirm).toHaveCount(0);
      await expect(page).toHaveURL(`${account.base}/ledger`);

      await page.keyboard.press('Escape');
      await more.click();
      await drawer.getByRole('button', { name: 'Account menu' }).click();
      await page.getByRole('menuitem', { name: 'Sign out' }).click();
      await page
        .getByRole('dialog', { name: 'Sign out?' })
        .getByRole('button', { name: 'Sign out' })
        .click();
      await expect(page.getByRole('heading', { name: 'Sign in to Weir' })).toBeVisible(SLOW);
      await page.goto(`${account.base}/overview`);
      await expect(page).toHaveURL(/\/sign-in\?next=/, SLOW);
    } finally {
      await page.context().close();
    }
  });
});
