import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import AxeBuilder from '@axe-core/playwright';
import { expect, type Page, test } from '@playwright/test';

// Phase 3 demo, console part (infra/demo/phase-3/README.md): the seeded owner signs in to the
// containerised console running the fake model providers (D-126) and, in the Guest Experience
// agent's Playground, sends the prototype's early check-in message: the turn retrieves the
// check-in policy, calls guest.checkin.early_request through the gateway and replies, and the
// "Early check-in request" run decides with its agent step and branches on the decision. An
// extend-stay message tries booking.amend, which the agent is not granted: the gateway blocks it
// and the agent replies with the fallback. The Run page shows the reasoning and the causation
// trace (event, turn, run). Then the Contracts, Agents, Knowledge and Model providers pages in
// light and dark at 1440 px and 360 px with axe. Screenshots and the IDs go to DEMO_EVIDENCE_DIR.

const OWNER = process.env.SEED_OWNER_EMAIL ?? 'morgan.west@nqg.example';
const PASSWORD = process.env.SEED_OWNER_PASSWORD ?? 'weir-demo-password';
const EVIDENCE = process.env.DEMO_EVIDENCE_DIR ?? 'test-results-demo';
const SLOW = { timeout: 60_000 };
const TURN = { timeout: 90_000 };
const DESKTOP = { width: 1440, height: 900 };
const MOBILE = { width: 360, height: 780 };
const OVERVIEW = /\/(nqg)\/(ws_[0-9a-z]{26})\/overview$/;
const AGENT = 'Guest Experience';
const FLOW = 'Early check-in request';
// The prototype's suggestion, with the minutes of the clock: "Early check-in request" runs once
// per reservation and requested time (its idempotency setting), so a repeat of the demo asks for
// a new time to start a new run.
const MINUTES = String(new Date().getMinutes()).padStart(2, '0');
const EARLY = `Can we check in early at 12:${MINUTES}?`;
const EARLY_REPLY = `Thanks Amelia! I've asked our operations team about checking in at 12:${MINUTES}. I'll message you here as soon as it's confirmed.`;
const EXTEND = 'Can you extend our stay by two nights?';
// D-24: the runtime's fallback reply when the gateway refuses a contract call.
const BLOCKED_REPLY = "I'm not able to do that here, so I've let the team know.";

mkdirSync(EVIDENCE, { recursive: true });

async function hydrated(page: Page) {
  await page.waitForFunction(() =>
    Array.from(document.querySelectorAll('button')).some((button) =>
      Object.keys(button).some((key) => key.startsWith('__react')),
    ),
  );
}

async function live(page: Page) {
  await hydrated(page);
  await expect(page.locator('[data-live-status]')).toHaveAttribute(
    'data-live-status',
    'live',
    SLOW,
  );
}

async function setTheme(page: Page, theme: 'Light' | 'Dark') {
  await page.getByRole('button', { name: 'Account menu' }).click();
  await page.getByRole('menuitemradio', { name: theme }).click();
  await expect(page.getByRole('menu')).toHaveCount(0);
}

async function shoot(page: Page, name: string) {
  await page.screenshot({ path: join(EVIDENCE, `${name}.png`), fullPage: true });
}

async function noAxeViolations(page: Page) {
  const { violations } = await new AxeBuilder({ page }).analyze();
  expect(
    violations.map((v) => ({ rule: v.id, targets: v.nodes.map((n) => n.target.join(' ')) })),
  ).toEqual([]);
}

async function signIn(page: Page): Promise<string> {
  await page.setViewportSize(DESKTOP);
  await page.goto('/sign-in');
  await hydrated(page);
  await page.getByLabel('Work email').fill(OWNER);
  await page.getByLabel('Password', { exact: true }).fill(PASSWORD);
  await page.getByRole('button', { name: 'Sign in' }).click();
  await expect(page).toHaveURL(OVERVIEW, SLOW);
  const [, slug = '', ws = ''] = OVERVIEW.exec(new URL(page.url()).pathname) ?? [];
  return `/${slug}/${ws}`;
}

test.describe.configure({ mode: 'serial' });

test('Phase 3 demo: the Playground early check-in journey, a blocked contract and the run it started', async ({
  page,
}) => {
  test.setTimeout(420_000);
  const base = await signIn(page);

  // The Guest Experience agent's Playground (its default tab).
  await page.goto(`${base}/agents`);
  await expect(page.getByRole('heading', { level: 1, name: 'Agents' })).toBeVisible(SLOW);
  await page.getByRole('link', { name: AGENT }).first().click();
  await expect(page.getByRole('heading', { level: 1, name: AGENT })).toBeVisible(SLOW);
  await live(page);
  const agentUrl = page.url();
  await expect(page.getByRole('tab', { name: 'Playground' })).toHaveAttribute(
    'aria-selected',
    'true',
  );
  await page.getByRole('button', { name: 'New conversation' }).click();
  const log = page.getByTestId('playground-log');
  await expect(log.locator('[data-kind]')).toHaveCount(0);
  await shoot(page, '01-playground-empty');

  // 1. Early check-in: retrieval from the check-in policy, the contract call, the run, the reply.
  const input = page.getByLabel('Message');
  await input.fill(EARLY);
  await input.press('Enter');
  await expect(log.locator('[data-kind="user"]', { hasText: EARLY })).toBeVisible(SLOW);
  const retrieval = log.locator('[data-icon="retrieval"]').first();
  await expect(retrieval).toContainText(/Retrieved \d+ chunks?: /, TURN);
  await expect(retrieval).toContainText('Check-in policy');
  const call = log.locator('[data-icon="contract"]').first();
  await expect(call).toContainText(
    /Called contract guest\.checkin\.early_request\. Gateway accepted event evt_[0-9a-z]{26} and started Early check-in request\./,
    TURN,
  );
  await expect(log.locator('[data-kind="bot"]', { hasText: EARLY_REPLY })).toBeVisible(TURN);
  const runHref =
    (await call.getByRole('link', { name: 'Watch the run' }).getAttribute('href')) ?? '';
  const runId = /\/runs\/(run_[0-9a-z]{26})$/.exec(runHref)?.[1] ?? '';
  expect(runId).toMatch(/^run_/);
  const eventId = /evt_[0-9a-z]{26}/.exec((await call.textContent()) ?? '')?.[0] ?? '';
  // The run hands back to Guest Experience: the "Guest reply" flow composes and sends the outcome.
  await expect(
    log.locator('[data-kind="bot"]', {
      hasText: `good news: Shoreditch 4.12 will be ready for you at 12:${MINUTES} at no extra charge.`,
    }),
  ).toBeVisible(TURN);
  await expect(
    log.getByText(/Composed by run run_[0-9a-z]{26} \(Guest reply\) after the chain completed/),
  ).toBeVisible();
  const tree = page.getByTestId('causation-trace');
  await expect(tree).toContainText('guest.message.received', TURN);
  await expect(tree).toContainText('guest.checkin.early_request', TURN);
  await expect(tree).toContainText(FLOW, TURN);
  await shoot(page, '02-playground-early-checkin');

  // 2. Extend the stay: booking.amend is not granted, the gateway blocks it, the fallback reply.
  await page.getByRole('button', { name: EXTEND }).click();
  await expect(log.locator('[data-kind="user"]', { hasText: EXTEND })).toBeVisible(SLOW);
  const blocked = log.locator('[data-icon="blocked"]', {
    hasText: 'Gateway blocked booking.amend',
  });
  await expect(blocked.first()).toBeVisible(TURN);
  await expect(blocked.first()).toContainText(
    'Permission denied: Guest Experience is not granted booking.amend',
  );
  await expect(log.locator('[data-kind="bot"]', { hasText: BLOCKED_REPLY })).toBeVisible(TURN);
  await shoot(page, '03-playground-blocked-contract');
  const blockedText = (await blocked.first().textContent()) ?? '';

  // 3. The run: the agent step decided, the condition branched on it, the run completed.
  await page.goto(`${base}/runs/${runId}`);
  await expect(page.getByRole('heading', { level: 1, name: FLOW })).toBeVisible(SLOW);
  await live(page);
  const steps = page.getByRole('list', { name: 'Steps' });
  await expect(steps).toContainText('Run completed at', TURN);
  const agentStep = steps.getByRole('button', { name: /Apply early check-in policy/ });
  await expect(agentStep).toContainText('approve_free');
  await expect(steps).toContainText('Update arrival time');
  await expect(steps).toContainText('Hand back to Guest Experience');
  await expect(steps).not.toContainText('Duty manager sign-off');
  await agentStep.click();
  await expect(page.getByRole('tab', { name: 'Agent reasoning' })).toHaveAttribute(
    'aria-selected',
    'true',
  );
  await expect(page.getByRole('region', { name: 'Knowledge retrieved' })).toBeVisible();
  // 4. The causation trace on the Run page: the guest's event, the turn, the contract event, runs.
  const runTree = page.getByTestId('causation-trace');
  await expect(runTree.locator('[data-trace-kind="event"]').first()).toBeVisible(SLOW);
  await expect(runTree.locator('[data-trace-kind="turn"]').first()).toBeVisible();
  await expect(runTree.locator('[data-trace-kind="run"]').first()).toBeVisible();
  await expect(runTree.locator('[aria-current="true"]')).toHaveText(FLOW);
  await shoot(page, '04-run-agent-decision-and-trace');
  await noAxeViolations(page);

  writeFileSync(
    join(EVIDENCE, 'playground.json'),
    `${JSON.stringify({ agentUrl, eventId, runId, blocked: blockedText.trim() }, null, 2)}\n`,
  );
});

const PAGES = [
  { key: 'contracts', path: 'contracts', heading: 'Contracts' },
  { key: 'agents', path: 'agents', heading: 'Agents' },
  { key: 'knowledge', path: 'knowledge', heading: 'Knowledge' },
  { key: 'providers', path: 'settings/providers', heading: 'Settings' },
] as const;

test('Phase 3 demo: Contracts, Agents, Knowledge and Model providers in light and dark at 1440 px and 360 px', async ({
  page,
}) => {
  test.setTimeout(420_000);
  const base = await signIn(page);
  for (const theme of ['Light', 'Dark'] as const) {
    await page.setViewportSize(DESKTOP);
    await page.goto(`${base}/contracts`);
    await live(page);
    await setTheme(page, theme);
    for (const size of [DESKTOP, MOBILE]) {
      await page.setViewportSize(size);
      for (const target of PAGES) {
        await page.goto(`${base}/${target.path}`);
        await expect(
          page.getByRole('heading', { level: 1, name: target.heading, exact: true }),
        ).toBeVisible(SLOW);
        await live(page);
        if (target.key === 'providers') {
          // Connected by the seed; only the key's last characters are ever shown.
          await expect(page.getByText('Connected').first()).toBeVisible();
          await expect(page.getByText('sk-weir-fake')).toHaveCount(0);
        }
        await noAxeViolations(page);
        await shoot(page, `10-${target.key}-${theme.toLowerCase()}-${size.width}`);
      }
    }
  }
  await page.setViewportSize(DESKTOP);
  await setTheme(page, 'Light');
});
