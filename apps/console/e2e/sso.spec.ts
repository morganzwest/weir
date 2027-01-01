import { execFileSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import AxeBuilder from '@axe-core/playwright';
import { expect, type Page, test } from '@playwright/test';
import { setUpOrganisation } from './set-up';

// BUILD_PLAN T7.3: Settings > Security "Single sign-on" (D-338) (FR-12, D-03, D-38, D-158). The owner enters
// the IdP by hand, adds a domain (verification fails without the TXT record, then the record is
// marked verified in the database since DNS is not under the test's control), enables SSO and
// enforces it through the confirmation. Password sign-in for the domain is then refused, and the
// sign-in dialog redirects to the IdP with a SAML request. Keyboard path, and axe in light and
// dark at 1440 px and 360 px. Sign-in through a real IdP is covered by packages/core
// sso.int.test.ts against Keycloak. A second test follows passkey sign-in, with Chromium's virtual
// authenticator, for a break-glass owner, for anyone else and without enforcement.

const PASSWORD = 'correct horse battery staple';
const SLOW = { timeout: 30_000 };
const OVERVIEW = /\/([a-z0-9-]+)\/(ws_[0-9a-z]{26})\/overview$/;
const CONTAINER = process.env.WEB_E2E_PG_CONTAINER ?? 'weir-dev-postgres-1';
const DATABASE = process.env.POSTGRES_DB ?? 'weir';
const IDP_URL = 'https://login.idp.example/saml2';
const CERTIFICATE = readFileSync(
  new URL('../../../packages/core/src/sso/fixtures/idp-signing.pem', import.meta.url),
  'utf8',
);
const unique = () => `${Date.now().toString(36)}${Math.random().toString(36).slice(2, 6)}`;
const octet = () => Math.floor(Math.random() * 254) + 1;

test.use({
  viewport: { width: 1440, height: 900 },
  reducedMotion: 'reduce',
  extraHTTPHeaders: { 'x-forwarded-for': `10.${octet()}.${octet()}.${octet()}` },
});

async function hydrated(page: Page) {
  await page.waitForFunction(() =>
    Array.from(document.querySelectorAll('button')).some((button) =>
      Object.keys(button).some((key) => key.startsWith('__react')),
    ),
  );
}

function sql(query: string) {
  execFileSync(
    'docker',
    ['exec', '-i', CONTAINER, 'psql', '-U', 'postgres', '-d', DATABASE, '-v', 'ON_ERROR_STOP=1'],
    { input: query, encoding: 'utf8' },
  );
}

async function signIn(page: Page, email: string) {
  await page.goto('/sign-in');
  await hydrated(page);
  await page.getByLabel('Work email').fill(email);
  await page.getByLabel('Password', { exact: true }).fill(PASSWORD);
  await page.getByRole('button', { name: 'Sign in', exact: true }).click();
}

async function createAccount(page: Page, domain: string) {
  const email = `owner-${unique()}@${domain}`;
  await setUpOrganisation(page, {
    name: 'Morgan West',
    email,
    password: PASSWORD,
    organisation: `SSO ${unique()}`,
  });
  const [, slug = '', ws = ''] = OVERVIEW.exec(new URL(page.url()).pathname) ?? [];
  return { email, slug, ws, base: `/${slug}/${ws}` };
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

test('owner configures, verifies, enables and enforces SAML SSO', async ({ page }) => {
  test.setTimeout(180_000);
  const domain = `sso-${unique()}.example`;
  const account = await createAccount(page, domain);
  await page.goto(`${account.base}/settings/security`);
  await hydrated(page);
  const card = page.getByRole('region', { name: 'Single sign-on' });
  await expect(card.getByRole('heading', { name: 'Single sign-on' })).toBeVisible();
  await expect(card.getByText('Off', { exact: true })).toBeVisible();
  await expect(card.getByRole('textbox', { name: 'Entity ID' })).toHaveValue(
    /\/sso\/saml\/org_[0-9a-z]{26}$/,
  );
  await expect(card.getByRole('textbox', { name: 'Reply (ACS) URL' })).toHaveValue(
    /\/sso\/saml\/org_[0-9a-z]{26}\/acs$/,
  );
  await expect(card.getByRole('switch', { name: 'Enable single sign-on' })).toBeDisabled();

  // Identity provider by hand; a bad URL is refused inline first.
  const idpForm = card.getByRole('form', { name: 'Identity provider' });
  await idpForm.getByRole('radio', { name: 'Enter manually' }).click();
  await idpForm.getByLabel('Identity provider entity ID').fill('https://sts.idp.example/tenant/');
  await idpForm.getByLabel('Sign-in URL').fill('http://login.idp.example/saml2');
  await idpForm.getByLabel('Signing certificate').fill(CERTIFICATE);
  await idpForm.getByRole('button', { name: 'Save identity provider' }).click();
  await expect(
    idpForm.getByText('Enter the https:// sign-in URL of the identity provider.'),
  ).toBeVisible();
  await idpForm.getByLabel('Sign-in URL').fill(IDP_URL);
  await idpForm.getByRole('button', { name: 'Save identity provider' }).click();
  await expect(page.getByText('Single sign-on saved')).toBeVisible();
  await expect(idpForm.getByText(/expires \d{1,2} [A-Z][a-z]{2} \d{4}/)).toBeVisible();

  // Domain: added with its TXT record; verifying fails until DNS has it.
  const add = card.getByRole('form', { name: 'Add domain' });
  await add.getByLabel('Domain').fill('not a domain');
  await add.getByRole('button', { name: 'Add domain' }).click();
  await expect(add.getByText('Enter a domain such as example.com.')).toBeVisible();
  // Keyboard: Enter in the field submits.
  await add.getByLabel('Domain').fill(domain.toUpperCase());
  await add.getByLabel('Domain').press('Enter');
  const domains = card.getByRole('list', { name: 'Domains' });
  await expect(domains.getByText(domain, { exact: true })).toBeVisible();
  await expect(domains.getByText('Not verified')).toBeVisible();
  await expect(domains.getByRole('textbox', { name: `TXT record for ${domain}` })).toHaveValue(
    /^weir-verification=[0-9a-f]{32}$/,
  );
  await domains.getByRole('button', { name: 'Verify' }).click();
  await expect(page.getByText(/We could not find the TXT record yet/).first()).toBeVisible(SLOW);
  sql(`update sso_domains set verified_at = now() where domain = '${domain}';`);
  await page.reload();
  await hydrated(page);
  await expect(domains.getByText('Verified', { exact: true })).toBeVisible();

  // Enable, then enforce with the break-glass owner through the confirmation.
  const access = card.getByRole('form', { name: 'Access' });
  await access.getByRole('switch', { name: 'Enable single sign-on' }).click();
  await access.getByRole('button', { name: 'Save access' }).click();
  await expect(card.getByText('On', { exact: true })).toBeVisible();
  await access.getByRole('switch', { name: 'Enforce SSO' }).click();
  await expect(access.getByLabel('Break-glass owner')).toContainText('Morgan West');
  const confirm = page.getByRole('dialog', { name: 'Enforce single sign-on?' });
  const confirmEnforce = async () => {
    await access.getByRole('button', { name: 'Save access' }).click();
    await expect(confirm).toContainText(domain);
    await expect(confirm.getByRole('button', { name: 'Enforce SSO' })).toBeDisabled();
    await confirm.getByLabel('Members of these domains must use single sign-on').check();
    await confirm.getByRole('button', { name: 'Enforce SSO' }).click();
  };
  // The break-glass owner needs two-factor first (two-factor.spec.ts covers setting it up).
  await confirmEnforce();
  await expect(
    access.getByText(
      'This owner must first set up an authenticator app or a passkey in Profile and security.',
    ),
  ).toBeVisible();
  sql(`update users set two_factor_enabled = true where email = '${account.email}';`);
  await confirmEnforce();
  await expect(card.getByText('On, enforced')).toBeVisible();

  // Axe in light and dark at 1440 px and 360 px.
  for (const theme of ['Light', 'Dark'] as const) {
    await page.setViewportSize({ width: 1440, height: 900 });
    await setTheme(page, theme);
    await expectNoAxeViolations(page);
    await page.setViewportSize({ width: 360, height: 780 });
    await expect(card.getByRole('heading', { name: 'Single sign-on' })).toBeVisible();
    const overflow = await page.evaluate(
      () => document.documentElement.scrollWidth - document.documentElement.clientWidth,
    );
    expect(overflow).toBeLessThanOrEqual(0);
    await expectNoAxeViolations(page);
  }
  await page.setViewportSize({ width: 1440, height: 900 });

  // Signed out: password sign-in for the domain is refused, except for the break-glass owner,
  // whose sign-in is checked by the integration test (here it would end this session).
  await page.context().clearCookies();
  await signIn(page, `someone@${domain}`);
  await expect(
    page.getByText('Your organisation signs in with single sign-on. Choose Continue with SSO.'),
  ).toBeVisible();

  // The SSO step (D-206): an unknown domain is told SSO is not set up; this domain goes to the IdP.
  await page.route(`${IDP_URL}**`, (route) =>
    route.fulfill({ status: 200, contentType: 'text/html', body: '<title>IdP</title>' }),
  );
  await page.getByRole('button', { name: 'Continue with SSO' }).click();
  await expect(page.getByRole('heading', { level: 1, name: 'Single sign-on' })).toBeVisible();
  const panel = page.getByRole('main');
  await expect(panel.getByLabel('Work email')).toHaveValue(`someone@${domain}`);
  await panel.getByLabel('Work email').fill('someone@unknown-sso.example');
  await panel.getByRole('button', { name: 'Continue to your provider' }).click();
  await expect(panel.getByText(/Single sign-on isn.t set up for this email domain/)).toBeVisible();
  await expectNoAxeViolations(page);
  await panel.getByLabel('Work email').fill(`someone@${domain}`);
  await panel.getByLabel('Work email').press('Enter');
  await page.waitForURL((url) => url.href.startsWith(IDP_URL), SLOW);
  expect(new URL(page.url()).searchParams.get('SAMLRequest')).toBeTruthy();
});

test('passkey sign-in follows Enforce SSO', async ({ browser, baseURL }) => {
  test.setTimeout(180_000);
  // Browsers refuse an IP address as a WebAuthn relying party.
  const context = await browser.newContext({
    baseURL: (baseURL ?? 'http://127.0.0.1:3100').replace('127.0.0.1', 'localhost'),
  });
  const page = await context.newPage();
  const domain = `passkey-${unique()}.example`;
  const account = await createAccount(page, domain);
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
  await page.goto('/account');
  await hydrated(page);
  await page.getByRole('button', { name: 'Add a passkey' }).click();
  const dialog = page.getByRole('dialog', { name: 'Add a passkey' });
  await dialog.getByLabel('Name (optional)').fill('Work laptop');
  await dialog.getByRole('button', { name: 'Continue' }).click();
  await expect(page.getByText('Passkey added')).toBeVisible(SLOW);

  // The settings as the first test makes them, with this owner as the break-glass one.
  const org = `(select id from organisations where slug = '${account.slug}')`;
  const user = `(select id from users where email = '${account.email}')`;
  sql(`
    insert into sso_connections
      (org_id, enabled, idp_entity_id, idp_sso_url, idp_certificates, attribute_map, break_glass_user_id)
      values (${org}, true, 'https://idp.example/entity', '${IDP_URL}', array['pem'], '{}', ${user});
    insert into sso_domains (org_id, domain, verification_token, verified_at)
      values (${org}, '${domain}', 'token', now());`);
  const signInWithPasskey = async () => {
    await page.context().clearCookies();
    await page.goto('/sign-in');
    await hydrated(page);
    await page.getByRole('button', { name: 'Use a passkey' }).click();
  };

  // Not enforced.
  await signInWithPasskey();
  await expect(page).toHaveURL(OVERVIEW, SLOW);
  // Enforced: the break-glass owner.
  sql(`update organisations set sso_enforced = true where id = ${org};`);
  await signInWithPasskey();
  await expect(page).toHaveURL(OVERVIEW, SLOW);
  // Enforced: anyone else.
  sql(`update members set role = 'admin' where org_id = ${org} and user_id = ${user};`);
  await signInWithPasskey();
  await expect(
    page.getByText('Your organisation signs in with single sign-on. Choose Continue with SSO.'),
  ).toBeVisible(SLOW);
  await expect(page).toHaveURL(/\/sign-in/);
  await context.close();
});

test('a failed SSO sign-in comes back to the sign-in page with an explanation', async ({
  page,
}) => {
  await page.goto('/sign-in?sso=failed');
  await hydrated(page);
  await expect(page.getByText('Single sign-on didn’t complete.')).toBeVisible();
  const response = await page.request.post('/sso/saml/org_00000000000000000000000000/acs', {
    form: { SAMLResponse: 'bm90IGEgcmVzcG9uc2U=' },
    maxRedirects: 0,
  });
  expect(response.status()).toBe(303);
  expect(response.headers().location).toMatch(/\/sign-in\?sso=failed$/);
});
