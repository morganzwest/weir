// Shared steps for the release-gate journeys (SPEC §12 item 1, D-138), run against the
// containerised stack `pnpm test:gate` starts: the seeded reference tenant (NQG, owner Morgan
// West, approver Tom Hughes), the fake model providers, Mailpit, and the partner stub.

import { execFileSync } from 'node:child_process';
import { createHmac } from 'node:crypto';
import AxeBuilder from '@axe-core/playwright';
import { type Browser, expect, type Locator, type Page } from '@playwright/test';

export const OWNER = process.env.SEED_OWNER_EMAIL ?? 'morgan.west@nqg.example';
export const APPROVER = 'tom.hughes@nqg.example';
export const SEED_PASSWORD = process.env.SEED_OWNER_PASSWORD ?? 'weir-demo-password';
export const SLOW = { timeout: 60_000 };
/** Model turns, the engine and the reply chain, end to end. */
export const CHAIN = { timeout: 120_000 };
export const DESKTOP = { width: 1440, height: 900 };
export const MOBILE = { width: 360, height: 780 };
export const OVERVIEW = /\/([a-z0-9-]+)\/(ws_[0-9a-z]{26})\/overview$/;
const MAILPIT = process.env.GATE_MAILPIT_URL ?? 'http://127.0.0.1:8035';
const PG = process.env.GATE_PG_CONTAINER ?? 'weir-gate-postgres-1';
const DB = process.env.POSTGRES_DB ?? 'weir';
const PARTNERS = process.env.GATE_PARTNERS_CONTAINER ?? 'weir-gate-partners-1';

const octet = () => Math.floor(Math.random() * 254) + 1;
export const unique = () => `${Date.now().toString(36)}${Math.random().toString(36).slice(2, 6)}`;

/** A fresh browser context with its own client address (the sign-in throttle is per IP). */
export async function newPage(browser: Browser): Promise<Page> {
  const context = await browser.newContext({
    viewport: DESKTOP,
    reducedMotion: 'reduce',
    extraHTTPHeaders: { 'x-forwarded-for': `10.${octet()}.${octet()}.${octet()}` },
  });
  return context.newPage();
}

export async function hydrated(page: Page) {
  await page.waitForFunction(() =>
    Array.from(document.querySelectorAll('button')).some((button) =>
      Object.keys(button).some((key) => key.startsWith('__react')),
    ),
  );
}

export async function live(page: Page) {
  await hydrated(page);
  await expect(page.locator('[data-live-status]')).toHaveAttribute(
    'data-live-status',
    'live',
    SLOW,
  );
}

export async function expectNoAxeViolations(page: Page) {
  const { violations } = await new AxeBuilder({ page }).analyze();
  expect(
    violations.map((v) => ({ rule: v.id, targets: v.nodes.map((n) => n.target.join(' ')) })),
  ).toEqual([]);
}

/** Email and password on the sign-in page; does not wait for where it lands. */
export async function submitSignIn(page: Page, email: string, password: string) {
  await page.goto('/sign-in');
  await hydrated(page);
  await page.getByLabel('Work email').fill(email);
  await page.getByLabel('Password', { exact: true }).fill(password);
  await page.getByRole('button', { name: 'Sign in' }).click();
}

/** Signs in without two-factor and returns the `/{org}/{ws}` base of the landing Overview. */
export async function signIn(page: Page, email: string, password = SEED_PASSWORD) {
  await submitSignIn(page, email, password);
  await expect(page).toHaveURL(OVERVIEW, SLOW);
  const [, slug = '', ws = ''] = OVERVIEW.exec(new URL(page.url()).pathname) ?? [];
  return `/${slug}/${ws}`;
}

export async function signOut(page: Page) {
  await page.getByRole('button', { name: 'Account menu' }).click();
  await page.getByRole('menuitem', { name: 'Sign out' }).click();
  await page.getByRole('dialog').getByRole('button', { name: 'Sign out' }).click();
  await expect(page).toHaveURL(/\/sign-in$/, SLOW);
}

/** The newest email to `to` whose subject contains `subject`: its first link. */
export async function linkFromEmail(to: string, subject: string): Promise<URL> {
  let id: string | undefined;
  await expect
    .poll(
      async () => {
        const query = encodeURIComponent(`to:"${to}" subject:"${subject}"`);
        const response = await fetch(`${MAILPIT}/api/v1/search?query=${query}&limit=1`);
        const body = (await response.json()) as { messages: { ID: string }[] };
        id = body.messages[0]?.ID;
        return id;
      },
      { timeout: 30_000, message: `email "${subject}" to ${to}` },
    )
    .toBeTruthy();
  const message = (await (await fetch(`${MAILPIT}/api/v1/message/${id}`)).json()) as {
    Text: string;
  };
  const match = message.Text.match(/https?:\/\/\S+/);
  if (!match) throw new Error(`No link in "${subject}".`);
  return new URL(match[0]);
}

// --- TOTP (RFC 6238: SHA-1, 6 digits, 30 s), what an authenticator app computes ----------------

function base32(secret: string): Buffer {
  const alphabet = 'ABCDEFGHIJKLMNOPQRSTUVWXYZ234567';
  let bits = 0;
  let value = 0;
  const out: number[] = [];
  for (const char of secret.toUpperCase().replace(/[\s=]+/g, '')) {
    value = (value << 5) | alphabet.indexOf(char);
    bits += 5;
    if (bits >= 8) {
      out.push((value >>> (bits - 8)) & 0xff);
      bits -= 8;
    }
  }
  return Buffer.from(out);
}

export function totp(secret: string, atMs = Date.now()): string {
  const message = Buffer.alloc(8);
  message.writeBigUInt64BE(BigInt(Math.floor(atMs / 30_000)));
  const digest = createHmac('sha1', base32(secret)).update(message).digest();
  const offset = (digest[digest.length - 1] ?? 0) & 0x0f;
  return String((digest.readUInt32BE(offset) & 0x7fffffff) % 1_000_000).padStart(6, '0');
}

/** A code from the next 30-second step once at least `minLeftMs` of the current one is gone. */
export async function freshTotp(page: Page, secret: string, after?: string): Promise<string> {
  // Codes are single-use within their step: wait for a new step when the last one was used.
  for (;;) {
    const code = totp(secret);
    const left = 30_000 - (Date.now() % 30_000);
    if (code !== after && left > 4_000) return code;
    await page.waitForTimeout(left + 250);
  }
}

// --- Evidence straight from the stack (read only) ----------------------------------------------

/** Rows of a read-only query as JSON, through the gate's Postgres container. */
export function sql<T>(query: string): T[] {
  const out = execFileSync(
    'docker',
    ['exec', '-i', PG, 'psql', '-U', 'postgres', '-d', DB, '-At', '-v', 'ON_ERROR_STOP=1'],
    { input: `select coalesce(json_agg(q), '[]') from (${query}) q;`, encoding: 'utf8' },
  );
  return JSON.parse(out.trim() || '[]') as T[];
}

export const literal = (value: string) => `'${value.replaceAll("'", "''")}'`;

/** The partner stub's request log (host, path, idempotency key; no bodies). */
export function partnerRequests(): { host: string; path: string; idempotencyKey: string | null }[] {
  const out = execFileSync(
    'docker',
    [
      'exec',
      PARTNERS,
      'node',
      '-e',
      "require('https').get({host:'127.0.0.1',port:443,path:'/admin/requests',rejectUnauthorized:false},r=>{let b='';r.on('data',c=>b+=c);r.on('end',()=>process.stdout.write(b))})",
    ],
    { encoding: 'utf8' },
  );
  return JSON.parse(out);
}

// --- The Guest Experience Playground ----------------------------------------------------------

export interface Guest {
  name: string;
  reservationId: string;
  unit: string;
  /** One of the Playground's sample guests (a reservation the PMS stub knows), else custom. */
  sample?: boolean;
}

/** A custom guest no earlier gate run used, so flow idempotency keys never collide. */
export function newGuest(name: string, unit: string): Guest {
  const n = 50_000 + Math.floor(Math.random() * 49_999);
  return { name, reservationId: `AA-${n}`, unit };
}

/**
 * A distinct HH:MM before noon for every minute of a four-hour span (08:00 to 11:59), so a
 * request by a sample guest is never a duplicate of an earlier gate run (D-15).
 */
export function morningSlot(now = Date.now()): string {
  const slot = Math.floor(now / 60_000) % 240;
  return `${String(8 + Math.floor(slot / 60)).padStart(2, '0')}:${String(slot % 60).padStart(2, '0')}`;
}

/** Opens Guest Experience's Playground as `guest` in a new conversation; returns the log. */
export async function openPlayground(page: Page, base: string, guest: Guest): Promise<Locator> {
  await page.goto(`${base}/agents`);
  await expect(page.getByRole('heading', { level: 1, name: 'Agents' })).toBeVisible(SLOW);
  await page.getByRole('link', { name: 'Guest Experience' }).first().click();
  await expect(page.getByRole('heading', { level: 1, name: 'Guest Experience' })).toBeVisible(SLOW);
  await live(page);
  await page.getByRole('combobox', { name: 'Guest' }).click();
  if (guest.sample) {
    await page
      .getByRole('option', { name: `${guest.name} · ${guest.reservationId} · ${guest.unit}` })
      .click();
  } else {
    await page.getByRole('option', { name: 'Custom guest' }).click();
    await page.getByLabel('Name', { exact: true }).fill(guest.name);
    await page.getByLabel('Reservation', { exact: true }).fill(guest.reservationId);
    await page.getByLabel('Unit', { exact: true }).fill(guest.unit);
  }
  await page.getByRole('button', { name: 'New conversation' }).click();
  const log = page.getByTestId('playground-log');
  await expect(log.locator('[data-kind]')).toHaveCount(0);
  return log;
}

/** Sends a guest message and waits for it in the log. */
export async function say(page: Page, log: Locator, message: string) {
  const input = page.getByLabel('Message', { exact: true });
  await input.fill(message);
  await input.press('Enter');
  await expect(log.locator('[data-kind="user"]', { hasText: message })).toBeVisible(SLOW);
}

/** The run the agent's contract call started, from the log's "Watch the run" link. */
export async function startedRun(log: Locator, contract: string, flow: string): Promise<string> {
  const call = log.locator('[data-icon="contract"]', { hasText: `Called contract ${contract}` });
  await expect(call.first()).toContainText(
    new RegExp(`Gateway accepted event evt_[0-9a-z]{26} and started ${flow}\\.`),
    CHAIN,
  );
  const href =
    (await call.first().getByRole('link', { name: 'Watch the run' }).getAttribute('href')) ?? '';
  const runId = /\/runs\/(run_[0-9a-z]{26})$/.exec(href)?.[1] ?? '';
  expect(runId).toMatch(/^run_/);
  return runId;
}

/** Polls the run's status in the database until it is `status`. */
export async function runReaches(runId: string, status: string, timeout = CHAIN.timeout) {
  await expect
    .poll(
      () =>
        sql<{ status: string }>(`select status from runs where id = ${literal(runId)}`)[0]?.status,
      { timeout, message: `run ${runId} reaches ${status}` },
    )
    .toBe(status);
}

/** The pending approval of `runId` in the Approvals inbox, opened by a person in another browser. */
export async function openApproval(page: Page, base: string, runId: string): Promise<Locator> {
  await expect
    .poll(
      () =>
        sql<{ id: string }>(
          `select id from approvals where run_id = ${literal(runId)} and status = 'pending'`,
        )[0]?.id,
      { timeout: CHAIN.timeout, message: `approval for ${runId}` },
    )
    .toMatch(/^apr_/);
  const [{ id } = { id: '' }] = sql<{ id: string }>(
    `select id from approvals where run_id = ${literal(runId)} and status = 'pending'`,
  );
  await page.goto(`${base}/approvals?approval=${id}`);
  await expect(page.getByRole('heading', { level: 1, name: 'Approvals' })).toBeVisible(SLOW);
  await live(page);
  const detail = page.locator('[data-approval-detail]');
  await expect(detail).toContainText(`run ${runId}`, SLOW);
  return detail;
}
