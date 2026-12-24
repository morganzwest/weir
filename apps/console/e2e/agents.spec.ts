import AxeBuilder from '@axe-core/playwright';
import { type Browser, expect, type Page, test } from '@playwright/test';
import { addMembership } from './db-fixtures';
import { linkFromEmail } from './mailpit';

// BUILD_PLAN T3.5: the Agents list and the Agent page (SPEC FR-40, FR-42, FR-47, prototype
// agents-pages §1, §2, D-120). Providers are connected through the fake adapters
// (WEIR_MODEL_PROVIDERS=fake in playwright.config.ts). Create an agent after a refused name,
// switch its model on the Configuration tab and check the switch survives a reload, change its
// access, pause and activate it, delete it with its typed name; a viewer sees it without buttons;
// the keyboard path; axe in light and dark at 1440 px and 360 px. Needs the dev stack: Postgres
// migrated, Mailpit, and Docker for the membership fixture.

const PASSWORD = 'correct horse battery staple';
const SLOW = { timeout: 30_000 };
const DESKTOP = { width: 1440, height: 900 };
const MOBILE = { width: 360, height: 780 };
const OVERVIEW = /\/([a-z0-9-]+)\/(ws_[0-9a-z]{26})\/overview$/;
const AGENT_URL = /\/agents\/ag_[0-9a-z]{26}$/;
const openAiOption = (page: Page, model: string) =>
  page.getByRole('group', { name: 'OpenAI', exact: true }).getByRole('option', { name: model });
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

async function createAccount(page: Page, prefix: string): Promise<Account> {
  const email = `${prefix}-${unique()}@nqg.example`;
  await page.goto('/sign-up');
  await hydrated(page);
  await page.getByLabel('Full name').fill('Morgan West');
  await page.getByLabel('Work email').fill(email);
  await page.getByLabel('Password', { exact: true }).fill(PASSWORD);
  await page.getByRole('checkbox', { name: 'I agree to the' }).check();
  await page.getByRole('button', { name: 'Continue' }).click();
  await page.getByLabel('Organisation name').fill(`Agents ${unique()}`);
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

async function connectProvider(page: Page, account: Account, label: string, key: string) {
  await page.goto(`${account.base}/settings/providers`);
  await hydrated(page);
  await page.getByRole('button', { name: `Connect ${label}` }).click();
  const dialog = page.getByRole('dialog', { name: `Connect ${label}` });
  await dialog.getByLabel('API key').fill(key);
  await dialog.getByRole('button', { name: 'Test and save' }).click();
  await expect(dialog).toHaveCount(0, SLOW);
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

async function openAgents(page: Page, account: Account) {
  await page.goto(`${account.base}/agents`);
  await hydrated(page);
  await expect(page.getByRole('heading', { level: 1, name: 'Agents' })).toBeVisible();
}

async function createAgent(page: Page, name: string, listensTo = '') {
  await page
    .getByRole('button', { name: /^(New agent|Create an agent)$/ })
    .first()
    .click();
  const dialog = page.getByRole('dialog', { name: 'New agent' });
  await dialog.getByLabel('Name').fill(name);
  if (listensTo) await dialog.getByLabel('Listens to (optional)').fill(listensTo);
  await dialog.getByRole('button', { name: 'Create agent' }).click();
  await expect(page).toHaveURL(AGENT_URL, SLOW);
  await expect(page.getByRole('heading', { level: 1, name })).toBeVisible(SLOW);
  return page.url();
}

test.describe('Agents', () => {
  test.describe.configure({ mode: 'serial' });
  let account: Account;
  let agentUrl: string;
  const name = 'Housekeeping Coordinator';

  test.beforeAll(async ({ browser }) => {
    test.setTimeout(150_000);
    const page = await newPage(browser);
    account = await createAccount(page, 'agents');
    await connectProvider(page, account, 'Anthropic', `sk-ant-api03-e2e-${unique()}-4f2c`);
    await connectProvider(page, account, 'OpenAI', `sk-proj-e2e-${unique()}-7777`);
    await page.context().close();
  });

  test('create an agent, then a model switch persists across a reload (FR-42)', async ({
    browser,
  }) => {
    test.setTimeout(120_000);
    const page = await newPage(browser);
    await signIn(page, account.email);
    await openAgents(page, account);
    await expect(page.getByRole('heading', { name: 'No agents yet' })).toBeVisible();

    // New agent: models grouped by provider, the disconnected ones disabled.
    await page.getByRole('button', { name: 'New agent' }).click();
    const dialog = page.getByRole('dialog', { name: 'New agent' });
    await expect(dialog.getByLabel('Name')).toBeFocused();
    const model = dialog.getByRole('combobox', { name: 'Model' });
    await expect(model).toHaveText('claude-sonnet-5-5');
    await model.click();
    await expect(openAiOption(page, 'gpt-5-mini')).toBeEnabled();
    await expect(
      page
        .getByRole('group', { name: 'Google Gemini (not connected)' })
        .getByRole('option', { name: 'gemini-2.5-pro' }),
    ).toHaveAttribute('aria-disabled', 'true');
    await page.keyboard.press('Escape');

    // The first failure shows under its field.
    await dialog.getByLabel('Name').fill('ab');
    await dialog.getByRole('button', { name: 'Create agent' }).click();
    await expect(dialog.getByText('Name needs at least 3 characters.')).toBeVisible();
    await expect(dialog.getByLabel('Name')).toBeFocused();
    await dialog.getByLabel('Name').fill(name);
    await dialog.getByLabel('Listens to (optional)').fill('Guest Message');
    await dialog.getByRole('button', { name: 'Create agent' }).click();
    await expect(
      dialog.getByText('Listens to must be an event name like guest.message.received'),
    ).toBeVisible();
    await dialog.getByLabel('Listens to (optional)').fill('guest.message.received');
    await dialog.getByLabel('Daily budget (£)').fill('25');
    await dialog.getByRole('button', { name: 'Create agent' }).click();
    // The toast shows while the agent page loads (4.2 s); a cold `next dev` compile of that page
    // can outlast it, so it is checked before waiting for the navigation.
    await expect(page.getByText('Agent created', { exact: true })).toBeVisible(SLOW);
    await expect(page).toHaveURL(AGENT_URL, SLOW);
    agentUrl = new URL(page.url()).pathname;
    await expect(page.getByRole('heading', { level: 1, name })).toBeVisible();
    await expect(
      page.getByText('Anthropic · claude-sonnet-5-5 · £0.00 of £25.00 today'),
    ).toBeVisible();

    // It takes guest messages, so the Playground is the default tab (T3.10, agents-pages §2).
    await expect(page.getByRole('tab', { name: 'Playground' })).toHaveAttribute(
      'aria-selected',
      'true',
    );
    // Configuration: switch to OpenAI, save, reload.
    await page.getByRole('tab', { name: 'Configuration' }).click();
    const config = page.getByRole('tabpanel', { name: 'Configuration' });
    await expect(config.getByLabel('System prompt')).toHaveValue(
      `You are ${name}. No purpose written yet.`,
    );
    await config.getByRole('combobox', { name: 'Model' }).click();
    await openAiOption(page, 'gpt-5-mini').click();
    await config.getByLabel('Max tokens per call').fill('100');
    await config.getByRole('button', { name: 'Save changes' }).click();
    await expect(config.getByText('Max tokens must be between 256 and 32,000.')).toBeVisible();
    await config.getByLabel('Max tokens per call').fill('3000');
    await config.getByRole('button', { name: 'Save changes' }).click();
    await expect(page.getByText('Now running on gpt-5-mini. No flow changes needed.')).toBeVisible(
      SLOW,
    );

    await page.reload();
    await hydrated(page);
    await expect(page.getByText('OpenAI · gpt-5-mini · £0.00 of £25.00 today')).toBeVisible();
    const reloaded = page.getByRole('tabpanel', { name: 'Configuration' });
    await expect(reloaded.getByRole('combobox', { name: 'Model' })).toHaveText('gpt-5-mini');
    await expect(reloaded.getByLabel('Max tokens per call')).toHaveValue('3000');

    // The list card follows.
    await openAgents(page, account);
    const card = page.getByRole('listitem').filter({ hasText: name });
    await expect(card.getByText('OpenAI ·')).toBeVisible();
    await expect(card.getByText('guest.message.received')).toBeVisible();
    await expect(card.getByText('Active', { exact: true })).toBeVisible();

    // The ledger records the switch.
    await page.goto(`${account.base}/ledger`);
    await hydrated(page);
    await expect(
      page
        .getByText(`${name} configuration updated (model claude-sonnet-5-5 → gpt-5-mini)`)
        .first(),
    ).toBeVisible(SLOW);
    await page.context().close();
  });

  test('access, pause and activate, then delete with the typed name', async ({ browser }) => {
    test.setTimeout(120_000);
    const page = await newPage(browser);
    await signIn(page, account.email);
    await page.goto(agentUrl);
    await hydrated(page);

    // Listens to: add and remove events, then save the set.
    await page.getByRole('tab', { name: 'Access and knowledge' }).click();
    const access = page.getByRole('tabpanel', { name: 'Access and knowledge' });
    await expect(access.getByText('No contracts yet.')).toBeVisible();
    await expect(access.getByText('No knowledge sources.')).toBeVisible();
    await access.getByLabel('Event to listen to').fill('Not an event');
    await access.getByRole('button', { name: 'Add' }).click();
    await expect(
      access.getByText('Listens to must be an event name like guest.message.received'),
    ).toBeVisible();
    await access.getByLabel('Event to listen to').fill('ops.request.received');
    await access.getByRole('button', { name: 'Add' }).click();
    await access.getByRole('button', { name: 'Stop listening to guest.message.received' }).click();
    await access.getByRole('button', { name: 'Save access' }).click();
    await expect(page.getByText('Access saved', { exact: true })).toBeVisible(SLOW);
    await page.reload();
    await hydrated(page);
    await expect(page.getByRole('tab', { name: 'Access and knowledge' })).toHaveAttribute(
      'aria-selected',
      'true',
    );
    await expect(
      page.getByRole('list', { name: 'Events it listens to' }).getByRole('listitem'),
    ).toHaveText(['ops.request.received']);

    // Pause, with what it means; then activate.
    await page.getByRole('button', { name: 'Pause' }).click();
    const pause = page.getByRole('dialog', { name: `Pause ${name}?` });
    await expect(
      pause.getByText(
        'Flow steps that use this agent will fail and retry until it is active again.',
        {
          exact: false,
        },
      ),
    ).toBeVisible();
    await pause.getByRole('button', { name: 'Pause agent' }).click();
    await expect(page.getByText('Agent paused', { exact: true })).toBeVisible(SLOW);
    await expect(page.getByRole('alert').filter({ hasText: 'Paused' })).toBeVisible();
    await page.getByRole('button', { name: 'Activate' }).click();
    await page
      .getByRole('dialog', { name: `Activate ${name}?` })
      .getByRole('button', { name: 'Activate' })
      .click();
    await expect(page.getByText('Agent active', { exact: true })).toBeVisible(SLOW);

    // Delete: the name must be typed.
    await page.getByRole('button', { name: 'More agent actions' }).click();
    await page.getByRole('menuitem', { name: 'Delete agent' }).click();
    const remove = page.getByRole('dialog', { name: `Delete ${name}?` });
    await expect(
      remove.getByText('Past turns and ledger entries are kept for audit.'),
    ).toBeVisible();
    const confirm = remove.getByRole('button', { name: 'Delete agent' });
    await expect(confirm).toBeDisabled();
    await remove.getByLabel(`Type ${name} to confirm`).fill(name.toLowerCase());
    await expect(confirm).toBeDisabled();
    await remove.getByLabel(`Type ${name} to confirm`).fill(name);
    await confirm.click();
    await expect(page).toHaveURL(new RegExp(`${account.base}/agents$`), SLOW);
    await expect(page.getByText('Agent deleted', { exact: true })).toBeVisible();
    await expect(page.getByRole('heading', { name: 'No agents yet' })).toBeVisible();

    // The old address says so.
    await page.goto(agentUrl);
    await expect(page.getByRole('heading', { name: 'Agent not found' })).toBeVisible();
    await page.context().close();
  });

  test('a viewer sees agents without buttons', async ({ browser }) => {
    test.setTimeout(120_000);
    const owner = await newPage(browser);
    await signIn(owner, account.email);
    await openAgents(owner, account);
    await createAgent(owner, 'Night Desk');
    const nightDesk = new URL(owner.url()).pathname;
    await owner.context().close();

    const page = await newPage(browser);
    const viewer = await createAccount(page, 'agents-viewer');
    addMembership(account.slug, viewer.email, 'viewer');
    await openAgents(page, account);
    await expect(page.getByRole('link', { name: 'Night Desk' })).toBeVisible();
    await expect(page.getByRole('button', { name: 'New agent' })).toHaveCount(0);
    await page.goto(nightDesk);
    await hydrated(page);
    await expect(page.getByText('You have view-only access.')).toBeVisible();
    await expect(page.getByRole('button', { name: /^(Pause|Save changes)$/ })).toHaveCount(0);
    await expect(page.getByLabel('Name')).toBeDisabled();
    await page.context().close();
  });

  test('keyboard path and axe in light and dark at 1440 px and 360 px', async ({ browser }) => {
    test.setTimeout(180_000);
    const page = await newPage(browser);
    await signIn(page, account.email);
    await openAgents(page, account);

    // Keyboard only: open New agent, type, Escape returns focus to the button.
    const button = page.getByRole('button', { name: 'New agent' });
    await button.focus();
    await page.keyboard.press('Enter');
    const dialog = page.getByRole('dialog', { name: 'New agent' });
    await expect(dialog.getByLabel('Name')).toBeFocused();
    await page.keyboard.type('Keyboard Agent');
    await page.keyboard.press('Tab');
    await expect(dialog.getByRole('combobox', { name: 'Model' })).toBeFocused();
    await page.keyboard.press('Escape');
    await expect(dialog).toHaveCount(0);
    await expect(button).toBeFocused();
    // The card is one link; Enter opens the agent; tabs move with the arrow keys.
    const link = page.getByRole('link', { name: 'Night Desk' });
    await link.focus();
    await page.keyboard.press('Enter');
    await expect(page).toHaveURL(AGENT_URL, SLOW);
    await hydrated(page);
    await page.getByRole('tab', { name: 'Configuration' }).focus();
    await page.keyboard.press('ArrowRight');
    await expect(page.getByRole('tab', { name: 'Access and knowledge' })).toBeFocused();
    const agentPath = new URL(page.url()).pathname;

    for (const theme of ['Light', 'Dark'] as const) {
      await page.setViewportSize(DESKTOP);
      await setTheme(page, theme);
      for (const size of [DESKTOP, MOBILE]) {
        await page.setViewportSize(size);
        await openAgents(page, account);
        await expectNoAxeViolations(page);
        let width = await page.evaluate(() => document.documentElement.scrollWidth);
        expect(width).toBeLessThanOrEqual(size.width);
        await page.getByRole('button', { name: 'New agent' }).click();
        await expect(page.getByRole('dialog', { name: 'New agent' })).toBeVisible();
        await expect(page.getByRole('combobox', { name: 'Model' })).toBeVisible();
        await expectNoAxeViolations(page);
        await page.keyboard.press('Escape');

        for (const tab of ['config', 'access', 'activity']) {
          await page.goto(`${agentPath}?tab=${tab}`);
          await hydrated(page);
          await expect(page.getByRole('heading', { level: 1, name: 'Night Desk' })).toBeVisible();
          await expectNoAxeViolations(page);
          width = await page.evaluate(() => document.documentElement.scrollWidth);
          expect(width).toBeLessThanOrEqual(size.width);
        }
      }
    }
    await page.context().close();
  });
});
