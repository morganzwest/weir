import { expect, test } from '@playwright/test';
import {
  DESKTOP,
  expectNoAxeViolations,
  freshTotp,
  hydrated,
  linkFromEmail,
  literal,
  MOBILE,
  newPage,
  OVERVIEW,
  SLOW,
  signOut,
  sql,
  submitSignIn,
  unique,
} from './gate';

// Release gate journey 1 (SPEC §12 item 1, FR-10, D-36, D-137): sign-in with two-factor. A new
// owner signs up and verifies the email, is sent to set up an authenticator by the organisation's
// "Require two-factor" (password, QR and key, first code, recovery codes), signs out, and signs back in with the password and a
// TOTP code; a wrong code is refused; a recovery code works once. The code screen and the setup
// steps pass axe in light and dark at 1440 px and 360 px.

const PASSWORD = 'correct horse battery staple';

test('journey 1: sign-in with two-factor (TOTP and a recovery code)', async ({ browser }) => {
  test.setTimeout(300_000);
  const page = await newPage(browser);
  const email = `gate-2fa-${unique()}@nqg.example`;

  // Sign up and verify the email (FR-01, D-03).
  await page.goto('/sign-up');
  await hydrated(page);
  await page.getByLabel('Full name').fill('Riley Gate');
  await page.getByLabel('Work email').fill(email);
  await page.getByLabel('Password', { exact: true }).fill(PASSWORD);
  await page.getByRole('checkbox', { name: 'I agree to the' }).check();
  await page.getByRole('button', { name: 'Continue' }).click();
  await page.getByLabel('Organisation name').fill(`Gate ${unique()}`);
  await page.getByRole('button', { name: 'Continue' }).click();
  await page.getByRole('button', { name: 'Continue' }).click();
  await page.getByRole('button', { name: 'Create organisation' }).click();
  await expect(page.getByRole('heading', { name: 'Check your email' })).toBeVisible(SLOW);
  const link = await linkFromEmail(email, 'Confirm your email');
  await page.goto(link.pathname + link.search);
  await expect(page.getByRole('heading', { name: 'Email verified' })).toBeVisible(SLOW);
  // FR-10, D-36 (T7.2): a new organisation requires two-factor, so the first sign-in goes straight
  // to set-up and names the organisation; the console stays closed until it is done.
  await submitSignIn(page, email, PASSWORD);
  await expect(page).toHaveURL(/\/two-factor\/setup\?next=/, SLOW);
  const next = new URL(page.url()).searchParams.get('next') ?? '';
  const [, slug = '', ws = ''] = OVERVIEW.exec(next) ?? [];
  const base = `/${slug}/${ws}`;
  await expect(page.getByText(/requires two-factor authentication/)).toBeVisible();
  await expect(
    page.getByRole('heading', { name: 'Set up two-factor authentication' }),
  ).toBeVisible();
  await hydrated(page);
  await page.getByLabel('Password', { exact: true }).fill('not my password at all');
  await page.getByRole('button', { name: 'Continue' }).click();
  await expect(page.getByText('That password is not correct.')).toBeVisible(SLOW);
  await page.getByLabel('Password', { exact: true }).fill(PASSWORD);
  await page.getByRole('button', { name: 'Continue' }).click();
  await expect(page.getByRole('img', { name: 'QR code for your authenticator app' })).toBeVisible(
    SLOW,
  );
  const key = ((await page.getByTestId('two-factor-setup-key').textContent()) ?? '').replace(
    /\s+/g,
    '',
  );
  expect(key).toMatch(/^[A-Z2-7]{16,}$/);
  await expectNoAxeViolations(page);
  const enrolCode = await freshTotp(page, key);
  await page.getByRole('textbox', { name: 'Digit 1' }).fill(enrolCode);
  await expect(page.getByRole('heading', { name: 'Save your recovery codes' })).toBeVisible(SLOW);
  const codes = await page
    .getByRole('list', { name: 'Recovery codes' })
    .getByRole('listitem')
    .allTextContents();
  expect(codes).toHaveLength(10);
  for (const code of codes) expect(code).toMatch(/^[a-z0-9]{5}-[a-z0-9]{5}$/);
  // Axe on the recovery codes step in dark at 360 px (light at 1440 px was checked on the QR step).
  await page.emulateMedia({ colorScheme: 'dark' });
  await page.setViewportSize(MOBILE);
  await expectNoAxeViolations(page);
  await page.setViewportSize(DESKTOP);
  await page.emulateMedia({ colorScheme: 'light' });
  await page.getByRole('button', { name: 'Continue' }).click();
  await expect(page.getByText('Confirm you have saved your recovery codes.')).toBeVisible();
  await page.getByRole('checkbox', { name: 'I’ve saved these codes' }).check();
  await page.getByRole('button', { name: 'Continue' }).click();
  await expect(page).toHaveURL(OVERVIEW, SLOW);
  // Stored sealed: the database never holds the key or a recovery code in the clear.
  const [stored] = sql<{ secret: string; codes: string; enabled: boolean }>(
    `select t.secret, t.backup_codes as codes, u.two_factor_enabled as enabled
       from two_factors t join users u on u.id = t.user_id where u.email = ${literal(email)}`,
  );
  expect(stored?.enabled).toBe(true);
  expect(stored?.secret).not.toContain(key);
  for (const code of codes) expect(stored?.codes).not.toContain(code);

  // Sign out, then the password alone is not enough: the code screen.
  await signOut(page);
  await submitSignIn(page, email, PASSWORD);
  await expect(page).toHaveURL(/\/two-factor$/, SLOW);
  await expect(page.getByRole('heading', { name: 'Check your authenticator' })).toBeVisible();
  await hydrated(page);
  await expect(page.getByRole('group', { name: '6-digit code' })).toBeVisible();
  await expect(page.getByRole('checkbox', { name: 'Trust this device for 30 days' })).toBeChecked();
  // No session yet: the console sends the visitor back to sign in.
  const blocked = await page.context().newPage();
  await blocked.goto(base);
  await expect(blocked).toHaveURL(/\/sign-in/, SLOW);
  await blocked.close();

  // Axe on the code screen, light and dark (system preference), 1440 px and 360 px.
  for (const scheme of ['light', 'dark'] as const) {
    await page.emulateMedia({ colorScheme: scheme });
    for (const size of [DESKTOP, MOBILE]) {
      await page.setViewportSize(size);
      await expectNoAxeViolations(page);
    }
  }
  await page.setViewportSize(DESKTOP);
  await page.emulateMedia({ colorScheme: 'light' });

  // A wrong code is refused; the right one (typed one digit at a time) signs in.
  await page.getByRole('checkbox', { name: 'Trust this device for 30 days' }).uncheck();
  const wrong = String((Number(enrolCode) + 500_000) % 1_000_000).padStart(6, '0');
  await page.getByRole('textbox', { name: 'Digit 1' }).click();
  await page.keyboard.type(wrong);
  await expect(
    page.getByRole('alert').filter({ hasText: 'That code is not valid. Try again.' }),
  ).toBeVisible(SLOW);
  const signInCode = await freshTotp(page, key, enrolCode);
  await page.getByRole('textbox', { name: 'Digit 1' }).click();
  await page.keyboard.type(signInCode);
  await expect(page).toHaveURL(OVERVIEW, SLOW);

  // A recovery code signs in once.
  await signOut(page);
  await submitSignIn(page, email, PASSWORD);
  await expect(page).toHaveURL(/\/two-factor$/, SLOW);
  await hydrated(page);
  await page.getByRole('button', { name: 'Use a recovery code' }).click();
  await page.getByLabel('Recovery code').fill('abc');
  await page.getByRole('button', { name: 'Verify' }).click();
  await expect(page.getByText('Recovery codes have 10 characters.')).toBeVisible();
  await page.getByRole('checkbox', { name: 'Trust this device for 30 days' }).uncheck();
  await page.getByLabel('Recovery code').fill((codes[0] ?? '').toUpperCase());
  await page.getByRole('button', { name: 'Verify' }).click();
  await expect(page).toHaveURL(OVERVIEW, SLOW);

  await signOut(page);
  await submitSignIn(page, email, PASSWORD);
  await expect(page).toHaveURL(/\/two-factor$/, SLOW);
  await hydrated(page);
  await page.getByRole('button', { name: 'Use a recovery code' }).click();
  await page.getByLabel('Recovery code').fill(codes[0] ?? '');
  await page.getByRole('button', { name: 'Verify' }).click();
  await expect(page.getByText('That recovery code is not valid or has been used.')).toBeVisible(
    SLOW,
  );
  await page.getByLabel('Recovery code').fill(codes[1] ?? '');
  await page.getByRole('button', { name: 'Verify' }).click();
  await expect(page).toHaveURL(OVERVIEW, SLOW);

  // Setup now says two-factor is on.
  await page.goto('/two-factor/setup');
  await expect(page.getByRole('heading', { name: 'Two-factor is on' })).toBeVisible(SLOW);
  await page.context().close();
});
