import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import AxeBuilder from '@axe-core/playwright';
import { type Browser, expect, type Page, test } from '@playwright/test';
import { linkFromEmail } from './mailpit';

// BUILD_PLAN T3.10: the agent Playground (SPEC FR-46, prototype agents-pages §2.3, D-124). With the
// fake model (WEIR_MODEL_PROVIDERS=fake: the guest desk responder), the prototype's early
// check-in journey runs on the real bus: the message is published through the gateway, the engine
// takes the Guest Experience agent's turn, retrieves the check-in policy, calls
// guest.checkin.early_request (which starts "Early check-in request") and replies. The log, the
// typing bubble and "Behind the scenes" follow it live; a paused agent refuses to chat; it works
// from the keyboard and passes axe in light and dark at 1440 px and 360 px. Needs the dev stack:
// Postgres migrated, Mailpit, the engine, and Docker for the ID lookups.

const PASSWORD = 'correct horse battery staple';
const SLOW = { timeout: 30_000 };
const TURN = { timeout: 60_000 };
const DESKTOP = { width: 1440, height: 900 };
const MOBILE = { width: 360, height: 780 };
const OVERVIEW = /\/([a-z0-9-]+)\/(ws_[0-9a-z]{26})\/overview$/;
const coreDir = fileURLToPath(new URL('../../../packages/core', import.meta.url));
const CONTAINER = process.env.WEB_E2E_PG_CONTAINER ?? 'weir-dev-postgres-1';
const DATABASE = process.env.POSTGRES_DB ?? 'weir';
const unique = () => `${Date.now().toString(36)}${Math.random().toString(36).slice(2, 6)}`;
const octet = () => Math.floor(Math.random() * 254) + 1;

const EARLY = 'Can we check in early at 12:30?';
const EARLY_REPLY =
  "Thanks Amelia! I've asked our operations team about checking in at 12:30. I'll message you here as soon as it's confirmed.";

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
  const email = `playground-${unique()}@nqg.example`;
  await page.goto('/sign-up');
  await hydrated(page);
  await page.getByLabel('Full name').fill('Morgan West');
  await page.getByLabel('Work email').fill(email);
  await page.getByLabel('Password', { exact: true }).fill(PASSWORD);
  await page.getByRole('checkbox', { name: 'I agree to the' }).check();
  await page.getByRole('button', { name: 'Continue' }).click();
  await page.getByLabel('Organisation name').fill(`Playground ${unique()}`);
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

/** The Arvel contracts, agents, knowledge and flows (core fixture); the Guest Experience agent. */
function seedArvel(account: Account): string {
  const literal = (value: string) => `'${value.replaceAll("'", "''")}'`;
  const [orgId, userId] = execFileSync(
    'docker',
    ['exec', '-i', CONTAINER, 'psql', '-U', 'postgres', '-d', DATABASE, '-At', '-F', ' '],
    {
      input: `select o.id, u.id from organisations o, users u where o.slug = ${literal(account.slug)} and u.email = ${literal(account.email)};`,
      encoding: 'utf8',
    },
  )
    .trim()
    .split(' ');
  if (!orgId || !userId) throw new Error('organisation or user not found');
  const output = execFileSync(
    'pnpm',
    ['exec', 'node', 'scripts/e2e-playground.ts', orgId, account.ws, userId],
    {
      cwd: coreDir,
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
  const agentId = output
    .split(/\r?\n/)
    .map((line) => line.trim())
    .find((line) => /^ag_[0-9a-z]{26}$/.test(line));
  if (!agentId) throw new Error('the fixture printed no agent ID');
  return agentId;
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

test.describe('Agent Playground', () => {
  test.describe.configure({ mode: 'serial' });
  let account: Account;
  let agentId: string;

  test.beforeAll(async ({ browser }) => {
    // Sign-up, email confirmation, the fixture (a cold tsx start) and indexing take a while.
    test.setTimeout(240_000);
    const page = await newPage(browser);
    account = await createAccount(page);
    agentId = seedArvel(account);
    await page.context().close();
  });

  test('the early check-in journey runs on the real bus with the fake model', async ({
    browser,
  }) => {
    test.setTimeout(180_000);
    const page = await newPage(browser);
    await signIn(page, account.email);
    await page.goto(`${account.base}/agents/${agentId}`);
    await live(page);

    // The Playground is the default tab for an agent that takes guest messages.
    await expect(page.getByRole('tab', { name: 'Playground' })).toHaveAttribute(
      'aria-selected',
      'true',
    );
    const log = page.getByTestId('playground-log');
    await expect(log).toContainText(
      'Talk to Guest Experience as a guest. Ask for an early check-in, report a fault or ask for a refund, and watch it trigger real processes.',
    );
    await expect(page.getByText('Send a message to see the chain')).toBeVisible();
    await expect(page.getByLabel('Message', { exact: true })).toHaveAttribute(
      'placeholder',
      'Message as Amelia Hart…',
    );

    // The suggestion chip fills and sends.
    await page.getByRole('button', { name: EARLY }).click();
    await expect(log.locator('[data-kind="user"]', { hasText: EARLY })).toBeVisible(SLOW);
    await expect(log.locator('[data-icon="retrieval"]')).toContainText(
      /Retrieved \d+ chunks?: /,
      TURN,
    );
    const call = log.locator('[data-icon="contract"]');
    await expect(call).toContainText(
      /Called contract guest\.checkin\.early_request\. Gateway accepted event evt_[0-9a-z]{26} and started Early check-in request\./,
      TURN,
    );
    await expect(call.getByRole('link', { name: 'Watch the run' })).toHaveAttribute(
      'href',
      new RegExp(`${account.base}/runs/run_[0-9a-z]{26}$`),
    );
    const reply = log.locator('[data-kind="bot"]', { hasText: EARLY_REPLY });
    await expect(reply).toBeVisible(TURN);
    await expect(log.getByText(/^claude-sonnet-5-5 · \d+ tokens · £\d+\.\d{4}$/)).toBeVisible();
    await expect(log.getByRole('img', { name: 'Agent is thinking' })).toHaveCount(0);

    // Behind the scenes: the inbound event, the agent's turn, the contract call and the run.
    const tree = page.getByTestId('causation-trace');
    await expect(tree).toContainText('guest.message.received', TURN);
    await expect(tree).toContainText('guest.checkin.early_request', TURN);
    await expect(tree).toContainText('Early check-in request', TURN);

    // Keyboard: type and send with Enter as another guest; the reply joins the conversation.
    await page.getByRole('combobox', { name: 'Guest' }).focus();
    await page.keyboard.press('Enter');
    await page.getByRole('option', { name: 'Jonas Weber · AA-24830 · Shoreditch 2.03' }).focus();
    await page.keyboard.press('Enter');
    const input = page.getByLabel('Message', { exact: true });
    await expect(input).toHaveAttribute('placeholder', 'Message as Jonas Weber…');
    await input.focus();
    await page.keyboard.type('The heating is not working.');
    await page.keyboard.press('Enter');
    await expect(
      log.locator('[data-kind="bot"]', { hasText: "I'm sorry about that, Jonas." }),
    ).toBeVisible(TURN);
    await expect(log.locator('[data-kind="user"]')).toHaveCount(2);

    // A new conversation starts empty.
    await page.getByRole('button', { name: 'New conversation' }).click();
    await expect(log.locator('[data-kind]')).toHaveCount(0);
    await expect(page.getByText('Send a message to see the chain')).toBeVisible();
    await page.context().close();
  });

  test('axe in light and dark at 1440 px and 360 px', async ({ browser }) => {
    test.setTimeout(180_000);
    const page = await newPage(browser);
    await signIn(page, account.email);
    await page.goto(`${account.base}/agents/${agentId}`);
    await live(page);
    // A conversation to show: the log, tool rows, a reply and the trace.
    await page.getByRole('button', { name: 'Where can I find the Wi-Fi password?' }).click();
    await expect(page.getByTestId('playground-log').locator('[data-kind="bot"]')).toBeVisible(TURN);
    await expect(page.getByTestId('causation-trace')).toBeVisible(TURN);
    for (const theme of ['Light', 'Dark'] as const) {
      await page.setViewportSize(DESKTOP);
      await setTheme(page, theme);
      for (const size of [DESKTOP, MOBILE]) {
        await page.setViewportSize(size);
        await page.goto(`${account.base}/agents/${agentId}`);
        await live(page);
        await expect(page.getByTestId('playground-log').locator('[data-kind="bot"]')).toBeVisible(
          TURN,
        );
        await expectNoAxeViolations(page);
      }
    }
    await page.context().close();
  });

  test('a paused agent does not chat', async ({ browser }) => {
    test.setTimeout(120_000);
    const page = await newPage(browser);
    await signIn(page, account.email);
    await page.goto(`${account.base}/agents/${agentId}`);
    await live(page);
    await page.getByRole('button', { name: 'Pause' }).click();
    await page.getByRole('button', { name: 'Pause agent' }).click();
    await expect(page.getByRole('alert').filter({ hasText: 'Paused' })).toBeVisible(SLOW);
    await page.getByLabel('Message', { exact: true }).fill('Hello?');
    await page.getByRole('button', { name: 'Send' }).click();
    await expect(page.getByText('Agent is paused', { exact: true })).toBeVisible(SLOW);
    await expect(page.getByText('Activate it to test in the playground.')).toBeVisible();
    // Activate again for any later run of the suite.
    await page.getByRole('button', { name: 'Activate' }).click();
    await page.getByRole('dialog').getByRole('button', { name: 'Activate' }).click();
    await expect(page.getByRole('alert').filter({ hasText: 'Paused' })).toHaveCount(0, SLOW);
    await page.context().close();
  });
});
