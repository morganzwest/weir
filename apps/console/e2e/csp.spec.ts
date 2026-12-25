import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { type BrowserContext, expect, type Page, test } from '@playwright/test';
import { SETUP_PATH } from './set-up';

// BUILD_PLAN T8.4, SPEC SEC-07, D-175: the console sends a Content Security Policy with a fresh
// nonce on every document, and none of the main pages trips it. Every `securitypolicyviolation`
// event and every CSP console error is collected while the pages load and hydrate. Uses the seeded
// reference tenant (`pnpm db:seed`) so the pages render real content (charts, canvas, editor).

const SEED_PASSWORD = 'weir-demo-password';
const SLOW = { timeout: 30_000 };
const OVERVIEW = /\/([a-z0-9-]+)\/(ws_[0-9a-z]{26})\/overview$/;
const coreDir = fileURLToPath(new URL('../../../packages/core', import.meta.url));
const DATABASE_URL = process.env.DATABASE_URL ?? 'postgres://weir_app:weir_app@localhost:5432/weir';
const unique = () => `${Date.now().toString(36)}${Math.random().toString(36).slice(2, 6)}`;
const octet = () => Math.floor(Math.random() * 254) + 1;

type Violation = { directive: string; blocked: string; source: string };

async function watchCsp(context: BrowserContext): Promise<() => Promise<string[]>> {
  const consoleErrors: string[] = [];
  await context.addInitScript(() => {
    const store: Violation[] = [];
    (window as unknown as { __csp: Violation[] }).__csp = store;
    document.addEventListener('securitypolicyviolation', (event) => {
      store.push({
        directive: event.effectiveDirective,
        blocked: event.blockedURI,
        source: `${event.sourceFile}:${event.lineNumber}`,
      });
    });
  });
  context.on('console', (message) => {
    if (/Content Security Policy/i.test(message.text())) consoleErrors.push(message.text());
  });
  return async () => {
    const pages = context.pages();
    const fromPages = await Promise.all(
      pages.map((page) =>
        page
          .evaluate(() => (window as unknown as { __csp?: Violation[] }).__csp ?? [])
          .catch(() => [] as Violation[]),
      ),
    );
    return [
      ...fromPages.flat().map((v) => `${v.directive} blocked ${v.blocked} at ${v.source}`),
      ...consoleErrors,
    ];
  };
}

async function hydrated(page: Page) {
  await page.waitForFunction(() =>
    Array.from(document.querySelectorAll('button')).some((button) =>
      Object.keys(button).some((key) => key.startsWith('__react')),
    ),
  );
}

async function visit(page: Page, path: string, collect: () => Promise<string[]>) {
  const response = await page.goto(path);
  expect(response?.status(), path).toBeLessThan(400);
  const policy = response?.headers()['content-security-policy'] ?? '';
  expect(policy, `${path} sends a CSP`).toMatch(/script-src 'self' 'nonce-[A-Za-z0-9+/=]+'/);
  await hydrated(page);
  // Late inserts: charts, the canvas, toasts and the live stream connecting.
  await page.waitForTimeout(750);
  expect(await collect(), `CSP violations on ${path}`).toEqual([]);
}

test.describe('Content Security Policy (SEC-07)', () => {
  test('sign-in and set-up have a nonce policy and no violations', async ({ browser }) => {
    const context = await browser.newContext();
    const collect = await watchCsp(context);
    const page = await context.newPage();
    const first = await page.goto('/sign-in');
    const second = await page.request.get('/sign-in');
    const nonceOf = (policy: string | undefined) => /'nonce-([^']+)'/.exec(policy ?? '')?.[1];
    const nonce = nonceOf(first?.headers()['content-security-policy']);
    expect(nonce).toBeTruthy();
    // A fresh nonce for every response.
    expect(nonceOf(second.headers()['content-security-policy'])).not.toBe(nonce);
    // The theme bootstrap and Next.js's own scripts carry it.
    await expect(page.locator('script#weir-theme')).toHaveAttribute('nonce', /.*/);
    // Every script tag in the server's HTML carries the nonce; scripts those load are allowed by
    // 'strict-dynamic' (the dev server's HMR client is one).
    const html = await second.text();
    const tags = html.match(/<script\b[^>]*>/g) ?? [];
    expect(tags.length).toBeGreaterThan(0);
    expect(tags.filter((tag) => !/\snonce="[^"]+"/.test(tag))).toEqual([]);
    await visit(page, '/sign-in', collect);
    await visit(page, SETUP_PATH, collect);
    await context.close();
  });

  test('console paths under an org slug starting with an excluded word still get a policy', async ({
    request,
  }) => {
    // D-183: the proxy's exclusions are whole segments, so `health-…` or `favicon…` tenants are
    // not skipped. Signed out, the console redirects to sign-in; the proxy's policy is still set.
    for (const path of ['/health-first-clinic/ws_x/runs', '/faviconxico/ws_x/overview']) {
      const response = await request.get(path, { maxRedirects: 0 });
      expect(response.headers()['content-security-policy'] ?? '', path).toMatch(
        /script-src 'self' 'nonce-[A-Za-z0-9+/=]+'/,
      );
    }
  });

  test('the main console pages load without CSP violations', async ({ browser }) => {
    test.setTimeout(300_000);
    const email = `csp-seed-${unique()}@nqg.example`;
    execFileSync('pnpm', ['run', 'db:seed'], {
      cwd: coreDir,
      encoding: 'utf8',
      shell: process.platform === 'win32',
      env: {
        ...process.env,
        DATABASE_URL,
        SEED_OWNER_EMAIL: email,
        WEIR_MODEL_PROVIDERS: 'fake',
      },
    });
    const context = await browser.newContext({
      viewport: { width: 1440, height: 900 },
      extraHTTPHeaders: { 'x-forwarded-for': `10.${octet()}.${octet()}.${octet()}` },
    });
    const collect = await watchCsp(context);
    const page = await context.newPage();
    await page.goto('/sign-in');
    await hydrated(page);
    await page.getByLabel('Work email').fill(email);
    await page.getByLabel('Password', { exact: true }).fill(SEED_PASSWORD);
    await page.getByRole('button', { name: 'Sign in' }).click();
    await expect(page).toHaveURL(OVERVIEW, SLOW);
    const [, slug = '', ws = ''] = OVERVIEW.exec(new URL(page.url()).pathname) ?? [];
    const base = `/${slug}/${ws}`;

    for (const section of [
      'overview',
      'events',
      'runs',
      'flows',
      'contracts',
      'agents',
      'knowledge',
      'approvals',
      'guardrails',
      'ledger',
      'developers',
      'settings',
    ]) {
      await visit(page, `${base}/${section}`, collect);
    }

    // Detail pages with the heaviest client code: the flow builder canvas, an agent, a contract.
    for (const [section, pattern] of [
      ['flows', /\/flows\/[a-z]+_[0-9a-z]{26}$/],
      ['agents', /\/agents\/[a-z]+_[0-9a-z]{26}$/],
      ['contracts', /\/contracts\/[a-z]+_[0-9a-z]{26}$/],
    ] as const) {
      await page.goto(`${base}/${section}`);
      await hydrated(page);
      // Lists fill in after hydration on some pages.
      await page.locator(`main a[href^="${base}/${section}/"]`).first().waitFor(SLOW);
      const hrefs = await page
        .locator('main a[href]')
        .evaluateAll((links) => links.map((link) => link.getAttribute('href') ?? ''));
      const href = hrefs.find((candidate) => pattern.test(candidate));
      expect(href, `a ${section} detail link`).toBeTruthy();
      await visit(page, href ?? '', collect);
    }
    await context.close();
  });
});
