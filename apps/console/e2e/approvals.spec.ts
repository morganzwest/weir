import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import AxeBuilder from '@axe-core/playwright';
import { type Browser, expect, type Locator, type Page, test } from '@playwright/test';
import { addMembership } from './db-fixtures';
import { linkFromEmail } from './mailpit';

// BUILD_PLAN T4.2: the Approvals inbox, the sidebar badge and the Overview "Needs a person" card
// (SPEC FR-80..84, §2.1, prototype main-pages.md §1.3 and §7, D-132, D-135). The engine's test
// fixture parks early check-in runs at a "Duty manager sign-off" approval after an agent step
// recommended needs_review (scripted fake model). The owner reviews from the Overview, approves one
// (the run resumes on the real engine and completes), rejects another after the comment rule; a
// viewer sees the detail without the decision; a new approval and a decision made elsewhere arrive
// live; then the keyboard path and axe in light and dark at 1440 px and 360 px. Needs the dev
// stack: Postgres migrated, Mailpit, and Docker for the ID lookups and the membership fixture.

const PASSWORD = 'correct horse battery staple';
const SLOW = { timeout: 30_000 };
const DESKTOP = { width: 1440, height: 900 };
const MOBILE = { width: 360, height: 780 };
const OVERVIEW = /\/([a-z0-9-]+)\/(ws_[0-9a-z]{26})\/overview$/;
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

interface Parked {
  approvalId: string;
  runId: string;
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
  await page.getByLabel('Full name').fill(prefix === 'approvals' ? 'Morgan West' : 'Daniel Brooks');
  await page.getByLabel('Work email').fill(email);
  await page.getByLabel('Password', { exact: true }).fill(PASSWORD);
  await page.getByRole('checkbox', { name: 'I agree to the' }).check();
  await page.getByRole('button', { name: 'Continue' }).click();
  await page.getByLabel('Organisation name').fill(`Approvals ${unique()}`);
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

/** Parks `count` early check-in runs at the approval (engine test fixture), oldest first. */
function parkRuns(account: Account, count: number, guestOffset = 0): Parked[] {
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
    ['exec', 'node', 'src/test/e2e-approval-run.ts', orgId, account.ws, userId, String(count)],
    {
      cwd: engineDir,
      encoding: 'utf8',
      shell: process.platform === 'win32',
      env: {
        ...process.env,
        NODE_OPTIONS: '--import tsx',
        E2E_GUEST_OFFSET: String(guestOffset),
        DATABASE_URL:
          process.env.DATABASE_URL ?? 'postgres://weir_app:weir_app@localhost:5432/weir',
      },
    },
  );
  const parked = output
    .split(/\r?\n/)
    .map((line) => /^(apr_[0-9a-z]{26}) (run_[0-9a-z]{26})$/.exec(line.trim()))
    .flatMap((match) =>
      match?.[1] && match[2] ? [{ approvalId: match[1], runId: match[2] }] : [],
    );
  if (parked.length !== count) throw new Error('the fixture did not park every run');
  return parked;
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

const nav = (page: Page) => page.getByRole('navigation', { name: 'Operate pages' }).first();
const badge = (page: Page) => nav(page).locator('[data-approvals-badge]');
const pendingList = (page: Page) => page.getByRole('list', { name: 'Pending approvals' });
const decidedList = (page: Page) => page.getByRole('list', { name: 'Decided approvals' });
const detail = (page: Page): Locator => page.locator('[data-approval-detail]');
const card = (list: Locator, title: string) =>
  list.getByRole('button', { name: new RegExp(`^${title}`) });

test.describe('Approvals inbox', () => {
  test.describe.configure({ mode: 'serial' });
  let account: Account;
  let parked: Parked[];

  test.beforeAll(async ({ browser }) => {
    test.setTimeout(180_000);
    const page = await newPage(browser);
    account = await createAccount(page, 'approvals');
    parked = parkRuns(account, 3);
    await page.context().close();
  });

  test('reviews from the Overview and approves: the run resumes and completes', async ({
    browser,
  }) => {
    test.setTimeout(120_000);
    const page = await newPage(browser);
    await signIn(page, account.email);
    await live(page);

    // Sidebar badge and the Overview card: the three waiting runs, oldest first.
    await expect(badge(page)).toContainText('3');
    await expect(nav(page).getByRole('link', { name: /^Approvals \(3 pending\)$/ })).toBeVisible();
    const needs = page.locator('[data-needs-a-person]');
    await expect(needs.getByRole('heading', { name: 'Needs a person' })).toBeVisible();
    const rows = needs.getByRole('listitem');
    await expect(rows).toHaveCount(3);
    await expect(rows.first()).toContainText('Early check-in for Amelia Hart');
    await expect(rows.first()).toContainText('Amelia Hart · Early check-in ·');
    await needs.getByRole('link', { name: 'Review Early check-in for Amelia Hart' }).click();

    // The Approvals page opens with that item selected.
    await expect(page).toHaveURL(
      new RegExp(`/approvals\\?approval=${parked[0]?.approvalId}$`),
      SLOW,
    );
    await expect(page.getByRole('heading', { level: 1, name: 'Approvals' })).toBeVisible();
    await live(page);
    await expect(page.getByRole('tab', { name: /^Pending/ })).toContainText('3');
    const amelia = card(pendingList(page), 'Early check-in for Amelia Hart');
    await expect(amelia).toHaveAttribute('aria-pressed', 'true');
    await expect(amelia).toContainText('Medium risk');
    await expect(amelia).toContainText('Amelia Hart · AA-24811 · Early check-in');
    await expect(amelia).toContainText('SLA 15 min');

    const d = detail(page);
    await expect(d.getByRole('heading', { level: 2 })).toHaveText('Early check-in for Amelia Hart');
    await expect(d).toContainText(
      `Duty manager sign-off in Early check-in · run ${parked[0]?.runId}`,
    );
    const recommendation = d.locator('[data-recommendation]');
    await expect(recommendation).toContainText('Operations Policy recommends needs_review');
    await expect(recommendation).toContainText('Housekeeping has not confirmed');
    await expect(d).toContainText('GuestAmelia Hart');
    await expect(d).toContainText('ReservationAA-24811');
    await expect(d).toContainText('Requested time11:00');
    await expect(d).toContainText('Guest saidArriving on an early train');
    await expect(d).toContainText('Requested bySystem');
    await expect(d).toContainText('(SLA 15 min)');
    await expect(d).toContainText('If approvedConfirm early arrival');
    await expect(d).toContainText('If rejectedOffer standard check-in');

    // Approve with an optional comment.
    await d
      .getByLabel('Comment (kept with the approval; only a fingerprint goes on the ledger)')
      .fill('Room is ready, go ahead.');
    await d.getByRole('button', { name: 'Approve' }).click();
    const toast = page.locator('[data-sonner-toast]').filter({ hasText: 'Approved' });
    await expect(toast).toContainText('Early check-in resumed. Decision recorded on the ledger.');
    // Selection moves to the oldest remaining pending item; counts and the badge follow.
    await expect(card(pendingList(page), 'Early check-in for Oliver Bennett')).toHaveAttribute(
      'aria-pressed',
      'true',
      SLOW,
    );
    await expect(pendingList(page).getByRole('button')).toHaveCount(2);
    await expect(page.getByRole('tab', { name: /^Decided/ })).toContainText('1');
    await expect(badge(page)).toContainText('2');

    // The engine completes the approval step and the run follows the approved port.
    await toast.getByRole('button', { name: 'View run' }).click();
    await expect(page).toHaveURL(new RegExp(`/runs/${parked[0]?.runId}$`), SLOW);
    await expect(page.locator('main [data-status]').first()).toHaveAttribute(
      'data-status',
      'completed',
      SLOW,
    );
    await expect(page.getByRole('list', { name: 'Steps' })).toContainText('Confirm early arrival');
    await page.context().close();
  });

  test('rejecting needs a comment; the decision is recorded and shown on Decided', async ({
    browser,
  }) => {
    test.setTimeout(120_000);
    const page = await newPage(browser);
    await signIn(page, account.email);
    await page.goto(`${account.base}/approvals`);
    await live(page);
    const oliver = card(pendingList(page), 'Early check-in for Oliver Bennett');
    await expect(oliver).toHaveAttribute('aria-pressed', 'true');

    const d = detail(page);
    const comment = d.getByLabel(
      'Comment (kept with the approval; only a fingerprint goes on the ledger)',
    );
    await d.getByRole('button', { name: 'Reject' }).click();
    await expect(d).toContainText(
      'Add a reason so the guest reply and audit trail explain the decision.',
    );
    await expect(comment).toHaveAttribute('aria-invalid', 'true');
    await expect(comment).toBeFocused();
    await expect(pendingList(page).getByRole('button')).toHaveCount(2);

    await comment.fill('Apartment not ready before 15:00.');
    await expect(comment).not.toHaveAttribute('aria-invalid', 'true');
    await d.getByRole('button', { name: 'Reject' }).click();
    await expect(page.locator('[data-sonner-toast]').filter({ hasText: 'Rejected' })).toContainText(
      'Early check-in resumed. Decision recorded on the ledger.',
    );
    await expect(pendingList(page).getByRole('button')).toHaveCount(1, SLOW);

    // Decided: newest decision first, with who, when and the comment.
    await page.getByRole('tab', { name: /^Decided/ }).click();
    const decided = decidedList(page).getByRole('button');
    await expect(decided).toHaveCount(2);
    await expect(decided.first()).toContainText('Early check-in for Oliver Bennett');
    await expect(decided.first()).toContainText('Rejected');
    await expect(decided.first()).toContainText('Morgan West ·');
    await expect(decided.nth(1)).toContainText('Approved');
    await expect(decided.first()).toHaveAttribute('aria-pressed', 'true');
    await expect(d).toContainText('DecisionRejected');
    await expect(d).toContainText('ByMorgan West');
    await expect(d).toContainText('CommentApartment not ready before 15:00.');
    await expect(d.getByRole('button', { name: /^(Approve|Reject)$/ })).toHaveCount(0);
    await expect(page).toHaveURL(new RegExp(`tab=decided&approval=${parked[1]?.approvalId}$`));

    // The rejected run follows the rejected port on the engine.
    await page.goto(`${account.base}/runs/${parked[1]?.runId}`);
    await expect(page.locator('main [data-status]').first()).toHaveAttribute(
      'data-status',
      'completed',
      SLOW,
    );
    await expect(page.getByRole('list', { name: 'Steps' })).toContainText(
      'Offer standard check-in',
    );
    await page.context().close();
  });

  test('a viewer sees the approval but cannot decide it (SPEC §2.1)', async ({ browser }) => {
    test.setTimeout(120_000);
    const page = await newPage(browser);
    const viewer = await createAccount(page, 'approvals-viewer');
    addMembership(account.slug, viewer.email, 'viewer');
    await page.goto(`${account.base}/approvals`);
    await live(page);
    await expect(card(pendingList(page), 'Early check-in for Sofia Rossi')).toHaveAttribute(
      'aria-pressed',
      'true',
    );
    const d = detail(page);
    await expect(d).toContainText('You cannot decide this approval');
    await expect(d).toContainText('Only an approver, admin or owner can decide this approval.');
    await expect(d.getByRole('button', { name: /^(Approve|Reject)$/ })).toHaveCount(0);
    await expect(
      d.getByLabel('Comment (kept with the approval; only a fingerprint goes on the ledger)'),
    ).toHaveCount(0);
    await page.context().close();
  });

  test('new approvals and decisions made elsewhere arrive live', async ({ browser }) => {
    test.setTimeout(150_000);
    const page = await newPage(browser);
    await signIn(page, account.email);
    await page.goto(`${account.base}/approvals`);
    await live(page);
    await expect(pendingList(page).getByRole('button')).toHaveCount(1);
    await expect(badge(page)).toContainText('1');

    // A new run parks: the item appears (and flashes), the tab and the badge count it.
    const [noah] = parkRuns(account, 1, 3);
    await expect(card(pendingList(page), 'Early check-in for Noah Clarke')).toBeVisible(SLOW);
    await expect(page.getByRole('tab', { name: /^Pending/ })).toContainText('2');
    await expect(badge(page)).toContainText('2');

    // A comment being typed survives a live refresh of the detail.
    const d = detail(page);
    await d
      .getByLabel('Comment (kept with the approval; only a fingerprint goes on the ledger)')
      .fill('Checking with housekeeping');

    // Someone else approves Noah's request in another session.
    const other = await newPage(browser);
    await signIn(other, account.email);
    await other.goto(`${account.base}/approvals?approval=${noah?.approvalId}`);
    await live(other);
    await detail(other).getByRole('button', { name: 'Approve' }).click();
    await expect(other.locator('[data-sonner-toast]').filter({ hasText: 'Approved' })).toBeVisible(
      SLOW,
    );
    await other.context().close();

    await expect(page.getByRole('tab', { name: /^Pending/ })).toContainText('1', SLOW);
    await expect(badge(page)).toContainText('1');
    await expect(
      d.getByLabel('Comment (kept with the approval; only a fingerprint goes on the ledger)'),
    ).toHaveValue('Checking with housekeeping');
    await page.context().close();
  });

  test('keyboard path and axe in light and dark at 1440 px and 360 px', async ({ browser }) => {
    test.setTimeout(180_000);
    const page = await newPage(browser);
    await signIn(page, account.email);
    await page.goto(`${account.base}/approvals?tab=decided`);
    await live(page);

    // Keyboard: tabs with the arrow keys, items with Enter, then into the detail.
    const decidedTab = page.getByRole('tab', { name: /^Decided/ });
    await expect(decidedTab).toHaveAttribute('aria-selected', 'true');
    await decidedTab.focus();
    await page.keyboard.press('ArrowLeft');
    const pendingTab = page.getByRole('tab', { name: /^Pending/ });
    await expect(pendingTab).toHaveAttribute('aria-selected', 'true');
    await page.keyboard.press('ArrowRight');
    await expect(decidedTab).toHaveAttribute('aria-selected', 'true');
    const second = decidedList(page).getByRole('button').nth(1);
    await second.focus();
    await page.keyboard.press('Enter');
    await expect(second).toHaveAttribute('aria-pressed', 'true');
    await pendingTab.focus();
    await page.keyboard.press('Enter');
    const sofia = card(pendingList(page), 'Early check-in for Sofia Rossi');
    await sofia.focus();
    await page.keyboard.press('Enter');
    await expect(sofia).toHaveAttribute('aria-pressed', 'true');
    const comment = detail(page).getByLabel(
      'Comment (kept with the approval; only a fingerprint goes on the ledger)',
    );
    await comment.focus();
    await page.keyboard.press('Tab');
    await expect(detail(page).getByRole('button', { name: 'Reject' })).toBeFocused();
    await page.keyboard.press('Tab');
    await expect(detail(page).getByRole('button', { name: 'Approve' })).toBeFocused();

    for (const theme of ['Light', 'Dark'] as const) {
      await page.setViewportSize(DESKTOP);
      await setTheme(page, theme);
      for (const size of [DESKTOP, MOBILE]) {
        await page.setViewportSize(size);
        for (const path of ['approvals', 'approvals?tab=decided', 'overview']) {
          await page.goto(`${account.base}/${path}`);
          await live(page);
          if (path.startsWith('approvals')) await expect(detail(page)).toBeVisible();
          else await expect(page.locator('[data-needs-a-person]')).toBeVisible();
          await expectNoAxeViolations(page);
          const overflow = await page.evaluate(
            () => document.documentElement.scrollWidth - document.documentElement.clientWidth,
          );
          expect(overflow).toBeLessThanOrEqual(0);
        }
      }
    }
    await page.context().close();
  });
});
