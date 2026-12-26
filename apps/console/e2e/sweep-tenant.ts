// T8.6: the populated tenant the accessibility sweep (a11y-sweep.spec.ts) and the keyboard-only
// walkthrough (keyboard-journeys.spec.ts) run against. `pnpm db:seed` with a fresh owner email
// (the reference tenant: agents, contracts, flows, knowledge, providers), an early check-in run
// parked at an approval by the engine's E2E fixture (so Runs, a run page and the Approvals inbox
// have rows), and the owner's signed-in browser state. Prepared once per Playwright run: the
// first worker takes a lock directory, the others wait for its result file. Needs the dev stack
// and Docker (psql in the dev Postgres container).

import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { type Browser, expect, type Page } from '@playwright/test';

export const SEED_PASSWORD = 'weir-demo-password';
export const DESKTOP = { width: 1440, height: 900 };
export const MOBILE = { width: 360, height: 780 };
export const SLOW = { timeout: 30_000 };
const OVERVIEW = /\/([a-z0-9-]+)\/(ws_[0-9a-z]{26})\/overview$/;
const CONTAINER = process.env.WEB_E2E_PG_CONTAINER ?? 'weir-dev-postgres-1';
const DATABASE = process.env.POSTGRES_DB ?? 'weir';
const DATABASE_URL = process.env.DATABASE_URL ?? 'postgres://weir_app:weir_app@localhost:5432/weir';
const coreDir = fileURLToPath(new URL('../../../packages/core', import.meta.url));
const engineDir = fileURLToPath(new URL('../../../packages/engine', import.meta.url));
// One tenant per database and runner process tree; reused for an hour so a restarted worker (after
// a failure) does not seed again.
const STATE_DIR = join(tmpdir(), `weir-a11y-sweep-${DATABASE}`);
const RESULT = join(STATE_DIR, 'tenant.json');
const LOCK = join(STATE_DIR, 'lock');
const MAX_AGE_MS = 60 * 60 * 1000;

export interface SweepTenant {
  email: string;
  slug: string;
  ws: string;
  base: string;
  /** Owner's signed-in browser state (cookies), for `browser.newContext({ storageState })`. */
  storageState: string;
  flowId: string;
  agentId: string;
  contractId: string;
  runId: string;
  approvalId: string;
  shadowBatchId: string;
  orgId: string;
  userId: string;
}

const literal = (value: string) => `'${value.replaceAll("'", "''")}'`;
const unique = () => `${Date.now().toString(36)}${Math.random().toString(36).slice(2, 6)}`;
const octet = () => Math.floor(Math.random() * 254) + 1;

export function sql(query: string): string {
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
      '-At',
      '-F',
      ' ',
      '-v',
      'ON_ERROR_STOP=1',
    ],
    { input: query, encoding: 'utf8' },
  ).trim();
}

function pnpm(cwd: string, args: string[], env: Record<string, string>): string {
  return execFileSync('pnpm', args, {
    cwd,
    encoding: 'utf8',
    shell: process.platform === 'win32',
    env: { ...process.env, DATABASE_URL, ...env },
  });
}

/** Waits until React has attached handlers, so the first click or key press is not lost. */
export async function hydrated(page: Page) {
  await page.waitForFunction(() =>
    Array.from(document.querySelectorAll('button, a, input')).some((element) =>
      Object.keys(element).some((key) => key.startsWith('__react')),
    ),
  );
}

export function forwardedFor(): Record<string, string> {
  return { 'x-forwarded-for': `10.${octet()}.${octet()}.${octet()}` };
}

/**
 * Parks `count` new early check-in runs at a pending approval (the engine's E2E fixture), oldest
 * first. A test that decides an approval parks its own, so a reused tenant still has one pending.
 */
export function parkRuns(
  tenant: Pick<SweepTenant, 'orgId' | 'ws' | 'userId'>,
  count: number,
): { approvalId: string; runId: string }[] {
  const parked = pnpm(
    engineDir,
    [
      'exec',
      'node',
      'src/test/e2e-approval-run.ts',
      tenant.orgId,
      tenant.ws,
      tenant.userId,
      String(count),
    ],
    { NODE_OPTIONS: '--import tsx' },
  )
    .split(/\r?\n/)
    .flatMap((line) => {
      const match = /^(apr_[0-9a-z]{26}) (run_[0-9a-z]{26})$/.exec(line.trim());
      return match?.[1] && match[2] ? [{ approvalId: match[1], runId: match[2] }] : [];
    });
  if (parked.length !== count) throw new Error('the approval fixture did not park every run');
  return parked;
}

async function prepare(browser: Browser): Promise<SweepTenant> {
  const email = `sweep-${unique()}@nqg.example`;
  pnpm(coreDir, ['run', 'db:seed'], { SEED_OWNER_EMAIL: email, WEIR_MODEL_PROVIDERS: 'fake' });
  const [orgId, userId, slug, ws] = sql(
    `select o.id, u.id, o.slug, w.id from organisations o join members m on m.org_id = o.id
       join users u on u.id = m.user_id join workspaces w on w.org_id = o.id
      where u.email = ${literal(email)} order by w.created_at limit 1;`,
  ).split(' ');
  if (!orgId || !userId || !slug || !ws) throw new Error('the seeded tenant was not found');

  const [first] = parkRuns({ orgId, ws, userId }, 1);
  if (!first) throw new Error('the approval fixture parked no run');

  const pick = (query: string, what: string) => {
    const value = sql(query).split(/\r?\n/)[0]?.trim();
    if (!value) throw new Error(`no ${what} in the seeded tenant`);
    return value;
  };
  // The seeded "Early check-in request" flow: a real graph with an approval and a condition.
  const flowId = pick(
    `select id from flows where workspace_id = ${literal(ws)} and name = 'Early check-in request' limit 1;`,
    'flow',
  );
  const agentId = pick(
    `select id from agents where workspace_id = ${literal(ws)} and name = 'Guest Experience' order by created_at limit 1;`,
    'agent',
  );
  const contractId = pick(
    `select id from contracts where workspace_id = ${literal(ws)} order by name limit 1;`,
    'contract',
  );

  // A Shadow batch whose one ticket could not be read: making a real one needs HubSpot.
  const shadowBatchId = `shb_${ws.slice(3)}`;
  const items = JSON.stringify([
    {
      ref: '20000000013',
      sourceRunId: null,
      state: 'skipped',
      runId: null,
      reason: 'This ticket has no conversation to replay.',
      waits: 0,
    },
  ]);
  sql(
    `insert into shadow_batches (id, org_id, workspace_id, agent_id, agent_version, source, title, status, items, total, requested_by)
     values (${[shadowBatchId, orgId, ws, agentId].map(literal).join(', ')}, 1, 'tickets', '1 ticket', 'started', ${literal(items)}::jsonb, 1, ${literal(userId)});`,
  );

  const context = await browser.newContext({
    viewport: DESKTOP,
    extraHTTPHeaders: forwardedFor(),
  });
  const page = await context.newPage();
  await page.goto('/sign-in');
  await hydrated(page);
  await page.getByLabel('Work email').fill(email);
  await page.getByLabel('Password', { exact: true }).fill(SEED_PASSWORD);
  await page.getByRole('button', { name: 'Sign in' }).click();
  await expect(page).toHaveURL(OVERVIEW, SLOW);
  const storageState = join(STATE_DIR, 'owner.json');
  await context.storageState({ path: storageState });
  await context.close();

  return {
    email,
    slug,
    ws,
    base: `/${slug}/${ws}`,
    storageState,
    flowId,
    agentId,
    contractId,
    runId: first.runId,
    approvalId: first.approvalId,
    shadowBatchId,
    orgId,
    userId,
  };
}

function fresh(): SweepTenant | undefined {
  if (!existsSync(RESULT)) return undefined;
  if (Date.now() - statSync(RESULT).mtimeMs > MAX_AGE_MS) return undefined;
  return JSON.parse(readFileSync(RESULT, 'utf8')) as SweepTenant;
}

/** The shared tenant: prepared by the first worker to ask, read from disk by the rest. */
export async function sweepTenant(browser: Browser): Promise<SweepTenant> {
  mkdirSync(STATE_DIR, { recursive: true });
  const deadline = Date.now() + 300_000;
  for (;;) {
    const ready = fresh();
    if (ready) return ready;
    try {
      mkdirSync(LOCK);
    } catch {
      // Another worker is preparing it; a lock older than the deadline was left by a crash.
      if (Date.now() - statSync(LOCK).mtimeMs > 300_000) rmSync(LOCK, { recursive: true });
      if (Date.now() > deadline) throw new Error('timed out waiting for the sweep tenant');
      await new Promise((resolve) => setTimeout(resolve, 2000));
      continue;
    }
    try {
      const tenant = await prepare(browser);
      writeFileSync(RESULT, JSON.stringify(tenant));
      return tenant;
    } finally {
      rmSync(LOCK, { recursive: true, force: true });
    }
  }
}
