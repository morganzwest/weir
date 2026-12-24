import { createHmac } from 'node:crypto';
import AxeBuilder from '@axe-core/playwright';
import { type Browser, type BrowserContext, expect, type Page, test } from '@playwright/test';
import { linkFromEmail } from './mailpit';

// BUILD_PLAN T7.2 (FR-10, FR-11, D-04, D-36, D-37, D-160): the organisation's "Require two-factor"
// with the admin view of who is non-compliant, forced authenticator set-up, the code screen
// (paste, trust this device), Profile and security (regenerate recovery codes, turn off, passkeys)
// and passkey sign-in with a virtual WebAuthn authenticator (CDP). A passkey session meets the
// requirement without an authenticator app; a password session without one is sent to set-up.
// Axe in light and dark at 1440 px and 360 px on the new pages. Runs on localhost, because
// browsers refuse an IP address as a WebAuthn relying party (PASSKEY_RP_ID in playwright.config).

const PASSWORD = 'correct horse battery staple';
const SLOW = { timeout: 30_000 };
const DESKTOP = { width: 1440, height: 900 };
const MOBILE = { width: 360, height: 780 };
const OVERVIEW = /\/([a-z0-9-]+)\/(ws_[0-9a-z]{26})\/overview$/;
const unique = () => `${Date.now().toString(36)}${Math.random().toString(36).slice(2, 6)}`;
const octet = () => Math.floor(Math.random() * 254) + 1;
const REQUIRE = 'Require two-factor authentication for all members';

// --- TOTP (RFC 6238: SHA-1, 6 digits, 30 s), what an authenticator app computes ----------------

function base32(secret: string): Buffer {
  const alphabet = 'ABCDEFGHIJKLMNOPQRSTUVWXYZ234567';
  let bits = 0;
  let value = 0;
  const out: number[] = [];
  for (const char of secret.toUpperCase().replace(/[\s=]+/g, '')) {
    value = (value << 5) | alphabet.indexOf(char);
    bits += 5;
    if (bits >= 8) {
      out.push((value >>> (bits - 8)) & 0xff);
      bits -= 8;
    }
  }
  return Buffer.from(out);
}

function totp(secret: string, atMs = Date.now()): string {
  const counter = Buffer.alloc(8);
  counter.writeBigUInt64BE(BigInt(Math.floor(atMs / 30_000)));
  const hmac = createHmac('sha1', base32(secret)).update(counter).digest();
  const offset = (hmac[hmac.length - 1] ?? 0) & 0xf;
  const code = (hmac.readUInt32BE(offset) & 0x7fffffff) % 1_000_000;
  return String(code).padStart(6, '0');
}

/** A code from a later 30 s window than `used`, with at least 3 s of its window left. */
async function freshTotp(page: Page, secret: string, used?: string): Promise<string> {
  for (;;) {
    const left = 30_000 - (Date.now() % 30_000);
    const code = totp(secret);
    if (code !== used && left > 3_000) return code;
    await page.waitForTimeout(left + 200);
  }
}

// --- Helpers -------------------------------------------------------------------------------------

async function hydrated(page: Page) {
  await page.waitForFunction(() =>
    Array.from(document.querySelectorAll('button')).some((button) =>
      Object.keys(button).some((key) => key.startsWith('__react')),
    ),
  );
}

async function newContext(browser: Browser, baseURL: string): Promise<BrowserContext> {
  return browser.newContext({
    baseURL,
    viewport: DESKTOP,
    reducedMotion: 'reduce',
    extraHTTPHeaders: { 'x-forwarded-for': `10.${octet()}.${octet()}.${octet()}` },
  });
}

async function expectNoAxeViolations(page: Page) {
  const { violations } = await new AxeBuilder({ page }).analyze();
  expect(
    violations.map((v) => ({ rule: v.id, targets: v.nodes.map((n) => n.target.join(' ')) })),
  ).toEqual([]);
}

/** Axe in light and dark (system preference) at 1440 px and 360 px. */
async function axeEverywhere(page: Page) {
  for (const scheme of ['light', 'dark'] as const) {
    await page.emulateMedia({ colorScheme: scheme });
    for (const size of [DESKTOP, MOBILE]) {
      await page.setViewportSize(size);
      await expectNoAxeViolations(page);
    }
  }
  await page.setViewportSize(DESKTOP);
  await page.emulateMedia({ colorScheme: 'light' });
}

async function submitSignIn(page: Page, email: string) {
  await page.goto('/sign-in');
  await hydrated(page);
  await page.getByLabel('Work email').fill(email);
  await page.getByLabel('Password', { exact: true }).fill(PASSWORD);
  await page.getByRole('button', { name: 'Sign in' }).click();
}

async function signOut(page: Page) {
  await page.getByRole('button', { name: 'Account menu' }).click();
  await page.getByRole('menuitem', { name: 'Sign out' }).click();
  await page.getByRole('dialog').getByRole('button', { name: 'Sign out' }).click();
  await expect(page).toHaveURL(/\/sign-in$/, SLOW);
}

/** Pastes `text` into the first digit box the way a browser does (a ClipboardEvent). */
async function pasteCode(page: Page, text: string) {
  await page.getByRole('textbox', { name: 'Digit 1' }).evaluate((element, value) => {
    const data = new DataTransfer();
    data.setData('text', value);
    element.dispatchEvent(new ClipboardEvent('paste', { clipboardData: data, bubbles: true }));
  }, text);
}

async function setRequirement(page: Page, base: string, on: boolean) {
  await page.goto(`${base}/settings/security`);
  await hydrated(page);
  const card = page.getByRole('region', { name: 'Two-factor authentication' });
  const box = card.getByRole('checkbox', { name: REQUIRE });
  if (on) await box.check();
  else await box.uncheck();
  await card.getByRole('button', { name: 'Save' }).click();
  await expect(
    page.getByText(on ? 'Two-factor required' : 'Two-factor no longer required', { exact: true }),
  ).toBeVisible(SLOW);
}

test('two-factor: required by the organisation, the code screen, profile and passkeys', async ({
  browser,
  baseURL,
}) => {
  test.setTimeout(300_000);
  const localBase = (baseURL ?? 'http://127.0.0.1:3100').replace('127.0.0.1', 'localhost');
  const context = await newContext(browser, localBase);
  const page = await context.newPage();
  const email = `twofactor-${unique()}@nqg.example`;
  const orgName = `Two factor ${unique()}`;

  // A new owner (this suite's install does not require two-factor for new organisations).
  await page.goto('/sign-up');
  await hydrated(page);
  await page.getByLabel('Full name').fill('Riley Shaw');
  await page.getByLabel('Work email').fill(email);
  await page.getByLabel('Password', { exact: true }).fill(PASSWORD);
  await page.getByRole('checkbox', { name: 'I agree to the' }).check();
  await page.getByRole('button', { name: 'Continue' }).click();
  await page.getByLabel('Organisation name').fill(orgName);
  await page.getByRole('button', { name: 'Continue' }).click();
  await page.getByRole('button', { name: 'Continue' }).click();
  await page.getByRole('button', { name: 'Create organisation' }).click();
  await expect(page.getByRole('heading', { name: 'Check your email' })).toBeVisible(SLOW);
  const link = await linkFromEmail(email, 'Confirm your email');
  await page.goto(link.pathname + link.search);
  await expect(page.getByRole('heading', { name: 'Email verified' })).toBeVisible(SLOW);
  await submitSignIn(page, email);
  await expect(page).toHaveURL(OVERVIEW, SLOW);
  const [, slug = '', ws = ''] = OVERVIEW.exec(new URL(page.url()).pathname) ?? [];
  const base = `/${slug}/${ws}`;

  // Settings > Security (D-338): the admin sees who has no second factor, then requires it.
  await page.goto(`${base}/settings/security`);
  await hydrated(page);
  const card = page.getByRole('region', { name: 'Two-factor authentication' });
  await expect(card.getByRole('checkbox', { name: REQUIRE })).not.toBeChecked();
  const offList = card.getByRole('list', { name: 'Members without two-factor' });
  await expect(offList.getByRole('listitem')).toHaveCount(1);
  await expect(offList).toContainText('Riley Shaw');
  await card.getByRole('checkbox', { name: REQUIRE }).check();
  await expect(card.getByText('You have not set up two-factor yet')).toBeVisible();
  await axeEverywhere(page);
  await card.getByRole('button', { name: 'Save' }).click();

  // FR-10, D-36: the very next render sends the owner to set-up, naming the organisation.
  await expect(page).toHaveURL(/\/two-factor\/setup\?next=/, SLOW);
  await expect(page.getByText(`${orgName} requires two-factor authentication.`)).toBeVisible();
  await page.goto(`${base}/runs`);
  await expect(page).toHaveURL(/\/two-factor\/setup\?next=/, SLOW);
  await hydrated(page);
  await page.getByLabel('Password', { exact: true }).fill(PASSWORD);
  await page.getByRole('button', { name: 'Continue' }).click();
  const keyText = page.getByTestId('two-factor-setup-key');
  await expect(keyText).toBeVisible(SLOW);
  const key = ((await keyText.textContent()) ?? '').replace(/\s+/g, '');
  const enrolCode = await freshTotp(page, key);
  await page.getByRole('textbox', { name: 'Digit 1' }).fill(enrolCode);
  await expect(page.getByRole('heading', { name: 'Save your recovery codes' })).toBeVisible(SLOW);
  await page.getByRole('checkbox', { name: 'I’ve saved these codes' }).check();
  await page.getByRole('button', { name: 'Continue' }).click();
  // D-187: set-up returns to the page that was asked for (Runs), not Overview.
  await expect(page).toHaveURL(new RegExp(`${base}/runs$`), SLOW);

  // The admin view now shows everyone compliant.
  await page.goto(`${base}/settings/security`);
  await expect(page.getByText('Every member has an authenticator app or a passkey.')).toBeVisible(
    SLOW,
  );

  // The code screen: a pasted code fills the six boxes and submits; this device is trusted.
  await signOut(page);
  await submitSignIn(page, email);
  await expect(page).toHaveURL(/\/two-factor$/, SLOW);
  await hydrated(page);
  await expect(page.getByRole('group', { name: '6-digit code' }).getByRole('textbox')).toHaveCount(
    6,
  );
  await expect(page.getByRole('checkbox', { name: 'Trust this device for 30 days' })).toBeChecked();
  await page.getByRole('button', { name: 'Use a recovery code' }).click();
  await expect(page.getByLabel('Recovery code')).toBeFocused();
  await page.getByRole('button', { name: 'Use authenticator code' }).click();
  await pasteCode(page, ` ${await freshTotp(page, key, enrolCode)} `);
  await expect(page).toHaveURL(OVERVIEW, SLOW);
  // Trusted for 30 days: the next password sign-in on this device skips the code screen.
  await signOut(page);
  await submitSignIn(page, email);
  await expect(page).toHaveURL(OVERVIEW, SLOW);

  // Profile and security from the account menu.
  await page.getByRole('button', { name: 'Account menu' }).click();
  await page.getByRole('menuitem', { name: 'Profile and security' }).click();
  await expect(page).toHaveURL(/\/account$/, SLOW);
  await expect(page.getByRole('heading', { level: 1, name: 'Profile and security' })).toBeVisible();
  await hydrated(page);
  await expect(page.getByText(`Required by ${orgName}.`)).toBeVisible();
  await expect(page.getByText('No passkeys yet.')).toBeVisible();
  await axeEverywhere(page);

  // Regenerate recovery codes: the password first, then ten new codes.
  await page.getByRole('button', { name: 'Regenerate recovery codes' }).click();
  let dialog = page.getByRole('dialog', { name: 'Regenerate recovery codes' });
  await dialog.getByLabel('Password').fill('not my password at all');
  await dialog.getByRole('button', { name: 'Regenerate' }).click();
  await expect(dialog.getByText('That password is not correct.')).toBeVisible(SLOW);
  await dialog.getByLabel('Password').fill(PASSWORD);
  await dialog.getByRole('button', { name: 'Regenerate' }).click();
  dialog = page.getByRole('dialog', { name: 'Save your recovery codes' });
  await expect(
    dialog.getByRole('list', { name: 'Recovery codes' }).getByRole('listitem'),
  ).toHaveCount(10, SLOW);
  await expectNoAxeViolations(page);
  await dialog.getByRole('checkbox', { name: 'I’ve saved these codes' }).check();
  await dialog.getByRole('button', { name: 'Done' }).click();
  await expect(page.getByText('Recovery codes regenerated')).toBeVisible(SLOW);

  // Turning the authenticator off is refused while the organisation requires two-factor.
  await page.getByRole('button', { name: 'Turn off' }).click();
  dialog = page.getByRole('dialog', { name: 'Turn off two-factor?' });
  await dialog.getByLabel('Password').fill(PASSWORD);
  await dialog.getByRole('button', { name: 'Turn off' }).click();
  await expect(
    dialog.getByText(
      'Your organisation requires two-factor authentication, so it cannot be turned off.',
    ),
  ).toBeVisible(SLOW);
  await dialog.getByRole('button', { name: 'Cancel' }).click();

  // FR-11: register a passkey on a virtual authenticator with user verification (CDP).
  const cdp = await context.newCDPSession(page);
  await cdp.send('WebAuthn.enable');
  await cdp.send('WebAuthn.addVirtualAuthenticator', {
    options: {
      protocol: 'ctap2',
      transport: 'internal',
      hasResidentKey: true,
      hasUserVerification: true,
      isUserVerified: true,
      automaticPresenceSimulation: true,
    },
  });
  await page.getByRole('button', { name: 'Add a passkey' }).click();
  dialog = page.getByRole('dialog', { name: 'Add a passkey' });
  await expectNoAxeViolations(page);
  await dialog.getByLabel('Name (optional)').fill('Work laptop');
  await dialog.getByRole('button', { name: 'Continue' }).click();
  await expect(page.getByText('Passkey added')).toBeVisible(SLOW);
  await expect(page.getByRole('list', { name: 'Passkeys' })).toContainText('Work laptop');

  // Passkey sign-in: no email, no code screen (D-37).
  await page.goto(`${base}/overview`);
  await signOut(page);
  await hydrated(page);
  await page.getByRole('button', { name: 'Use a passkey' }).click();
  await expect(page).toHaveURL(OVERVIEW, SLOW);

  // D-37: a passkey session meets the requirement without an authenticator app...
  await setRequirement(page, base, false);
  await page.goto('/account');
  await hydrated(page);
  await page.getByRole('button', { name: 'Turn off' }).click();
  dialog = page.getByRole('dialog', { name: 'Turn off two-factor?' });
  await dialog.getByLabel('Password').fill(PASSWORD);
  await dialog.getByRole('button', { name: 'Turn off' }).click();
  await expect(page.getByText('Two-factor turned off')).toBeVisible(SLOW);
  await expect(page.getByRole('link', { name: 'Set up' })).toBeVisible();
  await setRequirement(page, base, true);
  await page.reload();
  await expect(page).toHaveURL(/\/settings\/general$/);
  await expect(page.getByText('Every member has an authenticator app or a passkey.')).toBeVisible();

  // ...but a password sign-in without one is sent to set-up.
  await signOut(page);
  await submitSignIn(page, email);
  await expect(page).toHaveURL(/\/two-factor\/setup\?next=/, SLOW);

  // Remove the passkey (Profile and security is outside the organisation's gate).
  await page.goto('/account');
  await hydrated(page);
  await page.getByRole('button', { name: 'Remove Work laptop' }).click();
  dialog = page.getByRole('dialog', { name: 'Remove Work laptop?' });
  await dialog.getByRole('button', { name: 'Remove' }).click();
  await expect(page.getByText('Passkey removed')).toBeVisible(SLOW);
  await expect(page.getByText('No passkeys yet.')).toBeVisible();
  await context.close();
});
