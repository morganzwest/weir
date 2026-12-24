import { execFileSync } from 'node:child_process';
import { randomInt } from 'node:crypto';
import AxeBuilder from '@axe-core/playwright';
import { type Browser, expect, type Locator, type Page, test } from '@playwright/test';
import { linkFromEmail } from './mailpit';

// BUILD_PLAN T5.3: the flow builder's inspector (SPEC §6.3, prototype build-pages §3.5, D-150).
// Edits every step type through its form and checks the saved draft: trigger kinds with the
// contract schema preview and cron hint, the agent picker with provider status, the condition's
// upstream-only picker and decision hints, knowledge multi-select, CodeMirror, key/value rows,
// per-step retries and inline publish-schema errors; then axe in light and dark at 1440 and 360 px.
// Workspace rows are written into the database (the account is fresh). Needs the dev stack.

const PASSWORD = 'correct horse battery staple';
const SLOW = { timeout: 30_000 };
const DESKTOP = { width: 1440, height: 900 };
const MOBILE = { width: 360, height: 780 };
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

/** An agent, a high-risk contract with one required field and a knowledge source. */
function addWorkspaceRows(account: Account) {
  const ws = literal(account.workspaceId);
  const contract = typeId('ctr');
  const fields = [{ name: 'reservationId', type: 'string', required: true, description: '' }];
  const schema = {
    type: 'object',
    properties: { reservationId: { type: 'string' } },
    required: ['reservationId'],
    additionalProperties: false,
  };
  sql(
    [
      // The contract and its version reference each other (deferred key): one transaction.
      'begin;',
      `insert into agents (id, org_id, workspace_id, name, purpose, provider, model, system_prompt, temperature, max_tokens, daily_budget_pence) select ${literal(typeId('ag'))}, o.id, ${ws}, 'Concierge', 'Answers guests.', 'anthropic', 'claude-sonnet-5-5', 'Be helpful.', 0.3, 1024, 4000 ${orgOf(account)};`,
      `insert into contracts (id, org_id, workspace_id, name, current_version, risk, approval_policy) select ${literal(contract)}, o.id, ${ws}, 'guest.checkout.late_request', 1, 'high', 'always' ${orgOf(account)};`,
      `insert into contract_versions (contract_id, version, org_id, workspace_id, title, fields, json_schema, schema_hash, note) select ${literal(contract)}, 1, o.id, ${ws}, 'Late checkout', ${literal(JSON.stringify(fields))}::jsonb, ${literal(JSON.stringify(schema))}::jsonb, repeat('0', 64), 'First version' ${orgOf(account)};`,
      `insert into knowledge_sources (id, org_id, workspace_id, name) select ${literal(typeId('ks'))}, o.id, ${ws}, 'House rules' ${orgOf(account)};`,
      'commit;',
    ].join('\n'),
  );
}

const NODES: [string, string, Record<string, unknown>][] = [
  ['agent', 'Classify', { agentId: '', instruction: 'Decide.', decisions: ['yes', 'no'] }],
  ['condition', 'Approved?', { stepNodeId: '', field: 'decision', op: 'eq', value: '' }],
  ['record', 'Load booking', { connector: 'pms', op: 'get', object: 'reservation', key: 'k' }],
  ['http', 'Call partner', { method: 'POST', url: 'https://api.example.com/v1/' }],
  ['message', 'Tell guest', { channel: 'conversation', to: 'x', template: 'Hi' }],
  ['code', 'Transform', { source: 'export default async () => {\n  return { ok: true };\n}' }],
  ['knowledge', 'Look up rules', { sourceIds: [], query: '{{event.data.message}}', topK: 3 }],
  ['delay', 'Pause', { duration: '15m' }],
  ['wait', 'Await reply', { event: '', match: 'correlationId', timeout: '30m' }],
  ['approval', 'Manager review', { title: 'Needs review', role: 'approver', sla: '1h' }],
  ['emit', 'Announce', { event: '' }],
];

/** A draft with every step type in one chain after an event trigger. */
function addFlow(account: Account, name: string): string {
  const id = typeId('flw');
  const trigger = { kind: 'event', name: 'guest.message.received' };
  const nodes = [
    {
      id: 'n1',
      type: 'trigger',
      name: 'Event: guest.message.received',
      x: 400,
      y: 40,
      cfg: trigger,
    },
    ...NODES.map(([type, label, cfg], i) => ({
      id: `n${i + 2}`,
      type,
      name: label,
      x: 400,
      y: 180 + i * 140,
      cfg,
    })),
  ];
  const edges = nodes.slice(1).map((node, i) => {
    const from = nodes[i] as { id: string; type: string };
    const port = from.type === 'condition' ? 'true' : from.type === 'approval' ? 'approved' : 'out';
    return { id: `${from.id}-${node.id}-${port}`, from: from.id, to: node.id, port };
  });
  const draft = {
    schemaVersion: 1,
    trigger,
    settings: { retries: 3, timeoutMinutes: 30, concurrency: 20, idempotency: '' },
    nodes,
    edges,
  };
  sql(
    `insert into flows (id, org_id, workspace_id, name, draft, draft_hash) select ${literal(id)}, o.id, ${literal(account.workspaceId)}, ${literal(name)}, ${literal(JSON.stringify(draft))}::jsonb, repeat('0', 64) ${orgOf(account)};`,
  );
  return id;
}

function storedNodes(id: string): Record<string, { name: string; cfg: Record<string, unknown> }> {
  const json = sql(`select draft->'nodes' from flows where id = ${literal(id)};`);
  const nodes = JSON.parse(json) as { id: string; name: string; cfg: Record<string, unknown> }[];
  return Object.fromEntries(nodes.map((n) => [n.id, { name: n.name, cfg: n.cfg }]));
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

async function createAccount(page: Page): Promise<Account> {
  const email = `inspector-${unique()}@nqg.example`;
  await page.goto('/sign-up');
  await hydrated(page);
  await page.getByLabel('Full name').fill('Morgan West');
  await page.getByLabel('Work email').fill(email);
  await page.getByLabel('Password', { exact: true }).fill(PASSWORD);
  await page.getByRole('checkbox', { name: 'I agree to the' }).check();
  await page.getByRole('button', { name: 'Continue' }).click();
  await page.getByLabel('Organisation name').fill(`Inspector ${unique()}`);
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

async function openBuilder(page: Page, account: Account, id: string) {
  await page.goto(`${account.base}/flows/${id}`);
  await hydrated(page);
  await expect(
    page.getByRole('button', { name: 'Trigger: Event: guest.message.received' }),
  ).toBeVisible(SLOW);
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

async function choose(page: Page, inspector: Locator, label: string, option: string | RegExp) {
  await inspector.getByLabel(label, { exact: true }).click();
  await page.getByRole('option', { name: option, exact: true }).click();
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

test.describe('Flow inspector', () => {
  test.describe.configure({ mode: 'serial', timeout: 180_000 });
  let page: Page;
  let account: Account;

  test.beforeAll(async ({ browser }) => {
    test.setTimeout(180_000);
    page = await newPage(browser);
    account = await createAccount(page);
    addWorkspaceRows(account);
  });

  test.afterAll(async () => {
    await page?.context().close();
  });

  test('edits every step type and saves the draft', async () => {
    const id = addFlow(account, 'Every step');
    await openBuilder(page, account, id);

    // Trigger: contract with schema preview, schedule with cron hint, back to an event.
    let inspector = await select(page, 'Trigger: Event: guest.message.received');
    await choose(page, inspector, 'Starts when', 'A contract is called');
    await expect(inspector.getByText('High risk')).toBeVisible();
    await expect(inspector.getByText('Callable by people and API keys only.')).toBeVisible();
    const schema = inspector.getByRole('table', { name: 'guest.checkout.late_request schema' });
    await expect(schema.getByRole('cell', { name: 'reservationId (required)' })).toBeVisible();
    await expect(
      page.getByRole('button', { name: 'Trigger: Contract: guest.checkout.late_request' }),
    ).toBeVisible();
    await choose(page, inspector, 'Starts when', 'A schedule fires');
    await expect(inspector.getByText('Every day at 07:00')).toBeVisible();
    await inspector.getByLabel('Cron expression').fill('0 7 *');
    await expect(inspector.getByText('The cron expression needs 5 fields.')).toBeVisible();
    await choose(page, inspector, 'Starts when', 'An event is published');
    await inspector.getByLabel('Event name').fill('guest.message.received');

    // Agent: picker with provider status.
    inspector = await select(page, 'Agent step: Classify');
    await choose(page, inspector, 'Agent', 'Concierge · claude-sonnet-5-5');
    await expect(inspector.getByText('(provider not connected)')).toBeVisible();
    await expect(inspector.getByRole('link', { name: 'Open agent' })).toBeVisible();
    await inspector.getByLabel('Allowed decisions').fill('approve, decline');
    // Retries sit in the collapsed Advanced section until one is set.
    const advanced = inspector.getByRole('button', { name: /^Advanced/ });
    await expect(advanced).toHaveAttribute('aria-expanded', 'false');
    await advanced.click();
    await inspector.getByLabel('Retries for this step').fill('2');

    // Condition: only upstream steps, decision hints and the preview.
    inspector = await select(page, 'Condition: Approved?');
    await inspector.getByLabel('When the output of').click();
    await expect(page.getByRole('option')).toHaveText(['Classify']);
    await page.getByRole('option', { name: 'Classify' }).click();
    await expect(inspector.getByText('Possible values: approve, decline')).toBeVisible();
    await inspector.getByLabel('Value').fill('approve');
    await expect(inspector.getByText('steps["Classify"].decision == "approve"')).toBeVisible();

    // Record: create with a field row.
    inspector = await select(page, 'Record action: Load booking');
    await choose(page, inspector, 'Operation', 'Create');
    await inspector.getByRole('button', { name: 'Add field' }).click();
    await inspector.getByRole('textbox', { name: 'Field 1', exact: true }).fill('status');
    await inspector
      .getByRole('textbox', { name: 'Value 1', exact: true })
      .fill('{{event.data.status}}');

    // HTTP: inline publish error, then fixed.
    inspector = await select(page, 'HTTP request: Call partner');
    await inspector.getByLabel('URL').fill('http://partner.example/x');
    await expect(inspector.getByText('Use an https URL.')).toBeVisible();
    await inspector.getByLabel('URL').fill('https://partner.example/x');
    await expect(inspector.getByText('Use an https URL.')).toHaveCount(0);
    await choose(page, inspector, 'Method', 'PUT');

    inspector = await select(page, 'Send message: Tell guest');
    await choose(page, inspector, 'Channel', 'SMS');
    await inspector.getByLabel('Message').fill('Your room is ready.');

    // Code: CodeMirror with TypeScript highlighting.
    inspector = await select(page, 'Code (TypeScript): Transform');
    const editor = inspector.getByRole('textbox', { name: 'TypeScript' });
    await expect(editor.locator('.cm-line span').first()).toBeVisible();
    await editor.click();
    await page.keyboard.press('ControlOrMeta+End');
    await page.keyboard.type('\n// checked');

    inspector = await select(page, 'Knowledge lookup: Look up rules');
    await inspector.getByRole('checkbox', { name: 'House rules' }).check();
    await inspector.getByLabel('Chunks to return').fill('5');

    inspector = await select(page, 'Delay: Pause');
    await inspector.getByLabel('Wait for').fill('2h');

    inspector = await select(page, 'Await event: Await reply');
    await inspector.getByLabel('Event to wait for').fill('maintenance.dispatch.confirmed');
    await choose(page, inspector, 'Match on', 'data.reservationId');
    await choose(page, inspector, 'Time out after', '2 hours');

    inspector = await select(page, 'Human approval: Manager review');
    await inspector.getByLabel('Title in the inbox').fill('Late checkout for {{event.data.room}}');
    await choose(page, inspector, 'Who can decide', 'Admin');
    await choose(page, inspector, 'SLA', '4 hours');

    inspector = await select(page, 'Emit event: Announce');
    await inspector.getByLabel('Event name').fill('guest.reply.requested');
    await expect(inspector.getByText('Nothing listens to this event yet.')).toBeVisible();
    await inspector.getByLabel('Step name').fill('Announce reply');

    await page.keyboard.press('ControlOrMeta+s');
    await expect(page.getByText('Draft saved')).toBeVisible();
    const nodes = storedNodes(id);
    expect(nodes.n1?.cfg).toEqual({ kind: 'event', name: 'guest.message.received' });
    expect(nodes.n2?.cfg).toMatchObject({ decisions: ['approve', 'decline'], retries: 2 });
    expect(nodes.n2?.cfg.agentId).toMatch(/^ag_/);
    expect(nodes.n3?.cfg).toEqual({
      stepNodeId: 'n2',
      field: 'decision',
      op: 'eq',
      value: 'approve',
    });
    expect(nodes.n4?.cfg).toMatchObject({
      op: 'create',
      fields: { status: '{{event.data.status}}' },
    });
    expect(nodes.n5?.cfg).toMatchObject({ method: 'PUT', url: 'https://partner.example/x' });
    expect(nodes.n6?.cfg).toMatchObject({ channel: 'sms', template: 'Your room is ready.' });
    expect(nodes.n7?.cfg.source).toContain('// checked');
    expect(nodes.n8?.cfg).toMatchObject({ topK: 5 });
    expect(nodes.n8?.cfg.sourceIds).toHaveLength(1);
    expect(nodes.n9?.cfg).toEqual({ duration: '2h' });
    expect(nodes.n10?.cfg).toEqual({
      event: 'maintenance.dispatch.confirmed',
      match: 'data.reservationId',
      timeout: '2h',
    });
    expect(nodes.n11?.cfg).toEqual({
      title: 'Late checkout for {{event.data.room}}',
      role: 'admin',
      sla: '4h',
    });
    expect(nodes.n12).toEqual({ name: 'Announce reply', cfg: { event: 'guest.reply.requested' } });

    // Undo reaches the form: the step name and then the event go back.
    await page
      .locator('body')
      .click({ position: { x: 5, y: 5 } })
      .catch(() => undefined);
    inspector = await select(page, 'Emit event: Announce reply');
    await page.getByRole('button', { name: 'Undo' }).click();
    await expect(inspector.getByLabel('Step name')).toHaveValue('Announce');
  });

  test('passes axe in light and dark at desktop and mobile widths', async () => {
    const id = addFlow(account, 'Accessible inspector');
    for (const theme of ['Light', 'Dark'] as const) {
      await page.setViewportSize(DESKTOP);
      await openBuilder(page, account, id);
      await setTheme(page, theme);
      for (const name of ['Agent step: Classify', 'Code (TypeScript): Transform']) {
        await select(page, name);
        await expectNoAxeViolations(page);
      }
      const inspector = await select(page, 'Trigger: Event: guest.message.received');
      await choose(page, inspector, 'Starts when', 'A contract is called');
      await expectNoAxeViolations(page);

      await page.setViewportSize(MOBILE);
      await openBuilder(page, account, id);
      await select(page, 'Record action: Load booking');
      await expectNoAxeViolations(page);
      expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(
        MOBILE.width,
      );
    }
  });
});
