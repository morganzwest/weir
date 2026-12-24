import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import AxeBuilder from '@axe-core/playwright';
import { type Browser, expect, type Page, test } from '@playwright/test';
import { linkFromEmail } from './mailpit';

// BUILD_PLAN T3.9: the Agent reasoning tab of the Run page (SPEC FR-44, FR-78, prototype
// main-pages.md §6.4, D-125). The engine's test fixture seeds the prototype agents, indexes the
// NQG check-in policy for Operations Policy and runs an early check-in flow whose agent step
// decides through the real agent step handler (the scripted fake model answers). The page opens
// the agent step on Agent reasoning: the agent link, model, instruction, decision, reason, reply
// text, usage and the retrieved chunks; other steps have no such tab. Then the keyboard path and
// axe in light and dark at 1440 px and 360 px. Needs the dev stack: Postgres migrated, Mailpit,
// and Docker for the ID lookups.

const PASSWORD = 'correct horse battery staple';
const SLOW = { timeout: 30_000 };
const DESKTOP = { width: 1440, height: 900 };
const MOBILE = { width: 360, height: 780 };
const OVERVIEW = /\/([a-z0-9-]+)\/(ws_[0-9a-z]{26})\/overview$/;
const FLOW = 'Early check-in';
const STEP = 'Apply early check-in policy';
const engineDir = fileURLToPath(new URL('../../../packages/engine', import.meta.url));
const CONTAINER = process.env.WEB_E2E_PG_CONTAINER ?? 'weir-dev-postgres-1';
const DATABASE = process.env.POSTGRES_DB ?? 'weir';
const unique = () => `${Date.now().toString(36)}${Math.random().toString(36).slice(2, 6)}`;
const octet = () => Math.floor(Math.random() * 254) + 1;

interface Account {
  email: string;
  slug: string;
  ws: string;
  base: string;
}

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

async function signIn(page: Page, email: string) {
  await page.goto('/sign-in');
  await hydrated(page);
  await page.getByLabel('Work email').fill(email);
  await page.getByLabel('Password', { exact: true }).fill(PASSWORD);
  await page.getByRole('button', { name: 'Sign in' }).click();
  await expect(page).toHaveURL(OVERVIEW, SLOW);
}

async function createAccount(page: Page): Promise<Account> {
  const email = `reasoning-${unique()}@nqg.example`;
  await page.goto('/sign-up');
  await hydrated(page);
  await page.getByLabel('Full name').fill('Morgan West');
  await page.getByLabel('Work email').fill(email);
  await page.getByLabel('Password', { exact: true }).fill(PASSWORD);
  await page.getByRole('checkbox', { name: 'I agree to the' }).check();
  await page.getByRole('button', { name: 'Continue' }).click();
  await page.getByLabel('Organisation name').fill(`Reasoning ${unique()}`);
  await page.getByRole('button', { name: 'Continue' }).click();
  await page.getByRole('button', { name: 'Continue' }).click();
  await page.getByRole('button', { name: 'Create organisation' }).click();
  await expect(page.getByRole('heading', { name: 'Check your email' })).toBeVisible(SLOW);
  const link = await linkFromEmail(email, 'Confirm your email');
  await page.goto(link.pathname + link.search);
  await expect(page.getByRole('heading', { name: 'Email verified' })).toBeVisible(SLOW);
  await signIn(page, email);
  const [, slug = '', ws = ''] = OVERVIEW.exec(new URL(page.url()).pathname) ?? [];
  return { email, slug, ws, base: `/${slug}/${ws}` };
}

/** A completed run whose agent step decided approve_with_fee (engine test fixture). */
function agentRun(account: Account): string {
  const literal = (value: string) => `'${value.replaceAll("'", "''")}'`;
  const ids = execFileSync(
    'docker',
    ['exec', '-i', CONTAINER, 'psql', '-U', 'postgres', '-d', DATABASE, '-At', '-F', ' '],
    {
      input: `select o.id, u.id from organisations o, users u where o.slug = ${literal(account.slug)} and u.email = ${literal(account.email)};`,
      encoding: 'utf8',
    },
  )
    .trim()
    .split(' ');
  const [orgId, userId] = ids;
  if (!orgId || !userId) throw new Error('organisation or user not found');
  const output = execFileSync(
    'pnpm',
    ['exec', 'node', 'src/test/e2e-agent-run.ts', orgId, account.ws, userId],
    {
      cwd: engineDir,
      encoding: 'utf8',
      shell: process.platform === 'win32',
      env: {
        ...process.env,
        NODE_OPTIONS: '--import tsx',
        DATABASE_URL:
          process.env.DATABASE_URL ?? 'postgres://weir_app:weir_app@localhost:5432/weir',
      },
    },
  );
  const runId = output.split(/\r?\n/).find((line) => /^run_[0-9a-z]{26}$/.test(line.trim()));
  if (!runId) throw new Error('the fixture printed no run ID');
  return runId.trim();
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

async function live(page: Page) {
  await hydrated(page);
  await expect(page.locator('[data-live-status]')).toHaveAttribute(
    'data-live-status',
    'live',
    SLOW,
  );
}

const steps = (page: Page) => page.getByRole('list', { name: 'Steps' });
const reasoning = (page: Page) => page.locator('[data-agent-reasoning]');

test.describe('Run page: Agent reasoning', () => {
  test.describe.configure({ mode: 'serial' });
  let account: Account;
  let runId: string;

  test.beforeAll(async ({ browser }) => {
    test.setTimeout(150_000);
    const page = await newPage(browser);
    account = await createAccount(page);
    runId = agentRun(account);
    await page.context().close();
  });

  test('shows what the agent step decided, why, with which model, cost and knowledge', async ({
    browser,
  }) => {
    test.setTimeout(120_000);
    const page = await newPage(browser);
    await signIn(page, account.email);
    await page.goto(`${account.base}/runs/${runId}`);
    await expect(page.getByRole('heading', { level: 1, name: FLOW })).toBeVisible(SLOW);
    await live(page);

    // KPIs count the agent call and its cost (2,140 in and 186 out on gemini-2.5-pro: £0.0036).
    await expect(page.getByText('2,326 in 1 call')).toBeVisible();
    await expect(page.getByText('£0.0036').first()).toBeVisible();

    // The timeline marks the agent and its decision; the fee branch ran.
    const agentStep = steps(page).getByRole('button', { name: new RegExp(STEP) });
    await expect(agentStep).toContainText('Operations Policy');
    await expect(agentStep).toContainText('approve_with_fee');
    await expect(steps(page)).toContainText('Add early arrival fee');

    // Selecting the agent step opens Agent reasoning by default.
    await agentStep.click();
    await expect(agentStep).toHaveAttribute('aria-pressed', 'true');
    const reasoningTab = page.getByRole('tab', { name: 'Agent reasoning' });
    await expect(reasoningTab).toHaveAttribute('aria-selected', 'true');
    const details = reasoning(page);
    await expect(details).toContainText('Google Gemini · gemini-2.5-pro · temperature 0');
    await expect(details).toContainText('Decide the early check-in request using the policy.');
    await expect(details).toContainText('approve_with_fee');
    await expect(details).toContainText('Allowed: approve_free, approve_with_fee, needs_review');
    await expect(details).toContainText('Check-in policy sets a £25 fee for 08:00 to 12:00');
    await expect(details).toContainText('We can welcome you early at 11:00.');
    await expect(details).toContainText('2,140 in · 186 out · £0.0036');
    const agentLink = details.getByRole('link', { name: 'Operations Policy' });
    await expect(agentLink).toHaveAttribute('href', new RegExp(`${account.base}/agents/ag_`));

    // Knowledge retrieved: the policy chunks with their relevance and text.
    const knowledge = page.getByRole('region', { name: 'Knowledge retrieved' });
    await expect(knowledge.locator('[data-chunk-id]').first()).toBeVisible();
    await expect(knowledge.getByLabel(/^Relevance \d\.\d\d$/).first()).toBeVisible();
    await expect(knowledge).toContainText('Check-in policy');

    // Other steps have no Agent reasoning tab and open on Output.
    await steps(page)
      .getByRole('button', { name: /Approved free\?/ })
      .click();
    await expect(page.getByRole('tab', { name: 'Agent reasoning' })).toHaveCount(0);
    await expect(page.getByRole('tab', { name: 'Output' })).toHaveAttribute(
      'aria-selected',
      'true',
    );
    // Output of the agent step is the checkpoint later steps read.
    await agentStep.click();
    await page.getByRole('tab', { name: 'Output' }).click();
    await expect(page.getByLabel('Step output')).toContainText('approve_with_fee');
    await page.context().close();
  });

  test('keyboard path and axe in light and dark at 1440 px and 360 px', async ({ browser }) => {
    test.setTimeout(120_000);
    const page = await newPage(browser);
    await signIn(page, account.email);
    await page.goto(`${account.base}/runs/${runId}`);
    await live(page);

    // Keyboard: focus the agent step, open it, then move across the detail tabs.
    const agentStep = steps(page).getByRole('button', { name: new RegExp(STEP) });
    await steps(page).getByRole('button').last().click();
    await agentStep.focus();
    await page.keyboard.press('Enter');
    await expect(agentStep).toHaveAttribute('aria-pressed', 'true');
    const reasoningTab = page.getByRole('tab', { name: 'Agent reasoning' });
    await expect(reasoningTab).toHaveAttribute('aria-selected', 'true');
    await reasoningTab.focus();
    await page.keyboard.press('ArrowRight');
    await expect(page.getByRole('tab', { name: 'Input' })).toHaveAttribute('aria-selected', 'true');
    await page.keyboard.press('ArrowLeft');
    await expect(reasoningTab).toHaveAttribute('aria-selected', 'true');
    // The tab panel takes focus first (Radix), then the agent link inside it.
    await page.keyboard.press('Tab');
    await expect(page.getByRole('tabpanel', { name: 'Agent reasoning' })).toBeFocused();
    await page.keyboard.press('Tab');
    await expect(reasoning(page).getByRole('link')).toBeFocused();

    const stepUrl = page.url();
    for (const theme of ['Light', 'Dark'] as const) {
      await page.setViewportSize(DESKTOP);
      await setTheme(page, theme);
      for (const size of [DESKTOP, MOBILE]) {
        await page.setViewportSize(size);
        await page.goto(stepUrl);
        await live(page);
        await expect(page.getByRole('tab', { name: 'Agent reasoning' })).toHaveAttribute(
          'aria-selected',
          'true',
        );
        await expectNoAxeViolations(page);
        const right = await reasoning(page).evaluate((el) => el.getBoundingClientRect().right);
        expect(right).toBeLessThanOrEqual(size.width);
      }
    }
    await page.context().close();
  });
});
