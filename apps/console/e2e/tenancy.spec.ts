import AxeBuilder from '@axe-core/playwright';
import { type Browser, expect, type Page, test } from '@playwright/test';
import { linkFromEmail } from './mailpit';

// BUILD_PLAN T1.2: the console lives under /[org]/[ws]; another organisation's URL, a foreign
// workspace and unknown IDs all answer 404 with the prototype's not-found page (SEC-01, D-88).
// Needs the dev stack: `pnpm db:migrate` against local Postgres, plus Mailpit.

const PASSWORD = 'correct horse battery staple';
const SLOW = { timeout: 20_000 };
const unique = () => `${Date.now().toString(36)}${Math.random().toString(36).slice(2, 6)}`;
const octet = () => Math.floor(Math.random() * 254) + 1;
/** A well-formed workspace TypeID that no organisation has. */
const UNKNOWN_WS = 'ws_01jzzzzzzzzzzzzzzzzzzzzzzz';
const OVERVIEW = /\/([a-z0-9-]+)\/(ws_[0-9a-z]{26})\/overview$/;

interface Account {
  email: string;
  slug: string;
  ws: string;
  overview: string;
}

async function hydrated(page: Page) {
  await page.waitForFunction(() =>
    Array.from(document.querySelectorAll('form')).some((form) =>
      Object.keys(form).some((key) => key.startsWith('__react')),
    ),
  );
}

/** A new page on its own client network, so the per-IP limits (D-04, D-83) never interfere. */
async function newPage(browser: Browser, options: Parameters<Browser['newContext']>[0] = {}) {
  const context = await browser.newContext({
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
}

/** Signs up, verifies the email, signs in and returns where `/` landed. */
async function createAccount(page: Page, label: string): Promise<Account> {
  const email = `${label}-${unique()}@nqg.example`;
  await page.goto('/sign-up');
  await hydrated(page);
  await page.getByLabel('Full name').fill('Morgan West');
  await page.getByLabel('Work email').fill(email);
  await page.getByLabel('Password', { exact: true }).fill(PASSWORD);
  await page.getByRole('checkbox', { name: 'I agree to the' }).check();
  await page.getByRole('button', { name: 'Continue' }).click();
  await page.getByLabel('Organisation name').fill(`${label} ${unique()}`);
  await page.getByRole('button', { name: 'Continue' }).click();
  await page.getByRole('button', { name: 'Continue' }).click();
  await page.getByRole('button', { name: 'Create organisation' }).click();
  await expect(page.getByRole('heading', { name: 'Check your email' })).toBeVisible(SLOW);
  const link = await linkFromEmail(email, 'Confirm your email');
  await page.goto(link.pathname + link.search);
  await expect(page.getByRole('heading', { name: 'Email verified' })).toBeVisible(SLOW);

  await signIn(page, email);
  await expect(page).toHaveURL(OVERVIEW, SLOW);
  // A new Owner sees the setup welcome on Overview first (R4, D-210).
  await expect(
    page.getByRole('heading', {
      level: 1,
      name: /^(Overview|Let's get your first agent working)$/,
    }),
  ).toBeVisible(SLOW);
  const overview = new URL(page.url()).pathname;
  const [, slug = '', ws = ''] = OVERVIEW.exec(overview) ?? [];
  return { email, slug, ws, overview };
}

async function expectNotFound(page: Page, path: string) {
  const response = await page.goto(path);
  expect(response?.status(), path).toBe(404);
  await expect(page.getByRole('heading', { name: 'Page not found' })).toBeVisible();
  await expect(page.getByText('That address does not exist in Weir.')).toBeVisible();
  // Nothing about the other tenant leaks into the page: no app shell, no workspace or org names.
  await expect(page.getByRole('navigation', { name: 'Sections' })).toHaveCount(0);
  await expect(page.getByRole('button', { name: 'Switch workspace or organisation' })).toHaveCount(
    0,
  );
}

test.describe('tenant routes', () => {
  test.describe.configure({ mode: 'serial', timeout: 120_000 });

  let alpha: Account;
  let beta: Account;
  let alphaPage: Page;

  test.beforeAll(async ({ browser }) => {
    test.setTimeout(180_000);
    const betaPage = await newPage(browser);
    beta = await createAccount(betaPage, 'Beta');
    await betaPage.context().close();
    alphaPage = await newPage(browser);
    alpha = await createAccount(alphaPage, 'Alpha');
  });

  test.afterAll(async () => {
    await alphaPage?.context().close();
  });

  test('sends a signed-in user from / to their workspace overview', async () => {
    const page = alphaPage;
    await page.goto('/');
    await expect(page).toHaveURL(alpha.overview, SLOW);
    expect(alpha.slug).not.toBe(beta.slug);
    expect(alpha.ws).not.toBe(beta.ws);

    // The organisation and workspace roots lead to the same overview.
    await page.goto(`/${alpha.slug}`);
    await expect(page).toHaveURL(alpha.overview, SLOW);
    await page.goto(`/${alpha.slug}/${alpha.ws}`);
    await expect(page).toHaveURL(alpha.overview, SLOW);
  });

  test("answers 404 for another organisation's URL", async () => {
    const page = alphaPage;
    await expectNotFound(page, beta.overview);
    await expectNotFound(page, `/${beta.slug}/${beta.ws}`);
    await expectNotFound(page, `/${beta.slug}`);
    // Mixing the two: a foreign organisation with one's own workspace, and the other way round.
    await expectNotFound(page, `/${beta.slug}/${alpha.ws}/overview`);
    await expectNotFound(page, `/${alpha.slug}/${beta.ws}/overview`);
  });

  test('answers 404 for unknown or malformed organisations and workspaces', async () => {
    const page = alphaPage;
    await expectNotFound(page, `/${alpha.slug}/${UNKNOWN_WS}/overview`);
    await expectNotFound(page, `/no-such-org-${unique()}/${alpha.ws}/overview`);
    await expectNotFound(page, `/${alpha.slug}/production/overview`);
    await expectNotFound(page, `/${alpha.slug.toUpperCase()}/${alpha.ws}/overview`);

    // An unknown page in one's own workspace is a 404 inside the app shell (T1.3).
    const response = await page.goto(`/${alpha.slug}/${alpha.ws}/no-such-page`);
    expect(response?.status()).toBe(404);
    await expect(page.getByRole('heading', { name: 'Page not found' })).toBeVisible();
    await expect(page.getByRole('navigation', { name: 'Sections' })).toBeVisible();
    await expect(page.getByRole('link', { name: 'Go to overview' })).toHaveAttribute(
      'href',
      alpha.overview,
    );
  });

  test('takes a signed-out visitor to sign-in and back to the workspace', async ({ browser }) => {
    const page = await newPage(browser);
    await page.goto(alpha.overview);
    await expect(page).toHaveURL(/\/sign-in\?next=/, SLOW);
    expect(new URL(page.url()).searchParams.get('next')).toBe(alpha.overview);
    // A signed-out visitor learns nothing either: the same redirect for a foreign URL.
    await page.goto(beta.overview);
    await expect(page).toHaveURL(/\/sign-in\?next=/, SLOW);

    await page.goto(`/sign-in?next=${encodeURIComponent(`/${alpha.slug}/${alpha.ws}`)}`);
    await hydrated(page);
    await page.getByLabel('Work email').fill(alpha.email);
    await page.getByLabel('Password', { exact: true }).fill(PASSWORD);
    await page.getByRole('button', { name: 'Sign in' }).click();
    await expect(page).toHaveURL(alpha.overview, SLOW);
    await page.context().close();
  });

  test('leads back to the overview from the not-found page by keyboard', async () => {
    const page = alphaPage;
    await expectNotFound(page, beta.overview);
    // Under `next dev` the dev tools overlay (absent in production) takes focus first.
    await page.evaluate(() => {
      for (const portal of document.querySelectorAll('nextjs-portal')) portal.remove();
    });
    const link = page.getByRole('link', { name: 'Go to overview' });
    await page.keyboard.press('Tab');
    await expect(link).toBeFocused();
    await page.keyboard.press('Enter');
    await expect(page).toHaveURL(alpha.overview, SLOW);
  });

  for (const colorScheme of ['light', 'dark'] as const) {
    for (const width of [360, 1440]) {
      test(`not-found and overview pages are accessible in ${colorScheme} at ${width}px`, async ({
        browser,
      }) => {
        const page = await newPage(browser, {
          colorScheme,
          viewport: { width, height: 900 },
          reducedMotion: 'reduce',
          storageState: await alphaPage.context().storageState(),
        });
        for (const path of [beta.overview, alpha.overview]) {
          await page.goto(path);
          await expect(page.getByRole('heading', { level: 1 })).toBeVisible(SLOW);
          if (colorScheme === 'dark') {
            await expect(page.locator('html'), path).toHaveClass(/\bdark\b/);
          }
          const overflow = await page.evaluate(
            () => document.documentElement.scrollWidth - document.documentElement.clientWidth,
          );
          expect(overflow, `${path} scrolls sideways`).toBe(0);
          const { violations } = await new AxeBuilder({ page }).analyze();
          expect(
            violations.map((v) => ({
              rule: v.id,
              targets: v.nodes.map((n) => n.target.join(' ')),
            })),
          ).toEqual([]);
        }
        await page.context().close();
      });
    }
  }
});
