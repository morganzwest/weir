// Backup warnings against the real migrations and roles (NFR-05, ADR 0006 section 7): Owners and
// Admins hear once that backups stopped and once that they work again, another organisation's
// members never do, and an email that no longer applies is not sent.

import type { EmailMessage } from '@weir/auth/email';
import {
  closeDatabase,
  configureDatabase,
  type JobQueue,
  runMigrations,
  schema,
  withTenant,
} from '@weir/db';
import { verify } from '@weir/ledger';
import { type BackupStatus, signUpSchema } from '@weir/schemas';
import { startPostgres, type TestPostgres } from '@weir/testing';
import { and, asc, eq, inArray } from 'drizzle-orm';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { type SignUpCreated, signUpOwner } from '../identity/sign-up';
import { checkOrgBackups, deliverBackupEmail } from './backups';

const NOW = new Date('2026-12-26T10:00:00.000Z');
const at = (iso: string) => Math.floor(Date.parse(iso) / 1000);
const good = { okAt: at('2026-12-26T02:21:00Z'), failedAt: null, reason: null, since: null };
const bad = { ...good, failedAt: at('2026-12-24T02:22:00Z'), reason: 'the storage did not answer' };
const status = (local: BackupStatus['local'], copy: BackupStatus['local']): BackupStatus => ({
  format: 1,
  nightly: true,
  local,
  offServer: { ...copy, storage: 'bucket weir-backups at s3.example.com' },
});

async function signUp(organisationName: string, email: string): Promise<SignUpCreated> {
  const result = await signUpOwner(
    signUpSchema.parse({
      name: 'Morgan West',
      email,
      password: 'correct horse battery staple',
      organisationName,
    }),
    { hashPassword: async (p: string) => `test-hash:${p.length}` },
  );
  if (result.kind !== 'created') throw new Error('sign-up failed');
  return result;
}

describe('backup warnings', () => {
  let pg: TestPostgres;
  let acme: SignUpCreated;
  let other: SignUpCreated;
  let jobs: Record<string, unknown>[] = [];
  const queue = {
    send: async (_tx: unknown, name: string, data: Record<string, unknown>) => {
      jobs.push({ name, ...data });
      return 'job';
    },
  } as unknown as JobQueue;
  const tenant = (org: SignUpCreated) => ({
    orgId: org.orgId,
    workspaceIds: [org.workspaceId],
    actor: { kind: 'system', id: 'test', label: 'Test' },
  });
  const check = async (state: BackupStatus) => {
    jobs = [];
    return checkOrgBackups(acme.orgId, state, NOW, { queue });
  };

  beforeAll(async () => {
    pg = await startPostgres({ migrate: runMigrations });
    await configureDatabase({ appUrl: pg.appUrl, ownerUrl: pg.ownerUrl });
    acme = await signUp('Acme Hotels', 'backups1@nqg.example');
    other = await signUp('Bravo Stays', 'backups2@nqg.example');
  });
  afterAll(async () => {
    await closeDatabase();
    await pg?.stop();
  });

  it('says nothing while backups work', async () => {
    expect(await check(status(good, good))).toBe('unchanged');
    expect(jobs).toEqual([]);
  });

  it('tells people once when a part stops, again when the other stops too, and once at the end', async () => {
    expect(await check(status(good, bad))).toBe('failed');
    expect(jobs).toHaveLength(1);
    expect(jobs[0]).toMatchObject({
      name: 'backups.email',
      orgId: acme.orgId,
      userId: acme.userId,
      working: ['local'],
      problems: [{ part: 'off_server', kind: 'failed' }],
    });
    expect(await check(status(good, bad))).toBe('unchanged');
    expect(jobs).toEqual([]);

    expect(await check(status(bad, bad))).toBe('failed');
    expect(jobs[0]?.problems).toHaveLength(2);
    expect(await check(status(good, bad))).toBe('partly_recovered');
    expect(jobs).toEqual([]);

    expect(await check(status(good, good))).toBe('recovered');
    expect(jobs).toHaveLength(1);
    expect(jobs[0]?.problems).toEqual([]);
    expect(await check(status(good, good))).toBe('unchanged');

    const entries = await withTenant(tenant(acme), (tx) =>
      tx
        .select({ type: schema.ledgerEntries.type, subject: schema.ledgerEntries.subject })
        .from(schema.ledgerEntries)
        .where(
          and(
            eq(schema.ledgerEntries.workspaceId, acme.workspaceId),
            inArray(schema.ledgerEntries.type, ['backup.failed', 'backup.recovered']),
          ),
        )
        .orderBy(asc(schema.ledgerEntries.seq)),
    );
    expect(entries.map((e) => `${e.type} ${(e.subject as { id: string }).id}`)).toEqual([
      'backup.failed off_server',
      'backup.failed local',
      'backup.recovered local',
      'backup.recovered off_server',
    ]);
    expect((await verify(tenant(acme), acme.workspaceId)).ok).toBe(true);
  });

  it('tells two checks at the same moment only once', async () => {
    jobs = [];
    const both = await Promise.all(
      [1, 2].map(() => checkOrgBackups(acme.orgId, status(good, bad), NOW, { queue })),
    );
    expect(both.sort()).toEqual(['failed', 'unchanged']);
    expect(jobs).toHaveLength(1);
  });

  it('does not call a backup working because nobody expects it any more', async () => {
    // Still failing from the test before. Disconnected, then nightly backups turned off.
    const disconnected = { ...status(good, bad), offServer: null };
    const off = { ...status(good, { ...bad, failedAt: null, reason: null }), nightly: false };
    for (const state of [disconnected, off]) {
      expect(await check(state)).toBe('unchanged');
      expect(jobs).toEqual([]);
    }
    // Turned on again with nothing newer than the failure: not news either.
    const old = { ...good, okAt: at('2026-12-23T02:22:00Z'), since: at('2026-12-26T09:00:00Z') };
    expect(await check(status(good, old))).toBe('unchanged');
    // Other storage that fails is a new problem, and a newer copy solves it.
    expect(await check(status(good, { ...bad, failedAt: at('2026-12-26T09:30:00Z') }))).toBe(
      'failed',
    );
    expect(jobs).toHaveLength(1);
    expect(await check(status(good, { ...good, okAt: at('2026-12-26T09:45:00Z') }))).toBe(
      'recovered',
    );
    expect(jobs).toHaveLength(1);
    expect(await check(status(good, bad))).toBe('failed');
  });

  it('records and sends nothing when a problem ends because backups are no longer expected', async () => {
    const recovered = async () =>
      withTenant(tenant(acme), (tx) =>
        tx
          .select({ seq: schema.ledgerEntries.seq })
          .from(schema.ledgerEntries)
          .where(eq(schema.ledgerEntries.type, 'backup.recovered')),
      );
    const missing = { ...good, okAt: at('2026-12-23T02:22:00Z') };
    const newer = { ...good, okAt: at('2026-12-26T09:50:00Z') };
    for (const problem of [bad, missing]) {
      for (const part of ['local', 'off_server'] as const) {
        const now = (state: BackupStatus['local']) =>
          part === 'local' ? status(state, newer) : status(newer, state);
        await check(status(newer, newer));
        expect(await check(now(problem))).toBe('failed');
        const before = await recovered();
        // The timer is turned off. A failure stays a failure; a missed night is no longer missed.
        const ended = { ...now({ ...problem, failedAt: null, reason: null }), nightly: false };
        const states: BackupStatus[] = [{ ...now(problem), nightly: false }, ended];
        if (part === 'off_server') states.push({ ...now(problem), offServer: null });
        for (const state of states) {
          expect(await check(state)).toBe('unchanged');
          expect(jobs).toEqual([]);
        }
        expect(await recovered()).toEqual(before);
        // Only a newer backup is news.
        expect(await check(now(newer))).toBe('recovered');
        expect(jobs).toHaveLength(1);
        expect(await recovered()).toHaveLength(before.length + 1);
      }
    }
    expect(await check(status(good, bad))).toBe('failed');
  });

  it('drops an email that newer news has overtaken', async () => {
    const send = async () => {
      throw new Error('must not be sent');
    };
    const [failure] = jobs; // from the test before, still waiting for the mail server
    const { name: _name, ...failedJob } = failure as { name: string };
    expect(await check(status(good, good))).toBe('recovered');
    const { name: _other, ...recoveredJob } = jobs[0] as { name: string };
    expect(await deliverBackupEmail(failedJob, send)).toBe('skipped');
    expect(await check(status(good, bad))).toBe('failed');
    expect(await deliverBackupEmail(recoveredJob, send)).toBe('skipped');
  });

  it('emails an active Owner of that organisation and nobody else', async () => {
    const sent: EmailMessage[] = [];
    const send = async (message: EmailMessage) => void sent.push(message);
    const [problem] = [
      { part: 'off_server', kind: 'failed', since: '2026-12-24T02:22:00.000Z', reason: null },
    ];
    const job = {
      orgId: acme.orgId,
      userId: acme.userId,
      problems: [problem],
      working: [],
      seq: 1,
    };
    expect(await deliverBackupEmail(job, send)).toBe('delivered');
    expect(sent[0]).toMatchObject({
      to: 'backups1@nqg.example',
      subject: 'Weir backups are not working',
    });
    expect(sent[0]?.text).toContain('has failed since 24 December.');

    expect(await deliverBackupEmail({ ...job, userId: other.userId }, send)).toBe('skipped');
    expect(await deliverBackupEmail({ ...job, extra: 1 }, send)).toBe('skipped');
    await withTenant(tenant(acme), (tx) =>
      tx
        .update(schema.members)
        .set({ role: 'viewer' })
        .where(eq(schema.members.userId, acme.userId)),
    );
    expect(await deliverBackupEmail(job, send)).toBe('skipped');
    expect(await check(status(good, good))).toBe('recovered');
    expect(jobs).toEqual([]);
    expect(sent).toHaveLength(1);
  });

  it('never repeats the address of a failed email', async () => {
    const job = { orgId: other.orgId, userId: other.userId, problems: [], working: [], seq: 1 };
    const refuse = async () => {
      throw Object.assign(new Error('550 backups2@nqg.example refused'), { responseCode: 550 });
    };
    await expect(deliverBackupEmail(job, refuse)).rejects.toThrow(
      'The alert email could not be sent (SMTP 550).',
    );
  });
});
