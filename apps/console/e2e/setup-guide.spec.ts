import AxeBuilder from '@axe-core/playwright';
import { type Browser, expect, type Page, test } from '@playwright/test';
import { linkFromEmail } from './mailpit';

// R4 (D-210): the setup guide for a new organisation. Sign up, see the welcome on Overview, take the
// guided setup, skip a step ("Do this later"), move on, exit, find the Overview card with real
// progress, hide it (Undo toast), and reopen it from Help and docs' Setup guide (D-354). Axe on the
// welcome, a guide step and the card in light and dark at 1440 px and 360 px. Needs the dev stack:
// Postgres migrated, Mailpit.

const PASSWORD = 'correct horse battery staple';
const SLOW = { timeout: 30_000 };
const DESKTOP = { width: 1440, height: 900 };
const MOBILE = { width: 360, height: 780 };
const OVERVIEW = /\/([a-z0-9-]+)\/(ws_[0-9a-z]{26})\/overview$/;
const WELCOME = "Let's get your first agent working";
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

async function signUp(page: Page): Promise<string> {
  const email = `setup-${unique()}@nqg.example`;
  await page.goto('/sign-up');
  await hydrated(page);
  await page.getByLabel('Full name').fill('Sam Example');
  await page.getByLabel('Work email').fill(email);
  await page.getByLabel('Password', { exact: true }).fill(PASSWORD);
  await page.getByRole('checkbox', { name: 'I agree to the' }).check();
  await page.getByRole('button', { name: 'Continue' }).click();
  await page.getByLabel('Organisation name').fill(`Setup ${unique()}`);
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

async function setTheme(page: Page, theme: 'Light' | 'Dark') {
  await page.getByRole('button', { name: 'Account menu' }).click();
  await page.getByRole('menuitemradio', { name: theme }).click();
  await expect(page.getByRole('menu')).toHaveCount(0);
}

async function expectAxeClean(page: Page, what: string) {
  for (const theme of ['Light', 'Dark'] as const) {
    await page.setViewportSize(DESKTOP);
    await setTheme(page, theme);
    for (const viewport of [DESKTOP, MOBILE]) {
      await page.setViewportSize(viewport);
      const { violations } = await new AxeBuilder({ page }).analyze();
      expect(
        violations.map((v) => ({ rule: v.id, targets: v.nodes.map((n) => n.target.join(' ')) })),
        `${what}, ${theme} at ${viewport.width} px`,
      ).toEqual([]);
    }
  }
  await page.setViewportSize(DESKTOP);
}

test('a new owner can take, skip, leave, hide and reopen the setup guide', async ({ browser }) => {
  test.setTimeout(180_000);
  const page = await newPage(browser);
  const base = await signUp(page);

  // Welcome, once, with the four choices.
  await expect(page.getByRole('heading', { level: 1, name: WELCOME })).toBeVisible(SLOW);
  await hydrated(page);
  for (const name of [/Guided setup/, /Start with a sample/, /Build my own/, /Skip for now/]) {
    await expect(page.getByRole('button', { name })).toBeVisible();
  }
  await expectAxeClean(page, 'welcome');
  await page.getByRole('button', { name: /Guided setup/ }).click();

  // Step 1: the providers form is embedded; leave it for later.
  await expect(page).toHaveURL(`${base}/setup?step=provider`, SLOW);
  await expect(page.getByRole('heading', { level: 2, name: 'Connect a model' })).toBeVisible(SLOW);
  await expect(page.getByText('Step 1 of 8')).toBeVisible();
  const rail = page.getByRole('navigation', { name: 'Setup steps' });
  await expect(rail.getByRole('button', { name: /Connect a model/ })).toHaveAttribute(
    'aria-current',
    'step',
  );
  await page.getByRole('button', { name: 'Do this later' }).click();

  // Step 2: the skipped step says so in the rail, from the server.
  await expect(page.getByRole('heading', { level: 2, name: 'Add knowledge' })).toBeVisible();
  await expect(
    rail.getByRole('button', { name: /Connect a model.*Skipped for now/ }),
  ).toBeVisible();
  await expect(
    rail.getByRole('button', { name: /Connect your systems \(Optional\)/ }),
  ).toBeVisible();
  await expect(page.getByRole('button', { name: 'Add files' })).toBeVisible();
  await expectAxeClean(page, 'guide step');

  // Back returns to step 1; Exit setup goes to Overview.
  await page.getByRole('button', { name: 'Back' }).click();
  await expect(page.getByRole('heading', { level: 2, name: 'Connect a model' })).toBeVisible();
  await page.getByRole('button', { name: 'Exit setup' }).click();
  await expect(page).toHaveURL(`${base}/overview`, SLOW);

  // The card: real progress, no welcome again.
  await expect(page.getByRole('heading', { level: 1, name: 'Overview' })).toBeVisible(SLOW);
  const card = page.locator('[data-setup-guide]');
  await expect(card.getByText(/^0 of 8 done\. Next: add knowledge\.$/)).toBeVisible();
  await expect(card.locator('[data-step="provider"]')).toContainText('Skipped for now');
  await expectAxeClean(page, 'Overview card');

  // Hide, with Undo; then hidden for good until reopened.
  await hydrated(page);
  await card.getByRole('button', { name: 'Hide guide' }).click();
  await expect(card).toHaveCount(0);
  await expect(page.getByText(/Setup guide hidden/)).toBeVisible();
  await page.getByRole('button', { name: 'Undo' }).click();
  await expect(page.locator('[data-setup-guide]')).toBeVisible(SLOW);
  // Hiding is optimistic: wait for the server action to answer before reloading.
  const saved = page.waitForResponse(
    (response) => response.request().method() === 'POST' && response.ok(),
  );
  await page.locator('[data-setup-guide]').getByRole('button', { name: 'Hide guide' }).click();
  await saved;
  await expect(page.locator('[data-setup-guide]')).toHaveCount(0);
  await page.reload();
  await expect(page.getByRole('heading', { level: 1, name: 'Overview' })).toBeVisible(SLOW);
  await expect(page.locator('[data-setup-guide]')).toHaveCount(0);

  // Reopen from Help and docs.
  await hydrated(page);
  await page.getByRole('button', { name: 'Help and docs' }).click();
  await page.getByRole('menuitem', { name: 'Setup guide' }).click();
  await expect(page).toHaveURL(new RegExp(`${base}/setup`), SLOW);
  await expect(page.getByRole('navigation', { name: 'Setup steps' })).toBeVisible(SLOW);
  await page.getByRole('button', { name: 'Exit setup' }).click();
  await expect(page.locator('[data-setup-guide]')).toBeVisible(SLOW);
});
