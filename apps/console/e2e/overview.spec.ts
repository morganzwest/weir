import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import AxeBuilder from '@axe-core/playwright';
import { type Browser, expect, type Page, test } from '@playwright/test';
import { linkFromEmail } from './mailpit';

// BUILD_PLAN T6.4: the Overview (SPEC FR-05, prototype main-pages.md §1, D-69, D-146). A new
// organisation's empty workspace shows the onboarding checklist computed from real data; the
// seeded reference tenant (`pnpm db:seed`) shows the dashboard (D-312): saved views, six KPIs,
// the runs hero beside "Needs a person", and the widgets; events sent by curl update the
// guardrails widget live. Axe in light and dark at 1440 px and 360 px for both. Needs
// the dev stack: Postgres migrated, Mailpit.

const PASSWORD = 'correct horse battery staple';
const SEED_PASSWORD = 'weir-demo-password';
const SLOW = { timeout: 30_000 };
const DESKTOP = { width: 1440, height: 900 };
const MOBILE = { width: 360, height: 780 };
const OVERVIEW = /\/([a-z0-9-]+)\/(ws_[0-9a-z]{26})\/overview$/;
const API_URL = process.env.WEB_E2E_API_URL ?? 'http://127.0.0.1:3101';
const coreDir = fileURLToPath(new URL('../../../packages/core', import.meta.url));
const DATABASE_URL = process.env.DATABASE_URL ?? 'postgres://weir_app:weir_app@localhost:5432/weir';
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

async function signIn(page: Page, email: string, password: string): Promise<string> {
  await page.goto('/sign-in');
  await hydrated(page);
  await page.getByLabel('Work email').fill(email);
  await page.getByLabel('Password', { exact: true }).fill(password);
  await page.getByRole('button', { name: 'Sign in' }).click();
  await expect(page).toHaveURL(OVERVIEW, SLOW);
  const [, slug = '', ws = ''] = OVERVIEW.exec(new URL(page.url()).pathname) ?? [];
  return `/${slug}/${ws}`;
}

async function signUp(page: Page): Promise<string> {
  const email = `overview-${unique()}@nqg.example`;
  await page.goto('/sign-up');
  await hydrated(page);
  await page.getByLabel('Full name').fill('Morgan West');
  await page.getByLabel('Work email').fill(email);
  await page.getByLabel('Password', { exact: true }).fill(PASSWORD);
  await page.getByRole('checkbox', { name: 'I agree to the' }).check();
  await page.getByRole('button', { name: 'Continue' }).click();
  await page.getByLabel('Organisation name').fill(`Overview ${unique()}`);
  await page.getByRole('button', { name: 'Continue' }).click();
  await page.getByRole('button', { name: 'Continue' }).click();
  await page.getByRole('button', { name: 'Create organisation' }).click();
  await expect(page.getByRole('heading', { name: 'Check your email' })).toBeVisible(SLOW);
  const link = await linkFromEmail(email, 'Confirm your email');
  await page.goto(link.pathname + link.search);
  await expect(page.getByRole('heading', { name: 'Email verified' })).toBeVisible(SLOW);
  return signIn(page, email, PASSWORD);
}

function core(args: string[], env: Record<string, string> = {}): string {
  return execFileSync('pnpm', args, {
    cwd: coreDir,
    encoding: 'utf8',
    shell: process.platform === 'win32',
    env: { ...process.env, DATABASE_URL, ...env },
  });
}

async function send(secret: string, name: string, key: string) {
  const response = await fetch(`${API_URL}/v1/events`, {
    method: 'POST',
    headers: {
      authorization: `Bearer ${secret}`,
      'content-type': 'application/json',
      'idempotency-key': key,
    },
    body: JSON.stringify({ name, data: { note: 'overview e2e' } }),
  });
  expect(response.status).toBeLessThan(500);
}

async function setTheme(page: Page, theme: 'Light' | 'Dark') {
  await page.getByRole('button', { name: 'Account menu' }).click();
  await page.getByRole('menuitemradio', { name: theme }).click();
  await expect(page.getByRole('menu')).toHaveCount(0);
}

async function expectAxeCleanEverywhere(page: Page, ready: () => Promise<void>) {
  for (const theme of ['Light', 'Dark'] as const) {
    await page.setViewportSize(DESKTOP);
    await setTheme(page, theme);
    for (const viewport of [DESKTOP, MOBILE]) {
      await page.setViewportSize(viewport);
      await ready();
      const { violations } = await new AxeBuilder({ page }).analyze();
      expect(
        violations.map((v) => ({ rule: v.id, targets: v.nodes.map((n) => n.target.join(' ')) })),
        `${theme} at ${viewport.width} px`,
      ).toEqual([]);
    }
  }
  await page.setViewportSize(DESKTOP);
}

test.describe('Overview', () => {
  test('a new owner gets the setup welcome, then the setup guide card from real data', async ({
    browser,
  }) => {
    test.setTimeout(120_000);
    const page = await newPage(browser);
    const base = await signUp(page);
    // R4.1 (D-210): the first Owner sees the welcome once, on Overview.
    await expect(
      page.getByRole('heading', { level: 1, name: "Let's get your first agent working" }),
    ).toBeVisible(SLOW);
    await hydrated(page);
    await page.getByRole('button', { name: /Skip for now/ }).click();
    await expect(page.getByRole('heading', { level: 1, name: 'Overview' })).toBeVisible(SLOW);
    const card = page.locator('[data-setup-guide]');
    await expect(card.getByRole('heading', { name: 'Finish setting up Weir' })).toBeVisible();
    await expect(card.getByText('0 of 8 done. Next: connect a model.')).toBeVisible();
    const steps = card.getByRole('list', { name: 'Setup steps' }).getByRole('listitem');
    await expect(steps).toHaveText([
      /Connect a model/,
      /Add knowledge/,
      /Connect your systems.*optional/,
      /Create a contract/,
      /Create your first agent/,
      /Turn on a flow/,
      /Try it/,
      /Invite your team.*optional/,
    ]);
    await expect(page.locator('[data-widget="hero"]')).toHaveCount(0);

    // Keyboard: Continue setup is reachable and opens the first step.
    const resume = card.getByRole('link', { name: 'Continue setup' });
    await resume.focus();
    await expect(resume).toBeFocused();
    await expect(resume).toHaveAttribute('href', `${base}/setup?step=provider`);

    await expectAxeCleanEverywhere(page, async () => {
      await expect(card).toBeVisible();
    });
  });

  test('the seeded workspace shows the dashboard and updates it live', async ({ browser }) => {
    test.setTimeout(240_000);
    const email = `overview-seed-${unique()}@nqg.example`;
    core(['run', 'db:seed'], { SEED_OWNER_EMAIL: email, WEIR_MODEL_PROVIDERS: 'fake' });
    const created = core([
      'run',
      'key:create',
      '--',
      '--email',
      email,
      '--name',
      'Overview-E2E',
      '--scopes',
      'events:write',
    ]);
    const secret = created
      .split(/\r?\n/)
      .map((line) => line.trim())
      .find((line) => /^cdt_[0-9a-z]{40}$/.test(line));
    if (!secret) throw new Error('key:create printed no secret');

    const page = await newPage(browser);
    const base = await signIn(page, email, SEED_PASSWORD);
    await expect(page.getByRole('heading', { level: 1, name: 'Overview' })).toBeVisible(SLOW);
    await expect(
      page.getByRole('heading', { level: 1, name: "Let's get your first agent working" }),
    ).toHaveCount(0);

    const kpis = page.getByRole('region', { name: 'Key figures' });
    for (const label of [
      'Events per minute',
      'Active runs',
      'Success, this hour',
      'p95 duration',
      'Needs a person',
      'Agent spend',
    ]) {
      await expect(kpis.getByText(label, { exact: true })).toBeVisible();
    }
    await expect(kpis.getByRole('link', { name: /Active runs/ })).toHaveAttribute(
      'href',
      `${base}/runs`,
    );
    const views = page.getByRole('navigation', { name: 'Saved views' });
    await expect(views.getByRole('link', { name: 'Operations' })).toHaveAttribute(
      'aria-current',
      'page',
    );
    await expect(page.locator('[data-widget="hero"]')).toBeVisible();
    await expect(page.locator('[data-needs-a-person]')).toBeVisible();
    await expect(page.locator('[data-widget="recentRuns"]')).toBeVisible();
    await expect(page.locator('[data-widget="flowHealth"]')).toBeVisible();
    const agents = page.getByRole('table', { name: 'Agents today' }).getByRole('row');
    expect(await agents.count()).toBeGreaterThan(1);

    // Live: one accepted event, then the same idempotency key again, which the gateway blocks.
    await hydrated(page);
    await expect(page.locator('[data-live-status]')).toHaveAttribute(
      'data-live-status',
      'live',
      SLOW,
    );
    const guardrails = page.locator('[data-widget="guardrails"] strong').first();
    const before = Number((await guardrails.textContent())?.replace(/[^0-9]/g, '') ?? '0');
    const key = `overview-${unique()}`;
    await send(secret, 'demo.overview.ping', key);
    await send(secret, 'demo.overview.ping', key);
    await expect(guardrails).toHaveText(String(before + 1), SLOW);

    // Keyboard: the KPI cards are links in reading order.
    const eventsKpi = kpis.getByRole('link', { name: /Events per minute/ });
    await eventsKpi.focus();
    await expect(eventsKpi).toBeFocused();
    await page.keyboard.press('Tab');
    await expect(kpis.getByRole('link', { name: /Active runs/ })).toBeFocused();

    await expectAxeCleanEverywhere(page, async () => {
      await expect(page.locator('[data-widget="hero"]')).toBeVisible();
    });

    // A saved view is a fixed preset in the URL: Finance has no hero.
    await views.getByRole('link', { name: 'Finance' }).click();
    await expect(page).toHaveURL(/\/overview\?view=finance$/, SLOW);
    await expect(page.locator('[data-widget="agents"]')).toBeVisible();
    await expect(page.locator('[data-widget="hero"]')).toHaveCount(0);
  });
});
