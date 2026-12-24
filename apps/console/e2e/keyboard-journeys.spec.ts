import { randomInt } from 'node:crypto';
import { type Browser, expect, type Locator, type Page, test } from '@playwright/test';
import { freshTotp } from '../e2e-gate/gate';
import { linkFromEmail } from './mailpit';
import {
  DESKTOP,
  forwardedFor,
  hydrated,
  parkRuns,
  SLOW,
  type SweepTenant,
  sql,
  sweepTenant,
} from './sweep-tenant';

// BUILD_PLAN T8.6: keyboard-only walkthrough of the release-gate journeys (SPEC §12 item 1,
// e2e-gate/01..04) and the flow canvas (FR-62, D-157), on the E2E stack with the populated sweep
// tenant. Every control is reached with Tab (never clicked or focused by the test), menus and tabs
// are driven with the arrow keys, Enter, Space, Escape and Shift+F10, and each control reached
// shows a visible focus indicator. Typing a URL or opening the email link stands in for the
// address bar. The engine side of each journey (contract call, policy decision, resumption,
// ledger) is the gate's job; this proves a keyboard user can do every step a person does.

const PASSWORD = 'correct horse battery staple';
// Sign-in and set-up answers wait on `next dev` under a full parallel run.
const SIGN_IN = { timeout: 60_000 };
const unique = () => `${Date.now().toString(36)}${Math.random().toString(36).slice(2, 6)}`;
const TYPEID_ALPHABET = '0123456789abcdefghjkmnpqrstvwxyz';
const literal = (value: string) => `'${value.replaceAll("'", "''")}'`;

async function isFocused(target: Locator): Promise<boolean> {
  return target
    .evaluate((element) => element === document.activeElement, undefined, { timeout: 1000 })
    .catch(() => false);
}

/** The focused element draws a visible indicator (outline or ring). */
async function expectFocusVisible(page: Page) {
  const indicator = await page.evaluate(() => {
    const element = document.activeElement;
    if (!element || element === document.body) return 'nothing focused';
    // A connection on the canvas is an SVG group: its line thickens instead (flow-edge.tsx).
    const line =
      element instanceof SVGElement ? element.querySelector('.react-flow__edge-path') : null;
    if (line) {
      const width = Number.parseFloat(getComputedStyle(line).strokeWidth);
      return width >= 3 ? 'visible' : `connection line only ${width} px when focused`;
    }
    const style = getComputedStyle(element);
    const outline = style.outlineStyle !== 'none' && Number.parseFloat(style.outlineWidth) > 0;
    const ring = style.boxShadow !== 'none' && style.boxShadow !== '';
    return outline || ring ? 'visible' : `no indicator on ${element.outerHTML.slice(0, 120)}`;
  });
  expect(indicator).toBe('visible');
}

/** Presses Tab (or Shift+Tab) until `target` has focus; fails if it is not reachable. */
async function tabTo(page: Page, target: Locator, options: { back?: boolean; max?: number } = {}) {
  const max = options.max ?? 80;
  for (let i = 0; i < max; i += 1) {
    if (await isFocused(target)) break;
    await page.keyboard.press(options.back ? 'Shift+Tab' : 'Tab');
  }
  await expect(target).toBeFocused({ timeout: 1000 });
  await expectFocusVisible(page);
}

/** Presses `key` (ArrowDown by default) until `target` has focus, inside a menu or list. */
async function arrowTo(page: Page, target: Locator, key = 'ArrowDown', max = 20) {
  for (let i = 0; i < max; i += 1) {
    if (await isFocused(target)) break;
    await page.keyboard.press(key);
  }
  await expect(target).toBeFocused({ timeout: 1000 });
}

async function newPage(browser: Browser, tenant?: SweepTenant): Promise<Page> {
  const context = await browser.newContext({
    viewport: DESKTOP,
    reducedMotion: 'reduce',
    extraHTTPHeaders: forwardedFor(),
    ...(tenant ? { storageState: tenant.storageState } : {}),
  });
  return context.newPage();
}

async function open(page: Page, path: string, heading: string | RegExp) {
  await page.goto(path);
  await expect(page.getByRole('heading', { level: 1, name: heading })).toBeVisible(SLOW);
  await hydrated(page);
}

/** Signs in with the keyboard only; leaves the page wherever the sign-in goes next. */
async function keyboardSignIn(page: Page, email: string, password: string) {
  await page.goto('/sign-in');
  await hydrated(page);
  await tabTo(page, page.getByLabel('Work email'));
  await page.keyboard.type(email);
  await tabTo(page, page.getByLabel('Password', { exact: true }));
  await page.keyboard.type(password);
  await page.keyboard.press('Enter');
}

/** A draft flow with an event trigger only, as the New flow dialog writes it. */
function addFlow(tenant: SweepTenant, name: string): string {
  let suffix = '0';
  for (let i = 0; i < 25; i += 1) suffix += TYPEID_ALPHABET[randomInt(TYPEID_ALPHABET.length)];
  const id = `flw_${suffix}`;
  const draft = {
    schemaVersion: 1,
    trigger: { kind: 'event', name: 'guest.message.received' },
    settings: { retries: 3, timeoutMinutes: 30, concurrency: 20, idempotency: '' },
    nodes: [
      {
        id: 'n1',
        type: 'trigger',
        name: 'Event: guest.message.received',
        x: 400,
        y: 40,
        cfg: { kind: 'event', name: 'guest.message.received' },
      },
    ],
    edges: [],
  };
  sql(
    `insert into flows (id, org_id, workspace_id, name, draft, draft_hash) select ${literal(id)}, org_id, id, ${literal(name)}, ${literal(JSON.stringify(draft))}::jsonb, repeat('0', 64) from workspaces where id = ${literal(tenant.ws)};`,
  );
  return id;
}

test.describe('keyboard-only walkthrough of the release-gate journeys', () => {
  test.describe.configure({ timeout: 240_000 });

  let tenant: SweepTenant;

  test.beforeAll(async ({ browser }) => {
    test.setTimeout(600_000);
    tenant = await sweepTenant(browser);
  });

  test('journey 1: sign up, set up two-factor, sign out and back in with a code', async ({
    browser,
  }) => {
    const page = await newPage(browser);
    const email = `keyboard-${unique()}@nqg.example`;
    await page.goto('/sign-up');
    await hydrated(page);
    await tabTo(page, page.getByLabel('Full name'));
    await page.keyboard.type('Riley Keys');
    await tabTo(page, page.getByLabel('Work email'));
    await page.keyboard.type(email);
    await tabTo(page, page.getByLabel('Password', { exact: true }));
    await page.keyboard.type(PASSWORD);
    const terms = page.getByRole('checkbox', { name: 'I agree to the' });
    await tabTo(page, terms);
    await page.keyboard.press('Space');
    await expect(terms).toBeChecked();
    await tabTo(page, page.getByRole('button', { name: 'Continue' }));
    await page.keyboard.press('Enter');
    await tabTo(page, page.getByLabel('Organisation name'));
    await page.keyboard.type(`Keyboard ${unique()}`);
    await page.keyboard.press('Enter');
    const next = page.getByRole('button', { name: 'Continue' });
    await expect(next).toBeVisible();
    await tabTo(page, next);
    await page.keyboard.press('Enter');
    await tabTo(page, page.getByRole('button', { name: 'Create organisation' }));
    await page.keyboard.press('Enter');
    await expect(page.getByRole('heading', { name: 'Check your email' })).toBeVisible(SLOW);
    const link = await linkFromEmail(email, 'Confirm your email');
    await page.goto(link.pathname + link.search);
    await expect(page.getByRole('heading', { name: 'Email verified' })).toBeVisible(SLOW);

    await keyboardSignIn(page, email, PASSWORD);
    await expect(page).toHaveURL(/\/overview$/, SIGN_IN);

    // Two-factor set-up: password, the key, the first code, recovery codes.
    await open(page, '/two-factor/setup', 'Set up two-factor authentication');
    await tabTo(page, page.getByLabel('Password', { exact: true }));
    await page.keyboard.type(PASSWORD);
    await page.keyboard.press('Enter');
    const keyText = page.getByTestId('two-factor-setup-key');
    await expect(keyText).toBeVisible(SLOW);
    const key = ((await keyText.textContent()) ?? '').replace(/\s+/g, '');
    const enrolCode = await freshTotp(page, key);
    await tabTo(page, page.getByRole('textbox', { name: 'Digit 1' }));
    await page.keyboard.type(enrolCode);
    await expect(page.getByRole('heading', { name: 'Save your recovery codes' })).toBeVisible(SLOW);
    const saved = page.getByRole('checkbox', { name: 'I’ve saved these codes' });
    await tabTo(page, saved);
    await page.keyboard.press('Space');
    await tabTo(page, page.getByRole('button', { name: 'Continue' }));
    await page.keyboard.press('Enter');
    await expect(page).toHaveURL(/\/overview$/, SIGN_IN);
    await hydrated(page);

    // Sign out from the account menu.
    await tabTo(page, page.getByRole('button', { name: 'Account menu' }));
    await page.keyboard.press('Enter');
    await arrowTo(page, page.getByRole('menuitem', { name: 'Sign out' }));
    await page.keyboard.press('Enter');
    const confirm = page.getByRole('button', { name: 'Sign out' });
    await expect(confirm).toBeVisible(SLOW);
    await hydrated(page);
    await tabTo(page, confirm);
    await page.keyboard.press('Enter');
    await expect(page).toHaveURL(/\/sign-in/, SLOW);

    // Back in: the password, then the authenticator code.
    await keyboardSignIn(page, email, PASSWORD);
    await expect(page).toHaveURL(/\/two-factor$/, SIGN_IN);
    await hydrated(page);
    await tabTo(page, page.getByRole('textbox', { name: 'Digit 1' }));
    await page.keyboard.type(await freshTotp(page, key, enrolCode));
    await expect(page).toHaveURL(/\/overview$/, SIGN_IN);
    await page.context().close();
  });

  test('journey 2: Playground conversation, then approve in the inbox', async ({ browser }) => {
    const page = await newPage(browser, tenant);
    await open(page, `${tenant.base}/agents/${tenant.agentId}`, 'Guest Experience');
    const guest = page.getByRole('combobox', { name: 'Guest' });
    await tabTo(page, guest);
    await page.keyboard.press('Enter');
    await expect(page.getByRole('listbox')).toBeVisible();
    await page.keyboard.press('ArrowDown');
    await page.keyboard.press('Enter');
    await expect(page.getByRole('listbox')).toHaveCount(0);
    const message = page.getByLabel('Message', { exact: true });
    await tabTo(page, message);
    await page.keyboard.type('Can we check in early at 10:30?');
    await page.keyboard.press('Enter');
    const log = page.getByTestId('playground-log');
    await expect(log.locator('[data-kind="user"]')).toHaveCount(1, SLOW);
    await expect(log.locator('[data-kind="bot"]').first()).toBeVisible({ timeout: 60_000 });

    const [{ approvalId } = { approvalId: '' }] = parkRuns(tenant, 1);
    await open(page, `${tenant.base}/approvals`, 'Approvals');
    const card = page.locator(`[data-approval-id="${approvalId}"]`);
    await tabTo(page, card);
    await page.keyboard.press('Enter');
    await expect(card).toHaveAttribute('aria-pressed', 'true');
    const detail = page.locator(`[data-approval-detail="${approvalId}"]`);
    await tabTo(page, detail.getByLabel(/^Comment/));
    await page.keyboard.type('Housekeeping can turn it round by then.');
    await tabTo(page, detail.getByRole('button', { name: 'Approve' }));
    await page.keyboard.press('Enter');
    await expect(page.locator('[data-sonner-toast]').filter({ hasText: 'Approved' })).toBeVisible(
      SLOW,
    );
    await page.context().close();
  });

  test('journey 3: from Runs to a run, its steps and the agent reasoning', async ({ browser }) => {
    const page = await newPage(browser, tenant);
    await open(page, `${tenant.base}/runs`, 'Runs');
    await tabTo(page, page.locator(`a[href$="/runs/${tenant.runId}"]`).first());
    await page.keyboard.press('Enter');
    await expect(page).toHaveURL(new RegExp(`/runs/${tenant.runId}`), SLOW);
    await hydrated(page);
    const agentStep = page.getByRole('button', { name: /Apply early check-in policy/ }).first();
    await tabTo(page, agentStep);
    await page.keyboard.press('Enter');
    const tabs = page.getByRole('tablist', { name: 'Step details' });
    await expect(tabs).toBeVisible(SLOW);
    const first = tabs.getByRole('tab').first();
    await tabTo(page, first);
    await page.keyboard.press('ArrowRight');
    await expect(tabs.getByRole('tab').nth(1)).toBeFocused();
    await expect(tabs.getByRole('tab').nth(1)).toHaveAttribute('aria-selected', 'true');
    await page.context().close();
  });

  test('journey 4: reject in the inbox, with the comment the rule asks for', async ({
    browser,
  }) => {
    const page = await newPage(browser, tenant);
    const [{ approvalId } = { approvalId: '' }] = parkRuns(tenant, 1);
    await open(page, `${tenant.base}/approvals`, 'Approvals');
    const card = page.locator(`[data-approval-id="${approvalId}"]`);
    await tabTo(page, card);
    await page.keyboard.press('Enter');
    await expect(card).toHaveAttribute('aria-pressed', 'true');
    const detail = page.locator(`[data-approval-detail="${approvalId}"]`);
    await tabTo(page, detail.getByLabel(/^Comment/));
    await page.keyboard.type('No room is free before noon.');
    await tabTo(page, detail.getByRole('button', { name: 'Reject' }));
    await page.keyboard.press('Enter');
    await expect(page.locator('[data-sonner-toast]').filter({ hasText: 'Rejected' })).toBeVisible(
      SLOW,
    );
    await page.context().close();
  });

  test('flow canvas: step, connection and canvas menus with Shift+F10', async ({ browser }) => {
    const id = addFlow(tenant, `Keyboard canvas ${unique()}`);
    const page = await newPage(browser, tenant);
    await page.goto(`${tenant.base}/flows/${id}`);
    await hydrated(page);
    const trigger = page.getByRole('button', {
      name: 'Trigger: Event: guest.message.received',
      exact: true,
    });
    await expect(trigger).toBeVisible(SLOW);

    // A step's menu: Shift+F10, insert a Delay after the trigger from the submenu.
    await tabTo(page, trigger);
    await page.keyboard.press('Shift+F10');
    const stepMenu = page.getByRole('menu', { name: 'Event: guest.message.received' });
    await expect(stepMenu).toBeVisible();
    await expect(page.getByRole('menuitem', { name: 'Edit trigger' })).toBeFocused();
    await arrowTo(page, page.getByRole('menuitem', { name: 'Insert step after' }));
    await page.keyboard.press('ArrowRight');
    const search = page.getByRole('menu').getByRole('searchbox', { name: 'Find a step' });
    await expect(search).toBeFocused();
    await page.keyboard.type('delay');
    await page.keyboard.press('ArrowDown');
    await expect(page.getByRole('menuitem', { name: 'Delay', exact: true })).toBeFocused();
    await page.keyboard.press('Enter');
    await expect(page.getByRole('menu')).toHaveCount(0);
    const delay = page.getByRole('button', { name: 'Delay: Delay', exact: true });
    await expect(delay).toBeVisible();
    const connection = page.getByRole('button', {
      name: 'Connection from Event: guest.message.received to Delay',
    });
    await expect(connection).toBeAttached();

    // Duplicate from the step's menu, then delete the copy with the Delete key.
    await page.keyboard.press('Escape');
    await tabTo(page, delay);
    await page.keyboard.press('Shift+F10');
    await expect(page.getByRole('menu', { name: 'Delay' })).toBeVisible();
    await arrowTo(page, page.getByRole('menuitem', { name: /^Duplicate/ }));
    await page.keyboard.press('Enter');
    const copy = page.getByRole('button', { name: 'Delay: Delay (copy)', exact: true });
    await expect(copy).toBeVisible();
    await page.keyboard.press('Escape');
    await tabTo(page, copy);
    await page.keyboard.press('Shift+F10');
    await page.keyboard.press('End');
    await expect(page.getByRole('menuitem', { name: /^Delete step/ })).toBeFocused();
    await page.keyboard.press('Enter');
    await expect(copy).toHaveCount(0);

    // A connection's menu from the keyboard.
    await tabTo(page, connection, { back: true });
    await page.keyboard.press('Shift+F10');
    await expect(page.getByRole('menu', { name: 'Connection' })).toBeVisible();
    await page.keyboard.press('Escape');
    await expect(page.getByRole('menu')).toHaveCount(0);
    await expect(connection).toBeFocused();

    // The canvas's own menu, and back out with Escape.
    const canvas = page.getByRole('application', { name: 'Flow canvas' });
    await tabTo(page, canvas, { back: true });
    await page.keyboard.press('Shift+F10');
    await expect(page.getByRole('menu', { name: 'Canvas' })).toBeVisible();
    await expect(page.getByRole('menuitem').first()).toBeFocused();
    await page.keyboard.press('Escape');
    await expect(page.getByRole('menu')).toHaveCount(0);

    // Undo from the keyboard brings back the deleted copy.
    await page.keyboard.press('ControlOrMeta+z');
    await expect(copy).toBeVisible();
    await page.context().close();
  });
});
