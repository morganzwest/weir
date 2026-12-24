// The production release gate (T8.7, D-182): `pnpm test:gate -- --production <domain>`
// (infra/scripts/gate.mjs) runs this file against the live stack after DNS and TLS are in place.
// The full journeys (SPEC §12 item 1, the *.gate.ts files) need the fake models, the partner stub,
// Mailpit and database access, none of which production has; they pass on the same commit with
// `pnpm test:gate` first (docs/runbooks/cut-over.md). This file proves what only production can:
// the edge (TLS, redirects, headers on all four hosts), the reference tenant, sign-in with
// two-factor through Caddy, the live stream through the proxy, accessibility of the pages it
// opens, and an intact ledger. It writes only what a person would: one sign-in and one
// `ledger.verified` entry.

import { expect, type Page, test } from '@playwright/test';
import {
  DESKTOP,
  expectNoAxeViolations,
  freshTotp,
  hydrated,
  live,
  MOBILE,
  OVERVIEW,
  SLOW,
  submitSignIn,
} from './gate';

const WEB = process.env.GATE_WEB_URL ?? '';
const API = process.env.GATE_API_URL ?? '';
const HOOKS = process.env.GATE_HOOKS_URL ?? API;
const MCP = process.env.GATE_MCP_URL ?? API;
const OWNER_EMAIL = process.env.GATE_OWNER_EMAIL ?? '';
const OWNER_PASSWORD = process.env.GATE_OWNER_PASSWORD ?? '';
const OWNER_TOTP = process.env.GATE_OWNER_TOTP_SECRET ?? '';
/** Production must be HTTPS; plain HTTP is allowed only for a rehearsal against a local stack. */
const TLS = WEB.startsWith('https://');

test.beforeAll(() => {
  const missing = Object.entries({
    GATE_WEB_URL: WEB,
    GATE_API_URL: API,
    GATE_OWNER_EMAIL: OWNER_EMAIL,
    GATE_OWNER_PASSWORD: OWNER_PASSWORD,
  })
    .filter(([, value]) => !value)
    .map(([name]) => name);
  expect(missing, 'run through pnpm test:gate -- --production <domain>').toEqual([]);
});

const hosts = () => [
  { name: 'app', url: WEB },
  { name: 'api', url: API },
  { name: 'hooks', url: HOOKS },
  { name: 'mcp', url: MCP },
];

test.describe('edge', () => {
  for (const host of hosts()) {
    test(`${host.name} is healthy, over TLS with the security headers`, async () => {
      // A successful fetch over https:// means the certificate chain and name are valid
      // (Node verifies both against its CA store).
      const response = await fetch(`${host.url}/health`, { redirect: 'manual' });
      expect(response.status).toBe(200);
      expect(await response.json()).toMatchObject({ status: 'ok' });
      // The rest comes from Caddy (infra/compose/Caddyfile).
      if (!TLS) return;
      expect(response.headers.get('server')).toBeNull();
      expect(response.headers.get('x-content-type-options')).toBe('nosniff');
      expect(response.headers.get('strict-transport-security')).toContain('max-age=31536000');
      // Port 80 only redirects (and answers ACME HTTP-01 challenges).
      const plain = await fetch(host.url.replace(/^https:/, 'http:'), { redirect: 'manual' });
      expect(plain.status).toBe(308);
      expect(plain.headers.get('location')).toMatch(/^https:\/\//);
    });
  }

  test('the api and hooks hosts answer JSON only', async () => {
    test.skip(!TLS, 'the CSP comes from Caddy');
    for (const url of [API, HOOKS]) {
      const response = await fetch(`${url}/health`);
      expect(response.headers.get('content-security-policy')).toContain("default-src 'none'");
    }
  });

  test('the public API and MCP refuse requests without a key', async () => {
    const event = await fetch(`${API}/v1/events`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: '{}',
    });
    expect(event.status).toBe(401);
    expect(event.headers.get('content-type')).toContain('application/problem+json');
    expect(event.headers.get('www-authenticate')).toContain('Bearer');
    const mcp = await fetch(`${MCP}/v1/mcp/ws_00000000000000000000000000`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: '{}',
    });
    expect(mcp.status).toBe(401);
  });
});

test.describe('console', () => {
  test.describe.configure({ mode: 'serial', timeout: 180_000 });

  let page: Page;
  let base = '';

  test.beforeAll(async ({ browser }) => {
    page = await (
      await browser.newContext({ viewport: DESKTOP, reducedMotion: 'reduce' })
    ).newPage();
  });

  test.afterAll(async () => {
    await page?.context().close();
  });

  test('the owner signs in with two-factor and the Overview goes live', async () => {
    await submitSignIn(page, OWNER_EMAIL, OWNER_PASSWORD);
    await expect(page).toHaveURL(new RegExp(`${OVERVIEW.source}|/two-factor$`), SLOW);
    if (page.url().endsWith('/two-factor')) {
      expect(OWNER_TOTP, 'the owner has two-factor on: set GATE_OWNER_TOTP_SECRET').not.toBe('');
      await hydrated(page);
      // The gate leaves no trusted device behind.
      await page.getByRole('checkbox', { name: 'Trust this device for 30 days' }).uncheck();
      await page.getByRole('textbox', { name: 'Digit 1' }).click();
      await page.keyboard.type(await freshTotp(page, OWNER_TOTP));
    } else if (TLS) {
      // SEC: production owners use two-factor (the runbook turns it on before the gate).
      throw new Error(
        'The owner signed in without two-factor: turn it on, then run the gate again.',
      );
    }
    await expect(page).toHaveURL(OVERVIEW, SLOW);
    const [, slug = '', ws = ''] = OVERVIEW.exec(new URL(page.url()).pathname) ?? [];
    base = `/${slug}/${ws}`;
    // The live stream reaches the browser through Caddy, unbuffered.
    await live(page);
  });

  test('the reference tenant is there', async () => {
    await page.goto(`${base}/agents`);
    await expect(page.getByRole('heading', { level: 1, name: 'Agents' })).toBeVisible(SLOW);
    await expect(page.getByRole('link', { name: 'Guest Experience' }).first()).toBeVisible();
    await page.goto(`${base}/flows`);
    await expect(page.getByRole('table', { name: 'Flows' })).toContainText(
      'Early check-in request',
      SLOW,
    );
  });

  test('Overview has no axe violations, light and dark, 1440 px and 360 px', async () => {
    await page.goto(`${base}/overview`);
    await live(page);
    for (const scheme of ['light', 'dark'] as const) {
      await page.emulateMedia({ colorScheme: scheme });
      for (const size of [DESKTOP, MOBILE]) {
        await page.setViewportSize(size);
        await expectNoAxeViolations(page);
      }
    }
    await page.setViewportSize(DESKTOP);
    await page.emulateMedia({ colorScheme: 'light' });
  });

  test('the ledger chain is intact', async () => {
    await page.goto(`${base}/ledger`);
    await hydrated(page);
    await page.getByRole('button', { name: 'Verify integrity' }).click();
    // Streamed progress through Caddy (flush_interval -1), then the verdict.
    await expect(page.getByTestId('ledger-verify-result')).toContainText('Chain intact', {
      timeout: 120_000,
    });
  });
});
