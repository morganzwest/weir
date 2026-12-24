import { execFileSync } from 'node:child_process';
import { randomInt } from 'node:crypto';
import AxeBuilder from '@axe-core/playwright';
import { type Browser, expect, type Locator, type Page, test } from '@playwright/test';
import { linkFromEmail } from './mailpit';

// T5.3 / T5.4 value picker (D-153): a number setting (emit data mapped to a contract's number
// field) opens the picker; the agent's non-number outputs are listed after the fitting one and
// cannot be picked; picking stores the unchanged template; deleting the agent breaks the value,
// which the inspector, the toast and publish all report. axe runs with the picker open.
// Workspace rows are written into the database (the account is fresh). Needs the dev stack.

const PASSWORD = 'correct horse battery staple';
const SLOW = { timeout: 30_000 };
const DESKTOP = { width: 1440, height: 900 };
const OVERVIEW = /\/([a-z0-9-]+)\/(ws_[0-9a-z]{26})\/overview$/;
const CONTAINER = process.env.WEB_E2E_PG_CONTAINER ?? 'weir-dev-postgres-1';
const DATABASE = process.env.POSTGRES_DB ?? 'weir';
const TYPEID_ALPHABET = '0123456789abcdefghjkmnpqrstvwxyz';
const unique = () => `${Date.now().toString(36)}${Math.random().toString(36).slice(2, 6)}`;
const octet = () => Math.floor(Math.random() * 254) + 1;

interface Account {
  slug: string;
  workspaceId: string;
  base: string;
}

function sql(query: string): string {
  return execFileSync(
    'docker',
    [
      'exec',
      '-i',
      CONTAINER,
      'psql',
      '-U',
      'postgres',
      '-d',
      DATABASE,
      '-v',
      'ON_ERROR_STOP=1',
      '-At',
    ],
    { input: query, encoding: 'utf8' },
  ).trim();
}

const literal = (value: string) => `'${value.replaceAll("'", "''")}'`;

function typeId(prefix: string): string {
  let suffix = '0';
  for (let i = 0; i < 25; i += 1) suffix += TYPEID_ALPHABET[randomInt(TYPEID_ALPHABET.length)];
  return `${prefix}_${suffix}`;
}

const orgOf = (account: Account) => `from organisations o where o.slug = ${literal(account.slug)}`;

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

async function createAccount(page: Page): Promise<Account> {
  const email = `picker-${unique()}@nqg.example`;
  await page.goto('/sign-up');
  await hydrated(page);
  await page.getByLabel('Full name').fill('Morgan West');
  await page.getByLabel('Work email').fill(email);
  await page.getByLabel('Password', { exact: true }).fill(PASSWORD);
  await page.getByRole('checkbox', { name: 'I agree to the' }).check();
  await page.getByRole('button', { name: 'Continue' }).click();
  await page.getByLabel('Organisation name').fill(`Picker ${unique()}`);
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
  const [, slug = '', workspaceId = ''] = OVERVIEW.exec(new URL(page.url()).pathname) ?? [];
  return { slug, workspaceId, base: `/${slug}/${workspaceId}` };
}

const inspectorOf = (page: Page) => page.getByRole('complementary', { name: 'Inspector' });

/** Selects a step from the keyboard (it may be off screen on the canvas). */
async function select(page: Page, name: string): Promise<Locator> {
  const node = page.getByRole('button', { name, exact: true });
  await node.focus();
  await page.keyboard.press('Enter');
  await expect(node).toHaveAttribute('aria-pressed', 'true');
  return inspectorOf(page);
}

async function expectNoAxeViolations(page: Page) {
  const { violations } = await new AxeBuilder({ page }).analyze();
  expect(
    violations.map((v) => ({ rule: v.id, targets: v.nodes.map((n) => n.target.join(' ')) })),
  ).toEqual([]);
}

/** An agent and two low-risk contracts: the trigger's and the one the flow emits. */
function addWorkspaceRows(account: Account): { agent: string; trigger: string } {
  const ws = literal(account.workspaceId);
  const agent = typeId('ag');
  const trigger = typeId('ctr');
  const paid = typeId('ctr');
  const contract = (id: string, name: string, fields: { name: string; type: string }[]) => {
    const full = fields.map((f) => ({ ...f, required: true, description: '' }));
    const schema = {
      type: 'object',
      properties: Object.fromEntries(fields.map((f) => [f.name, { type: f.type }])),
      required: fields.map((f) => f.name),
      additionalProperties: false,
    };
    return [
      `insert into contracts (id, org_id, workspace_id, name, current_version, risk, approval_policy) select ${literal(id)}, o.id, ${ws}, ${literal(name)}, 1, 'low', 'never' ${orgOf(account)};`,
      `insert into contract_versions (contract_id, version, org_id, workspace_id, title, fields, json_schema, schema_hash, note) select ${literal(id)}, 1, o.id, ${ws}, ${literal(name)}, ${literal(JSON.stringify(full))}::jsonb, ${literal(JSON.stringify(schema))}::jsonb, repeat('0', 64), 'First version' ${orgOf(account)};`,
    ];
  };
  sql(
    [
      'begin;',
      `insert into agents (id, org_id, workspace_id, name, purpose, provider, model, system_prompt, temperature, max_tokens, daily_budget_pence) select ${literal(agent)}, o.id, ${ws}, 'Refunds', 'Decides refunds.', 'anthropic', 'claude-sonnet-5-5', 'Be fair.', 0.3, 1024, 4000 ${orgOf(account)};`,
      ...contract(trigger, 'billing.refund.request', [
        { name: 'reservationId', type: 'string' },
        { name: 'amount', type: 'number' },
      ]),
      ...contract(paid, 'billing.refund.paid', [{ name: 'amount', type: 'number' }]),
      'commit;',
    ].join('\n'),
  );
  return { agent, trigger };
}

/** Contract trigger, then "Refund agent" (with a number output), then "Pay refund" (emit). */
function addFlow(account: Account, refs: { agent: string; trigger: string }): string {
  const id = typeId('flw');
  const trigger = { kind: 'contract', name: 'billing.refund.request', contractId: refs.trigger };
  const nodes = [
    {
      id: 'n1',
      type: 'trigger',
      name: 'Contract: billing.refund.request',
      x: 400,
      y: 40,
      cfg: trigger,
    },
    {
      id: 'n2',
      type: 'agent',
      name: 'Refund agent',
      x: 400,
      y: 180,
      cfg: {
        agentId: refs.agent,
        instruction: 'Decide the refund.',
        decisions: ['approve', 'decline'],
        outputSchema: { type: 'object', properties: { amount: { type: 'number' } } },
      },
    },
    {
      id: 'n3',
      type: 'emit',
      name: 'Pay refund',
      x: 400,
      y: 320,
      cfg: { event: 'billing.refund.paid', data: { amount: '' } },
    },
  ];
  const edges = [
    { id: 'n1-n2-out', from: 'n1', to: 'n2', port: 'out' },
    { id: 'n2-n3-out', from: 'n2', to: 'n3', port: 'out' },
  ];
  const draft = {
    schemaVersion: 1,
    trigger,
    settings: { retries: 3, timeoutMinutes: 30, concurrency: 20, idempotency: '' },
    nodes,
    edges,
  };
  sql(
    `insert into flows (id, org_id, workspace_id, name, draft, draft_hash) select ${literal(id)}, o.id, ${literal(account.workspaceId)}, 'Refunds', ${literal(JSON.stringify(draft))}::jsonb, repeat('0', 64) ${orgOf(account)};`,
  );
  return id;
}

function storedCfg(id: string, nodeId: string): Record<string, unknown> {
  const json = sql(
    `select n from flows f, jsonb_array_elements(f.draft->'nodes') n where f.id = ${literal(id)} and n->>'id' = ${literal(nodeId)};`,
  );
  return (JSON.parse(json) as { cfg: Record<string, unknown> }).cfg;
}

test.describe('Value picker', () => {
  test.describe.configure({ mode: 'serial', timeout: 180_000 });
  test.use({ actionTimeout: 15_000 });
  let page: Page;
  let account: Account;
  let refs: { agent: string; trigger: string };

  test.beforeAll(async ({ browser }) => {
    test.setTimeout(180_000);
    page = await newPage(browser);
    account = await createAccount(page);
    refs = addWorkspaceRows(account);
  });

  test.afterAll(async () => {
    await page?.context().close();
  });

  test('picks a fitting value, then reports it missing when its step is deleted', async () => {
    const id = addFlow(account, refs);
    await page.goto(`${account.base}/flows/${id}`);
    await hydrated(page);
    await expect(page.getByRole('button', { name: 'Emit event: Pay refund' })).toBeVisible(SLOW);

    let inspector = await select(page, 'Emit event: Pay refund');
    const value = inspector.getByRole('textbox', { name: 'Value 1', exact: true });
    await value.click();
    const picker = page.getByRole('dialog', { name: 'Choose a value for amount' });
    await expect(picker).toBeVisible();
    await expect(picker.getByText('for amount')).toBeVisible();
    await expect(picker.getByRole('searchbox', { name: 'Search all values' })).toBeFocused();
    await expect(picker.getByText('Steps after Pay refund aren’t available here.')).toBeVisible();
    await expect(picker.getByRole('region', { name: 'Earlier steps' })).toContainText('1 number');
    await expectNoAxeViolations(page);

    // Keyboard: down to the first source, Escape closes and returns to the field.
    await page.keyboard.press('ArrowDown');
    await page.keyboard.press('Escape');
    await expect(picker).toHaveCount(0);
    await expect(value).toBeFocused();

    await value.click();
    await expect(picker).toBeVisible();
    await picker.getByRole('button', { name: /^Refund agent/ }).click();
    const fits = picker.getByRole('region', { name: 'Fits amount' });
    const other = picker.getByRole('region', { name: 'Other fields' });
    const amount = fits.getByRole('button', { name: /Amount/ });
    await expect(amount).toBeEnabled();
    for (const name of ['Decision', 'Reason', 'Reply text']) {
      const row = other.getByRole('button', { name: new RegExp(`^${name}`) });
      await expect(row).toBeDisabled();
      await expect(row).toHaveAttribute('aria-disabled', 'true');
    }
    await expect(other.getByRole('button', { name: /^Decision/ })).toContainText(
      "Choice can't go into a number field",
    );
    const fitsBox = await fits.boundingBox();
    const otherBox = await other.boundingBox();
    expect(fitsBox && otherBox && fitsBox.y < otherBox.y).toBe(true);
    await expectNoAxeViolations(page);
    // Backspace goes back to the sources.
    await amount.focus();
    await page.keyboard.press('Backspace');
    await expect(picker.getByRole('region', { name: 'Earlier steps' })).toBeVisible();
    await picker.getByRole('button', { name: /^Refund agent/ }).click();
    await picker
      .getByRole('region', { name: 'Fits amount' })
      .getByRole('button', { name: /Amount/ })
      .click();
    await expect(picker).toHaveCount(0);
    await expect(value).toHaveText('Refund agent › Amount');

    await page.keyboard.press('ControlOrMeta+s');
    await expect(page.getByText('Draft saved')).toBeVisible(SLOW);
    expect(storedCfg(id, 'n3').data).toEqual({ amount: '{{ steps["Refund agent"].amount }}' });

    // Delete the agent: the toast names the damage and leads to it.
    inspector = await select(page, 'Agent step: Refund agent');
    await inspector.getByRole('button', { name: 'Delete step' }).click();
    await expect(page.getByText('Step deleted: Refund agent')).toBeVisible();
    await expect(page.getByText('1 value in Pay refund used its output.')).toBeVisible();
    await page.getByRole('button', { name: 'Show affected' }).click();
    await expect(page.getByRole('button', { name: 'Emit event: Pay refund' })).toHaveAttribute(
      'aria-pressed',
      'true',
    );
    inspector = inspectorOf(page);
    await expect(
      inspector.getByText(
        '1 value is missing. It came from Refund agent, which was deleted. Pick another value or undo the delete.',
      ),
    ).toBeVisible();
    await expect(
      inspector.getByRole('button', { name: 'Replace Refund agent › Amount' }),
    ).toBeVisible();

    // Publish is blocked with the new error.
    await expect(page.getByRole('button', { name: /^\d+ issues?$/ })).toBeVisible(SLOW);
    await page.getByRole('button', { name: 'Publish', exact: true }).click();
    const fix = page.getByRole('dialog', { name: 'Fix errors before publishing' });
    await expect(fix).toContainText('there is no step named “Refund agent”');
  });
});
