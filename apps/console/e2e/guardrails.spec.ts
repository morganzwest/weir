import { execFileSync } from 'node:child_process';
import { randomInt } from 'node:crypto';
import AxeBuilder from '@axe-core/playwright';
import { expect, type Page, test } from '@playwright/test';
import { linkFromEmail } from './mailpit';

// BUILD_PLAN T6.1: the Guardrails page (SPEC FR-100..104, prototype gov-pages §2, D-144). The owner
// saves policies (an out-of-range value is refused inline; "No changes to save"; the last change
// survives a reload), simulates a runaway loop that the gateway stops at the new hop limit (the
// intervention appears), turns loop detection off through the confirmation, and edits an agent's
// daily budget. Then the keyboard path and axe in light and dark at 1440 px and 360 px.

const PASSWORD = 'correct horse battery staple';
const SLOW = { timeout: 30_000 };
const OVERVIEW = /\/([a-z0-9-]+)\/(ws_[0-9a-z]{26})\/overview$/;
const CONTAINER = process.env.WEB_E2E_PG_CONTAINER ?? 'weir-dev-postgres-1';
const DATABASE = process.env.POSTGRES_DB ?? 'weir';
const TYPEID = '0123456789abcdefghjkmnpqrstvwxyz';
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

async function createAccount(page: Page) {
  const email = `guardrails-${unique()}@nqg.example`;
  await page.goto('/sign-up');
  await hydrated(page);
  await page.getByLabel('Full name').fill('Morgan West');
  await page.getByLabel('Work email').fill(email);
  await page.getByLabel('Password', { exact: true }).fill(PASSWORD);
  await page.getByRole('checkbox', { name: 'I agree to the' }).check();
  await page.getByRole('button', { name: 'Continue' }).click();
  await page.getByLabel('Organisation name').fill(`Guardrails ${unique()}`);
  await page.getByRole('button', { name: 'Continue' }).click();
  await page.getByRole('button', { name: 'Continue' }).click();
  await page.getByRole('button', { name: 'Create organisation' }).click();
  await expect(page.getByRole('heading', { name: 'Check your email' })).toBeVisible(SLOW);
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
  return { slug, ws, base: `/${slug}/${ws}` };
}

/** An agent written straight into the E2E database (no provider needs connecting). */
function addAgent(slug: string, ws: string, name: string) {
  let id = 'ag_0';
  for (let i = 0; i < 25; i += 1) id += TYPEID[randomInt(TYPEID.length)];
  const literal = (value: string) => `'${value.replaceAll("'", "''")}'`;
  execFileSync(
    'docker',
    ['exec', '-i', CONTAINER, 'psql', '-U', 'postgres', '-d', DATABASE, '-v', 'ON_ERROR_STOP=1'],
    {
      input: `insert into agents (id, org_id, workspace_id, name, purpose, provider, model, system_prompt, temperature, max_tokens, daily_budget_pence) select ${literal(id)}, o.id, ${literal(ws)}, ${literal(name)}, 'Answers guests.', 'anthropic', 'claude-sonnet-5-5', 'Be helpful.', 0.3, 1024, 4000 from organisations o where o.slug = ${literal(slug)};`,
      encoding: 'utf8',
    },
  );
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

test('owner saves policies, stops a runaway loop and edits a budget', async ({ page }) => {
  test.setTimeout(180_000);
  const account = await createAccount(page);
  addAgent(account.slug, account.ws, 'Guest Experience');
  await page.goto(`${account.base}/guardrails`);
  await hydrated(page);
  await expect(page.getByRole('heading', { name: 'Guardrails', level: 1 })).toBeVisible();
  await expect(page.getByText('Nothing blocked yet.')).toBeVisible();

  const form = page.getByRole('form', { name: 'Policies' });
  const maxHops = form.getByLabel('Max hops per chain');
  await expect(maxHops).toHaveValue('8');

  // Validation, inline and focused.
  await maxHops.fill('51');
  await form.getByRole('button', { name: 'Save policies' }).click();
  await expect(form.getByText('Max hops must be 2 to 50.')).toBeVisible();
  await expect(maxHops).toBeFocused();

  // Save: one setting changed; saving again changes nothing.
  await maxHops.fill('3');
  await form.getByLabel('Events per minute per source').fill('120');
  await form.getByRole('button', { name: 'Save policies' }).click();
  await expect(page.getByText('Policies saved')).toBeVisible();
  await expect(page.getByText('2 settings changed. Enforced from the next event.')).toBeVisible();
  await form.getByRole('button', { name: 'Save policies' }).click();
  await expect(page.getByText('No changes to save')).toBeVisible();

  await page.reload();
  await hydrated(page);
  await expect(
    page.getByRole('form', { name: 'Policies' }).getByLabel('Max hops per chain'),
  ).toHaveValue('3');
  await expect(page.getByText(/Last changed by Morgan West, just now/)).toBeVisible();

  // Simulate a runaway loop: the gateway blocks hop 4 of 3.
  await page.getByRole('button', { name: 'Simulate a runaway loop' }).click();
  await expect(page.getByText('Loop stopped by the gateway')).toBeVisible(SLOW);
  await expect(
    page.getByText('Hop limit exceeded (4 of 3): possible loop between flows or agents').first(),
  ).toBeVisible();
  const interventions = page.getByRole('list', { name: 'Recent interventions' });
  await expect(interventions.getByText('loop.test.ping')).toBeVisible(SLOW);
  await expect(page.getByText('1 in the last 24 hours')).toBeVisible();

  // Turning loop detection off needs the confirmation.
  const policies = page.getByRole('form', { name: 'Policies' });
  await policies.getByRole('switch', { name: 'Loop detection' }).click();
  await policies.getByRole('button', { name: 'Save policies' }).click();
  const confirm = page.getByRole('dialog', { name: 'Turn off loop detection?' });
  await expect(confirm).toBeVisible();
  await confirm.getByRole('button', { name: 'Turn off' }).click();
  await expect(page.getByText('1 setting changed. Enforced from the next event.')).toBeVisible();
  await expect(policies.getByRole('switch', { name: 'Loop detection' })).not.toBeChecked();

  // Agent budget: inline edit.
  await page.getByRole('button', { name: 'Edit budget for Guest Experience' }).click();
  const dialog = page.getByRole('dialog', { name: 'Daily budget for Guest Experience' });
  await dialog.getByLabel('Budget (£ per day)').fill('0.5');
  await dialog.getByRole('button', { name: 'Save' }).click();
  await expect(dialog.getByText('Budget must be at least £1.')).toBeVisible();
  await dialog.getByLabel('Budget (£ per day)').fill('55');
  await dialog.getByRole('button', { name: 'Save' }).click();
  await expect(page.getByText('Budget updated')).toBeVisible();
  await expect(
    page.getByRole('button', { name: 'Edit budget for Guest Experience' }),
  ).toContainText('£55.00');

  // Keyboard: Escape closes the budget dialog and returns focus to its button.
  const budget = page.getByRole('button', { name: 'Edit budget for Guest Experience' });
  await budget.focus();
  await page.keyboard.press('Enter');
  await expect(page.getByRole('dialog')).toBeVisible();
  await page.keyboard.press('Escape');
  await expect(page.getByRole('dialog')).toHaveCount(0);
  await expect(budget).toBeFocused();

  // Axe in light and dark at 1440 px and 360 px.
  for (const theme of ['Light', 'Dark'] as const) {
    await page.setViewportSize({ width: 1440, height: 900 });
    await setTheme(page, theme);
    await expectNoAxeViolations(page);
    await page.setViewportSize({ width: 360, height: 780 });
    await expect(page.getByRole('heading', { name: 'Guardrails', level: 1 })).toBeVisible();
    const overflow = await page.evaluate(
      () => document.documentElement.scrollWidth - document.documentElement.clientWidth,
    );
    expect(overflow).toBeLessThanOrEqual(0);
    await expectNoAxeViolations(page);
  }
});
