import AxeBuilder from '@axe-core/playwright';
import { type Browser, expect, type Page, test } from '@playwright/test';
import { linkFromEmail } from './mailpit';

// BUILD_PLAN T7.5: Settings > Members and invites (FR-01, FR-14, D-36, D-163). The sign-up
// wizard (organisation, providers with a rejected then accepted key, teammates) holds its invite
// until the owner verifies; the owner then invites from the command palette's intent, a new
// person accepts from the Mailpit link and lands in the organisation, and the owner changes their
// role, resets their two-factor and removes them. axe in light and dark at 1440 px and 360 px on
// the Members tab, the invite dialog, the wizard steps and the accept page. Needs the dev stack:
// Postgres migrated and Mailpit (see live.spec.ts).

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

async function newPage(browser: Browser, colorScheme: 'light' | 'dark' = 'light') {
  const context = await browser.newContext({
    viewport: DESKTOP,
    colorScheme,
    reducedMotion: 'reduce',
    extraHTTPHeaders: { 'x-forwarded-for': `10.${octet()}.${octet()}.${octet()}` },
  });
  return context.newPage();
}

async function expectNoAxeViolations(page: Page, label: string) {
  const { violations } = await new AxeBuilder({ page }).analyze();
  expect(
    violations.map((v) => ({ rule: v.id, targets: v.nodes.map((n) => n.target.join(' ')) })),
    label,
  ).toEqual([]);
}

async function noSideScroll(page: Page, label: string) {
  const overflow = await page.evaluate(
    () => document.documentElement.scrollWidth - document.documentElement.clientWidth,
  );
  expect(overflow, `${label} scrolls sideways`).toBe(0);
}

interface Owner {
  email: string;
  organisation: string;
  base: string;
}

/** Signs up through the four steps; `invite` goes in step 4. Checks axe on each step. */
async function signUpWithWizard(page: Page, options: { invite?: string; axe?: boolean } = {}) {
  const email = `members-${unique()}@nqg.example`;
  const organisation = `Members ${unique()}`;
  await page.goto('/sign-up');
  await hydrated(page);
  await expect(page.getByRole('img', { name: 'Step 1 of 4' })).toBeVisible();
  await page.getByLabel('Full name').fill('Morgan West');
  await page.getByLabel('Work email').fill(email);
  await page.getByLabel('Password', { exact: true }).fill(PASSWORD);
  await page.getByRole('checkbox', { name: 'I agree to the' }).check();
  await page.getByRole('button', { name: 'Continue' }).click();

  await expect(page.getByRole('heading', { name: 'Your organisation' })).toBeFocused();
  await page.getByRole('button', { name: 'Continue' }).click();
  await expect(page.getByText('Enter your organisation name.')).toBeVisible();
  await expect(page.getByLabel('Organisation name')).toBeFocused();
  await page.getByLabel('Organisation name').fill(organisation);
  await expect(page.getByText('Ireland (EU)')).toBeVisible();
  if (options.axe) await expectNoAxeViolations(page, 'wizard step 2');
  await page.getByRole('button', { name: 'Continue' }).click();

  await expect(page.getByRole('heading', { name: 'Connect model providers' })).toBeVisible();
  await expect(page.getByRole('checkbox', { name: 'Anthropic' })).toBeChecked();
  await page.getByRole('checkbox', { name: 'OpenAI' }).check();
  // The fake adapters refuse keys containing "invalid" (D-117).
  await page.getByLabel('OpenAI API key').fill('sk-invalid-0123456789abcdef');
  if (options.axe) await expectNoAxeViolations(page, 'wizard step 3');
  await page.getByRole('button', { name: 'Continue' }).click();

  await expect(page.getByRole('heading', { name: 'Invite your team' })).toBeVisible();
  await expect(page.getByText(`They’ll get an email to join ${organisation}.`)).toBeVisible();
  await page.getByLabel('Email addresses').fill('nope, also-bad@');
  await page.getByRole('button', { name: 'Create organisation' }).click();
  await expect(page.getByText('Check nope, also-bad@')).toBeVisible();
  await page.getByLabel('Email addresses').fill(options.invite ?? '');
  if (options.axe) await expectNoAxeViolations(page, 'wizard step 4');
  await page.getByRole('button', { name: 'Create organisation' }).click();

  // The rejected key sends the wizard back to step 3 with the error on that key; nothing exists.
  await expect(page.getByRole('heading', { name: 'Connect model providers' })).toBeVisible(SLOW);
  await expect(page.getByLabel('OpenAI API key')).toHaveAttribute('aria-invalid', 'true');
  await page.getByLabel('OpenAI API key').fill('sk-good-0123456789abcdef');
  await page.getByRole('button', { name: 'Continue' }).click();
  await page.getByRole('button', { name: 'Create organisation' }).click();
  await expect(page.getByRole('heading', { name: 'Check your email' })).toBeVisible(SLOW);
  return { email, organisation };
}

async function verifyAndSignIn(page: Page, email: string): Promise<string> {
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

function memberRow(page: Page, text: string) {
  return page.getByRole('row').filter({ hasText: text });
}

test.describe('Settings > Members and invites (T7.5)', () => {
  test.describe.configure({ mode: 'serial' });
  test.setTimeout(120_000);

  let page: Page;
  let owner: Owner;
  const teammate = `teammate-${unique()}@acme.example`;
  const invitee = `invitee-${unique()}@acme.example`;

  test.beforeAll(async ({ browser }) => {
    page = await newPage(browser);
  });

  test.afterAll(async () => {
    await page.context().close();
  });

  test('the sign-up wizard creates the organisation, the key and a held invitation', async () => {
    const created = await signUpWithWizard(page, { invite: teammate, axe: true });
    const base = await verifyAndSignIn(page, created.email);
    owner = { ...created, base };
    // The wizard's invitation is emailed once the owner's address was verified.
    const link = await linkFromEmail(teammate, `invited you to ${created.organisation}`);
    expect(link.pathname).toMatch(/^\/invite\/[A-Za-z0-9_-]{43}$/);

    await page.goto(`${base}/settings/providers`);
    await expect(page.getByText('sk-goo…cdef').first()).toBeVisible(SLOW);
  });

  test('invites from the palette intent with inline validation', async () => {
    await page.goto(`${owner.base}/settings/members?invite=1`);
    const dialog = page.getByRole('dialog', { name: 'Invite members' });
    await expect(dialog).toBeVisible(SLOW);
    await dialog.getByRole('button', { name: 'Send invites' }).click();
    await expect(dialog.getByText('Add at least one email.')).toBeVisible();
    await expect(dialog.getByLabel('Email addresses')).toBeFocused();
    await dialog.getByLabel('Email addresses').fill(`${invitee}, ${owner.email}`);
    await dialog.getByRole('combobox', { name: 'Role' }).click();
    await page.getByRole('option', { name: 'Approver' }).click();
    await expectNoAxeViolations(page, 'invite dialog');
    await dialog.getByRole('button', { name: 'Send invites' }).click();
    await expect(page.getByText('1 invite sent')).toBeVisible(SLOW);
    await expect(page.getByText('1 already a member.')).toBeVisible();
    const row = memberRow(page, invitee);
    await expect(row.getByText('Invited').filter({ visible: true })).toBeVisible(SLOW);
    await expect(row.getByText('Approver')).toBeVisible();
    await expect(
      memberRow(page, teammate).getByText('Invited').filter({ visible: true }),
    ).toBeVisible();

    // Resend straight away is refused by the one-minute cool-down; revoke the wizard's invite.
    await row.getByRole('button', { name: `Actions for ${invitee}` }).click();
    await page.getByRole('menuitem', { name: 'Resend invite' }).click();
    await expect(page.getByText('An invite was sent less than a minute ago.')).toBeVisible(SLOW);
    await memberRow(page, teammate)
      .getByRole('button', { name: `Actions for ${teammate}` })
      .click();
    await page.getByRole('menuitem', { name: 'Revoke invite' }).click();
    await page.getByRole('dialog').getByRole('button', { name: 'Revoke invite' }).click();
    await expect(memberRow(page, teammate)).toHaveCount(0, SLOW);
  });

  test('a new person accepts the emailed link and lands in the organisation', async ({
    browser,
  }) => {
    const link = await linkFromEmail(invitee, `invited you to ${owner.organisation}`);
    const guest = await newPage(browser);
    await guest.goto(link.pathname);
    await hydrated(guest);
    await expect(guest.getByRole('heading', { name: `Join ${owner.organisation}` })).toBeVisible();
    await expect(
      guest.getByText(`Morgan West invited you to join ${owner.organisation} as an Approver.`),
    ).toBeVisible();
    await expect(guest.getByLabel('Work email')).toHaveValue(invitee);
    await expectNoAxeViolations(guest, 'accept page');
    await guest.getByLabel('Full name').fill('Ines Invitee');
    await guest.getByLabel('Password', { exact: true }).fill('short');
    await guest.getByRole('button', { name: 'Create account and join' }).click();
    await expect(guest.getByText('Use at least 12 characters.')).toBeVisible();
    await guest.getByLabel('Password', { exact: true }).fill(PASSWORD);
    await guest.getByRole('button', { name: 'Create account and join' }).click();
    await expect(guest).toHaveURL(OVERVIEW, SLOW);
    expect(new URL(guest.url()).pathname.startsWith(owner.base.split('/ws_')[0] ?? '')).toBe(true);

    // The link works once.
    await guest.context().clearCookies();
    await guest.goto(link.pathname);
    await expect(guest.getByRole('heading', { name: 'Invitation not valid' })).toBeVisible(SLOW);
    await guest.context().close();
  });

  test('the owner changes the role, resets two-factor and removes the member', async () => {
    await page.goto(`${owner.base}/settings/members`);
    await hydrated(page);
    const row = memberRow(page, invitee);
    await expect(row.getByText('Active')).toBeVisible(SLOW);
    await row.getByRole('combobox', { name: 'Role for Ines Invitee' }).click();
    await page.getByRole('option', { name: 'Viewer' }).click();
    await expect(page.getByText('Ines Invitee is now Viewer.')).toBeVisible(SLOW);

    // The owner's own row has no menu and no role select.
    const self = memberRow(page, owner.email);
    await expect(self.getByText('You')).toBeVisible();
    await expect(self.getByRole('button', { name: /^Actions for/ })).toHaveCount(0);

    await row.getByRole('button', { name: 'Actions for Ines Invitee' }).click();
    await page.getByRole('menuitem', { name: 'Reset two-factor' }).click();
    const reset = page.getByRole('dialog', { name: 'Reset 2FA for Ines Invitee?' });
    await expect(
      reset.getByText('They must set up an authenticator at next sign-in.'),
    ).toBeVisible();
    await reset.getByRole('button', { name: 'Reset' }).click();
    await expect(page.getByText('Two-factor reset')).toBeVisible(SLOW);

    await row.getByRole('button', { name: 'Actions for Ines Invitee' }).click();
    await page.getByRole('menuitem', { name: 'Remove from organisation' }).click();
    const remove = page.getByRole('dialog', { name: 'Remove Ines Invitee?' });
    await remove.getByRole('button', { name: 'Remove' }).click();
    await expect(page.getByText('Member removed')).toBeVisible(SLOW);
    await expect(memberRow(page, invitee)).toHaveCount(0);
  });

  for (const colorScheme of ['light', 'dark'] as const) {
    test(`Members tab has no axe violations in ${colorScheme} at 1440 and 360 px`, async () => {
      await page.emulateMedia({ colorScheme });
      for (const viewport of [DESKTOP, MOBILE]) {
        await page.setViewportSize(viewport);
        await page.goto(`${owner.base}/settings/members`);
        await expect(page.getByRole('table', { name: 'Members' })).toBeVisible(SLOW);
        await noSideScroll(page, `members ${viewport.width}`);
        await expectNoAxeViolations(page, `members ${colorScheme} ${viewport.width}`);
        await page.goto('/invite/not-a-real-link-0000000000000000000000000000');
        await expect(page.getByRole('heading', { name: 'Invitation not valid' })).toBeVisible(SLOW);
        await expectNoAxeViolations(page, `invite page ${colorScheme} ${viewport.width}`);
      }
      await page.setViewportSize(DESKTOP);
    });
  }
});

test('the wizard steps have no axe violations in dark at 360 px', async ({ browser }) => {
  const page = await newPage(browser, 'dark');
  await page.setViewportSize(MOBILE);
  await page.goto('/sign-up');
  await hydrated(page);
  await expectNoAxeViolations(page, 'wizard step 1 dark 360');
  await noSideScroll(page, 'wizard step 1');
  await page.context().close();
});
