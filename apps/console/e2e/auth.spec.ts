import AxeBuilder from '@axe-core/playwright';
import { expect, type Page, test } from '@playwright/test';
import { AUTH_COPY } from '@weir/schemas';
import { countEmails, linkFromEmail } from './mailpit';
import { SETUP_PATH, SETUP_TOKEN, setUpOrganisation, submitSetUp } from './set-up';
import { sql } from './sweep-tenant';

// BUILD_PLAN T1.1: first-run set-up (ADR 0004), sign in, verify an address through the emailed
// link (read from Mailpit), sign out and reset the password; axe clean in light and dark at 360 px and 1440 px.
// Needs the dev stack: `pnpm db:migrate` against local Postgres, plus Mailpit.

const PASSWORD = 'correct horse battery staple';
/** For results of a submit or navigation, which `next dev` may compile first. */
const SLOW = { timeout: 20_000 };
const unique = () => `${Date.now().toString(36)}${Math.random().toString(36).slice(2, 6)}`;

async function expectNoAxeViolations(page: Page) {
  const { violations } = await new AxeBuilder({ page }).analyze();
  expect(
    violations.map((v) => ({ rule: v.id, targets: v.nodes.map((n) => n.target.join(' ')) })),
  ).toEqual([]);
}

/** Waits until React has attached handlers, so the first click is not lost. */
async function hydrated(page: Page) {
  await page.waitForFunction(() =>
    Array.from(document.querySelectorAll('form')).some((form) =>
      Object.keys(form).some((key) => key.startsWith('__react')),
    ),
  );
}

/**
 * The signed-in home page: Overview, or for the first Owner of a new organisation the setup welcome
 * on the same URL (R4, D-210). `next dev` compiles it on first use, which can take a while.
 */
async function expectHome(page: Page) {
  await expect(
    page.getByRole('heading', {
      level: 1,
      name: /^(Overview|Let's get your first agent working)$/,
    }),
  ).toBeVisible(SLOW);
}

async function setUp(page: Page, email: string, organisation: string) {
  await setUpOrganisation(page, { name: 'Morgan West', email, password: PASSWORD, organisation });
}

async function signOut(page: Page) {
  // The sign-out page (the shell's account menu has its own confirmation, see shell.spec.ts).
  await page.goto('/sign-out');
  await hydrated(page);
  await expect(page.getByRole('heading', { name: 'Sign out?' })).toBeVisible(SLOW);
  await page.getByRole('button', { name: 'Sign out' }).click();
  await expect(page.getByRole('heading', { name: 'Sign in to Weir' })).toBeVisible(SLOW);
}

async function signIn(page: Page, email: string, password = PASSWORD) {
  await page.goto('/sign-in');
  await hydrated(page);
  await page.getByLabel('Work email').fill(email);
  await page.getByLabel('Password', { exact: true }).fill(password);
  await page.getByRole('button', { name: 'Sign in' }).click();
}

test.describe('set-up, verification and sign-in', () => {
  // `next dev` compiles each route and server action on first use; these flows touch many.
  test.describe.configure({ timeout: 90_000 });
  // Each test is its own client network, so the per-IP set-up and sign-in limits (D-04) apply
  // per test rather than across runs. Behind Caddy the last X-Forwarded-For hop is the client.
  test.beforeEach(async ({ page }) => {
    const octet = () => Math.floor(Math.random() * 254) + 1;
    await page.setExtraHTTPHeaders({ 'x-forwarded-for': `10.${octet()}.${octet()}.${octet()}` });
  });

  test('sets up the server from the link, signs in and out', async ({ page }) => {
    const email = `owner-${unique()}@nqg.example`;
    await setUp(page, email, `NQG ${unique()}`);
    await expectHome(page);
    // Signed in: the auth pages send you home.
    await page.goto('/sign-in');
    await expectHome(page);

    await signOut(page);
    await page.goto('/');
    await expect(page).toHaveURL(/\/sign-in$/, SLOW);
    await signIn(page, email);
    await expectHome(page);
  });

  test('shows no form without the right set-up link', async ({ page }) => {
    // The old sign-up address leads here too.
    await page.goto('/sign-up');
    await expect(page).toHaveURL(/\/setup$/, SLOW);
    await expect(page.getByRole('heading', { name: 'This server is not set up yet' })).toBeVisible(
      SLOW,
    );
    await expect(page.getByRole('textbox')).toHaveCount(0);

    await page.goto(`/setup?token=${SETUP_TOKEN.slice(0, -1)}`);
    await expect(page.getByRole('heading', { name: 'This set-up link does not work' })).toBeVisible(
      SLOW,
    );
    await expect(page.getByRole('textbox')).toHaveCount(0);
    await expect(page.locator('body')).not.toContainText(SETUP_TOKEN);
  });

  test('refuses an email that already has an account', async ({ page }) => {
    const email = `dupe-${unique()}@nqg.example`;
    await setUp(page, email, `First ${unique()}`);
    await signOut(page);
    await submitSetUp(page, {
      name: 'Morgan West',
      email,
      password: PASSWORD,
      organisation: `Second ${unique()}`,
    });
    await expect(page.getByText(AUTH_COPY.setUpEmailTaken)).toBeVisible(SLOW);
    await expect(page.getByLabel('Work email')).toHaveAttribute('aria-invalid', 'true');
  });

  test('asks an unverified person to confirm their address first', async ({ page }) => {
    // Set-up and invitations verify the address, so only an older account can be unverified (D-03).
    const email = `unverified-${unique()}@nqg.example`;
    await setUp(page, email, `Unverified ${unique()}`);
    await signOut(page);
    sql(`update users set email_verified = false where email = '${email}'`);

    await signIn(page, email);
    await expect(page.getByRole('heading', { name: 'Verify your email' })).toBeVisible(SLOW);
    const link = await linkFromEmail(email, 'Confirm your email');
    expect(link.pathname).toBe('/verify-email');
    await page.goto(link.pathname + link.search);
    await expect(page.getByRole('heading', { name: 'Email verified' })).toBeVisible(SLOW);
    await page.getByRole('link', { name: 'Sign in' }).click();
    await expect(page.getByLabel('Work email')).toHaveValue(email);
    // Opening the link again is harmless: it signs nobody in.
    await page.goto(link.pathname + link.search);
    await expect(page.getByRole('heading', { name: 'Email verified' })).toBeVisible(SLOW);
    // A tampered token is refused.
    await page.goto(`${link.pathname}?token=${link.searchParams.get('token')}x`);
    await expect(page.getByRole('heading', { name: 'Link not valid' })).toBeVisible(SLOW);

    await signIn(page, email);
    await expectHome(page);
  });

  test('rejects wrong credentials without saying which part was wrong', async ({ page }) => {
    await signIn(page, `nobody-${unique()}@nqg.example`, 'not the right password');
    await expect(page.locator('[data-slot="alert"]')).toHaveText('Email or password is incorrect.');
  });

  test('validates inline and focuses the first invalid field', async ({ page }) => {
    await page.goto(SETUP_PATH);
    await hydrated(page);
    await page.getByLabel('Work email').fill('not-an-email');
    await page.getByLabel('Password', { exact: true }).fill('short');
    await page.getByRole('button', { name: 'Create organisation' }).click();
    await expect(page.getByLabel('Full name')).toBeFocused();
    await expect(page.getByLabel('Full name')).toHaveAttribute('aria-invalid', 'true');
    await expect(page.getByText('Enter a valid work email.')).toBeVisible();
    await expect(page.getByText('Use at least 12 characters.')).toBeVisible();
    await expect(page.getByText('Enter your organisation name.')).toBeVisible();
  });

  test('resets a forgotten password with a single-use link', async ({ page }) => {
    const email = `reset-${unique()}@nqg.example`;
    await setUp(page, email, `Reset ${unique()}`);
    await signOut(page);

    await page.goto('/forgot-password');
    await hydrated(page);
    await page.getByLabel('Work email').fill(email);
    await page.getByRole('button', { name: 'Send reset link' }).click();
    await expect(page.getByText(`If an account exists for ${email}`)).toBeVisible(SLOW);

    const reset = await linkFromEmail(email, 'Reset your Weir password');
    await page.goto(reset.pathname + reset.search);
    await hydrated(page);
    const newPassword = 'a brand new passphrase';
    await page.getByLabel('New password').fill(newPassword);
    await page.getByRole('button', { name: 'Set password' }).click();
    await expect(page.getByText('Your password has been changed.')).toBeVisible(SLOW);
    await linkFromEmail(email, 'Your Weir password was changed');

    // A used link says so on arrival, before anyone types a password.
    await page.goto(reset.pathname + reset.search);
    await expect(page.getByRole('heading', { name: 'Link not valid' })).toBeVisible(SLOW);
    await expect(page).toHaveTitle(/Link not valid/);
    await expect(page.getByLabel('New password')).toHaveCount(0);

    await signIn(page, email, newPassword);
    await expectHome(page);
  });

  test('never reveals whether an address has an account when resetting', async ({ page }) => {
    const email = `ghost-${unique()}@nqg.example`;
    await page.goto('/forgot-password');
    await hydrated(page);
    await page.getByLabel('Work email').fill(email);
    await page.getByRole('button', { name: 'Send reset link' }).click();
    await expect(page.getByText(`If an account exists for ${email}`)).toBeVisible(SLOW);
    expect(await countEmails(email)).toBe(0);
  });

  test('can be completed with the keyboard alone', async ({ page }) => {
    const email = `keys-${unique()}@nqg.example`;
    await page.goto(SETUP_PATH);
    await hydrated(page);
    await expect(page.getByLabel('Full name')).toBeFocused();
    await page.keyboard.type('Morgan West');
    await page.keyboard.press('Tab');
    await page.keyboard.type(email);
    await page.keyboard.press('Tab');
    await page.keyboard.type(PASSWORD);
    await page.keyboard.press('Tab'); // Show password
    await page.keyboard.press('Tab');
    await expect(page.getByLabel('Organisation name')).toBeFocused();
    await page.keyboard.type('Keys and Co');
    await expect(page.getByText(/Your address will be .*\/keys-and-co\./)).toBeVisible();
    await page.keyboard.press('Tab');
    await expect(page.getByRole('button', { name: 'Create organisation' })).toBeFocused();
    await page.keyboard.press('Enter');
    await expectHome(page);
  });
});

const PAGES = [
  '/sign-in',
  SETUP_PATH,
  '/setup',
  '/setup?token=wrong',
  '/forgot-password',
  '/reset-password',
  '/verify-email',
];

for (const colorScheme of ['light', 'dark'] as const) {
  for (const width of [360, 1440]) {
    test.describe(`auth pages in ${colorScheme} at ${width}px`, () => {
      test.use({ colorScheme, viewport: { width, height: 900 }, reducedMotion: 'reduce' });

      test('have no axe violations and no horizontal scroll', async ({ page }) => {
        // Seven page loads and seven axe scans: more than the default 30 s under a parallel run.
        test.setTimeout(90_000);
        for (const path of PAGES) {
          await page.goto(path);
          await expect(page.getByRole('heading', { level: 1 })).toBeVisible(SLOW);
          if (colorScheme === 'dark') await expect(page.locator('html')).toHaveClass(/\bdark\b/);
          // The visual side shows above 1080 px only, as on the website (D-AUTH).
          await expect(page.getByLabel('About Weir')).toBeVisible({ visible: width > 1080 });
          const overflow = await page.evaluate(
            () => document.documentElement.scrollWidth - document.documentElement.clientWidth,
          );
          expect(overflow, `${path} scrolls sideways`).toBe(0);
          await expectNoAxeViolations(page);
        }
      });

      test('offers single sign-on as a step of the panel, keyboard first', async ({ page }) => {
        await page.goto('/sign-in');
        await hydrated(page);
        await page.getByLabel('Work email').fill('someone@nqg.example');
        await page.getByRole('button', { name: 'Continue with SSO' }).focus();
        await page.keyboard.press('Enter');
        await expect(page.getByRole('heading', { level: 1, name: 'Single sign-on' })).toBeVisible();
        await expect(page.getByLabel('Work email')).toBeFocused();
        await expect(page.getByLabel('Work email')).toHaveValue('someone@nqg.example');
        await expect(page.getByRole('button', { name: 'Continue to your provider' })).toBeVisible();
        await expectNoAxeViolations(page);
        await page.getByRole('button', { name: 'Use a different method' }).click();
        await expect(
          page.getByRole('heading', { level: 1, name: 'Sign in to Weir' }),
        ).toBeVisible();
        await expect(page.getByRole('button', { name: 'Continue with SSO' })).toBeFocused();
        await expect(page.getByRole('button', { name: 'Use a passkey' })).toBeVisible();
        await expect(page.getByLabel('Work email')).toHaveValue('someone@nqg.example');
      });

      test('shows inline errors accessibly', async ({ page }) => {
        await page.goto(SETUP_PATH);
        await hydrated(page);
        await page.getByRole('button', { name: 'Create organisation' }).click();
        await expect(page.getByText('Enter your full name.')).toBeVisible();
        await expectNoAxeViolations(page);
      });
    });
  }
}
