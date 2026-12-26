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
const status = (local: typeof good | typeof bad, copy: typeof good | typeof bad): BackupStatus => ({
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
      offServer: true,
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

  it('emails an active Owner of that organisation and nobody else', async () => {
    const sent: EmailMessage[] = [];
    const send = async (message: EmailMessage) => void sent.push(message);
    const [problem] = [
      { part: 'off_server', kind: 'failed', since: '2026-12-24T02:22:00.000Z', reason: null },
    ];
    const job = { orgId: acme.orgId, userId: acme.userId, problems: [problem], offServer: true };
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
    const job = { orgId: other.orgId, userId: other.userId, problems: [], offServer: false };
    const refuse = async () => {
      throw Object.assign(new Error('550 backups2@nqg.example refused'), { responseCode: 550 });
    };
    await expect(deliverBackupEmail(job, refuse)).rejects.toThrow(
      'The alert email could not be sent (SMTP 550).',
    );
  });
});
