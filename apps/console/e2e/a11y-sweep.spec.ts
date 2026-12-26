import { readdirSync } from 'node:fs';
import { join, relative, sep } from 'node:path';
import { fileURLToPath } from 'node:url';
import AxeBuilder from '@axe-core/playwright';
import { type Browser, expect, type Page, test } from '@playwright/test';
import { WEIR_CLI_CLIENT_ID } from '@weir/schemas';
import { DEVELOPER_TABS, PROFILE_TABS, SETTINGS_TABS } from '../src/lib/console-nav';
import {
  DESKTOP,
  forwardedFor,
  hydrated,
  MOBILE,
  SLOW,
  type SweepTenant,
  sweepTenant,
} from './sweep-tenant';

// BUILD_PLAN T8.6: axe on every console page, in light and dark, at 1440 px and 360 px, and no page
// scrolls sideways (R8). The pages are enumerated from the app directory (every page.tsx), so a new
// route is swept without editing this file: each template is filled with the populated tenant's
// IDs (sweep-tenant.ts) and, where a page has tabs (`/settings/[tab]`, `?tab=`), every tab is
// visited. Auth pages are visited signed out, the rest as the seeded owner. A route the sweep
// cannot fill fails the first test, so the list cannot silently fall behind the app.
//
// Not swept here, with the spec that covers them: the two-factor challenge and set-up pages need
// a pending sign-in (two-factor.spec.ts runs axe on both in both themes and widths).

const appDir = fileURLToPath(new URL('../src/app', import.meta.url));
// D-206: set to a folder to keep a screenshot of every page, theme and width for a visual review.
const screenshotDir = process.env.WEB_E2E_SWEEP_SCREENSHOTS;
const THEMES = ['light', 'dark'] as const;
const VIEWPORTS = [DESKTOP, MOBILE] as const;

function pageTemplates(dir: string = appDir): string[] {
  return readdirSync(dir, { withFileTypes: true }).flatMap((entry) => {
    const path = join(dir, entry.name);
    if (entry.isDirectory()) {
      // `_components` and other private folders; `%5Fui` is the `/_ui` page (URL-encoded).
      return entry.name.startsWith('_') ? [] : pageTemplates(path);
    }
    if (entry.name !== 'page.tsx') return [];
    const segments = relative(appDir, dir)
      .split(sep)
      .filter((segment) => segment !== '' && !/^\(.+\)$/.test(segment))
      .map((segment) => decodeURIComponent(segment));
    return [`/${segments.join('/')}`];
  });
}

interface Visit {
  /** URL with placeholders ({base}, {slug}, {agent}, …) filled from the tenant at run time. */
  path: string;
  signedIn: boolean;
}

const SIGNED_OUT = new Set([
  '/sign-in',
  '/setup',
  // Only redirects to /setup.
  '/sign-up',
  '/forgot-password',
  '/reset-password',
  '/verify-email',
  '/invite/[token]',
]);
const CLI_AUTHORIZE = `/oauth/authorize?${new URLSearchParams({
  response_type: 'code',
  client_id: WEIR_CLI_CLIENT_ID,
  redirect_uri: 'http://127.0.0.1:51234/callback',
  code_challenge: 'a'.repeat(43),
  code_challenge_method: 'S256',
  state: 'accessibility-sweep-state',
  scope: 'flows:read',
  cli_os: 'linux',
  cli_version: '0.1.0',
})}`;
const COVERED_ELSEWHERE = new Set(['/two-factor', '/two-factor/setup']);

/** Every URL to visit for a route template, or undefined when the sweep does not know it. */
function visitsFor(template: string): Visit[] | undefined {
  if (SIGNED_OUT.has(template)) {
    return [{ path: template.replace('[token]', 'not-a-real-invitation'), signedIn: false }];
  }
  const signedIn = (...paths: string[]) => paths.map((path) => ({ path, signedIn: true }));
  const ws = (...rests: string[]) => signedIn(...rests.map((rest) => `{base}${rest}`));
  switch (template) {
    case '/':
    case '/account':
    case '/sign-out':
    case '/_ui':
      return signedIn(template);
    case '/[org]':
      return signedIn('/{slug}');
    case '/[org]/[ws]':
      return ws('');
    case '/[org]/[ws]/[...rest]':
      return ws('/no-such-page');
    case '/[org]/[ws]/agents/[id]':
      return ws(
        ...['playground', 'config', 'access', 'activity'].map(
          (tab) => `/agents/{agent}?tab=${tab}`,
        ),
      );
    case '/[org]/[ws]/agents/[id]/shadow/[batchId]':
      return ws('/agents/{agent}/shadow/{batch}');
    case '/[org]/[ws]/contracts/[id]':
      return ws(
        ...['schema', 'access', 'expose', 'versions', 'calls'].map(
          (tab) => `/contracts/{contract}?tab=${tab}`,
        ),
      );
    case '/[org]/[ws]/flows/[id]':
      return ws('/flows/{flow}');
    case '/[org]/[ws]/runs/[id]':
      return ws('/runs/{run}');
    case '/[org]/[ws]/approvals':
      return ws('/approvals?approval={approval}', '/approvals?tab=decided');
    case '/[org]/[ws]/ledger':
      return ws('/ledger', '/ledger?tab=dsar', '/ledger?tab=retention');
    case '/[org]/[ws]/events':
      return ws('/events', '/events?send=1');
    case '/[org]/[ws]/settings/[tab]':
      // D-338: every rail page, plus the second and later views of pages with in-page tabs.
      return ws(
        ...SETTINGS_TABS.map((tab) => `/settings/${tab.key}`),
        '/settings/members?view=covers',
        '/settings/providers?view=engines',
        '/settings/billing?view=spend',
        '/settings/billing?view=alerts',
      );
    case '/[org]/[ws]/profile/[tab]':
      return ws(...PROFILE_TABS.map((tab) => `/profile/${tab.key}`));
    case '/oauth/authorize':
      // The consent screen of `weir login`, and the error for a request that is not valid.
      return signedIn(CLI_AUTHORIZE, template);
    case '/[org]/[ws]/developers/[tab]':
      // Connections has a static route of its own (developers/connections/page.tsx), swept as a
      // static page below; developers/integrations only redirects to Settings (D-338).
      return ws(
        ...DEVELOPER_TABS.filter((tab) => tab.key !== 'connections').map(
          (tab) => `/developers/${tab.key}`,
        ),
        '/developers/api?view=sdk',
      );
    default:
      // Static workspace pages: overview, runs, flows, agents, settings, developers/connections,
      // developers/integrations, …
      return /^\/\[org\]\/\[ws\](\/[a-z-]+)+$/.test(template)
        ? ws(template.replace('/[org]/[ws]', ''))
        : undefined;
  }
}

function fill(path: string, t: SweepTenant, theme: (typeof THEMES)[number]): string {
  const filled = path
    .replace('{base}', t.base)
    .replace('{slug}', t.slug)
    .replace('{agent}', t.agentId)
    .replace('{contract}', t.contractId)
    .replace('{flow}', t.flowId)
    .replace('{batch}', t.shadowBatchId)
    .replace('{run}', t.runId)
    .replace('{approval}', t.approvalId);
  // The UI kit page takes its theme from the URL rather than the system preference.
  return filled === '/_ui' ? `/_ui?theme=${theme}` : filled;
}

async function expectNoAxeViolations(page: Page, label: string) {
  const { violations } = await new AxeBuilder({ page }).analyze();
  // Soft: one run reports every page, theme and width that fails, not only the first.
  expect
    .soft(
      violations.map((v) => ({
        rule: v.id,
        impact: v.impact,
        targets: v.nodes.slice(0, 5).map((n) => n.target.join(' ')),
      })),
      label,
    )
    .toEqual([]);
}

async function sweep(browser: Browser, tenant: SweepTenant, visit: Visit) {
  for (const theme of THEMES) {
    const context = await browser.newContext({
      viewport: DESKTOP,
      colorScheme: theme,
      reducedMotion: 'reduce',
      extraHTTPHeaders: forwardedFor(),
      ...(visit.signedIn ? { storageState: tenant.storageState } : {}),
    });
    const page = await context.newPage();
    try {
      await page.goto(fill(visit.path, tenant, theme));
      await expect(page.locator('h1').first()).toBeVisible(SLOW);
      // The consent error has nothing to press, so nothing for React to attach to.
      if (visit.path !== '/oauth/authorize') await hydrated(page);
      // The flow canvas lays its steps out after its first render (React Flow measures them).
      await page.waitForFunction(() =>
        Array.from(document.querySelectorAll('.react-flow__node')).every(
          (node) => getComputedStyle(node).visibility !== 'hidden' && node.textContent,
        ),
      );
      if (theme === 'dark') await expect(page.locator('html')).toHaveClass(/\bdark\b/);
      else await expect(page.locator('html')).not.toHaveClass(/\bdark\b/);
      for (const viewport of VIEWPORTS) {
        await page.setViewportSize(viewport);
        // Layout settles after the resize (the sidebar becomes a drawer at 900 px and below).
        await page.waitForTimeout(150);
        await expectNoAxeViolations(page, `${visit.path} ${theme} ${viewport.width} px`);
        // R8: the page itself never scrolls sideways; wide tables scroll inside their own region.
        const overflow = await page.evaluate(
          () => document.documentElement.scrollWidth - document.documentElement.clientWidth,
        );
        expect(overflow, `${visit.path} ${theme} ${viewport.width} px scrolls sideways`).toBe(0);
        if (screenshotDir) {
          const name = visit.path.replace(/[{}]/g, '').replace(/[^a-z0-9]+/gi, '-') || 'root';
          await page.screenshot({
            path: join(screenshotDir, `${name}-${theme}-${viewport.width}.png`),
          });
        }
      }
    } finally {
      await context.close();
    }
  }
}

const templates = pageTemplates().sort();

test.describe('accessibility sweep of every console page', () => {
  test.describe.configure({ timeout: 120_000 });

  let tenant: SweepTenant;

  test.beforeAll(async ({ browser }) => {
    test.setTimeout(600_000);
    tenant = await sweepTenant(browser);
  });

  test('every route in the app directory is swept or covered elsewhere', () => {
    const unknown = templates.filter(
      (template) => !COVERED_ELSEWHERE.has(template) && !visitsFor(template),
    );
    expect(unknown).toEqual([]);
  });

  for (const template of templates) {
    for (const visit of visitsFor(template) ?? []) {
      test(`axe in light and dark at 1440 px and 360 px: ${visit.path}`, async ({ browser }) => {
        await sweep(browser, tenant, visit);
      });
    }
  }
});
