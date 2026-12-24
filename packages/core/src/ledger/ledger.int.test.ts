// Audit ledger page services against the real migrations and roles (BUILD_PLAN T1.9, SPEC
// FR-90..94, SEC-01, D-09, D-76, D-92). Acceptance: verification passes on seeded data and fails
// on a tampered row. Also: search, type groups and keyset pagination, the per-entry check, the
// JSON Lines export and its `ledger.exported` record, and tenant isolation.

import {
  closeDatabase,
  configureDatabase,
  newId,
  runMigrations,
  type TenantCtx,
  type WorkspaceId,
  withTenant,
} from '@weir/db';
import { append, GENESIS_HASH } from '@weir/ledger';
import {
  Conflict,
  DEFAULT_LEDGER_VIEW,
  Forbidden,
  type LedgerEntryType,
  type LedgerView,
  NotFound,
  signUpSchema,
} from '@weir/schemas';
import { startPostgres, type TestPostgres } from '@weir/testing';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { type SignUpCreated, signUpOwner } from '../identity/sign-up';
import { exportLedgerView } from './export';
import { getLedgerEntry, type LedgerReader, listLedgerEntries } from './list';
import { verifyLedgerIntegrity } from './verify';

const hashPassword = async (password: string) => `test-hash:${password.length}`;

let counter = 0;
async function signUp(organisationName: string): Promise<SignUpCreated> {
  counter += 1;
  const result = await signUpOwner(
    signUpSchema.parse({
      name: 'Morgan West',
      email: `ledger${counter}@nqg.example`,
      password: 'correct horse battery staple',
      organisationName,
      terms: true,
    }),
    { hashPassword },
  );
  if (result.kind !== 'created') throw new Error('sign-up failed');
  return result;
}

function readerOf(created: SignUpCreated, role = 'viewer'): LedgerReader {
  return {
    tenant: {
      orgId: created.orgId,
      workspaceIds: [created.workspaceId],
      userId: created.userId,
      actor: { kind: 'user', id: created.userId, label: 'Morgan West' },
    },
    role,
  };
}

const view = (patch: Partial<LedgerView> = {}): LedgerView => ({
  ...DEFAULT_LEDGER_VIEW,
  ...patch,
});

/** Appends `count` entries of `type` the way services do, inside withTenant(). */
async function seed(
  tenant: TenantCtx,
  workspaceId: WorkspaceId,
  count: number,
  type: LedgerEntryType = 'event.received',
  summary = (n: number) => `Event ${n} received`,
): Promise<void> {
  await withTenant(tenant, async (tx) => {
    for (let n = 1; n <= count; n += 1) {
      await append(tx, tenant, {
        workspaceId,
        type,
        actor: { kind: 'api', id: 'key_seed', label: 'Seed key' },
        subject: { kind: 'event', id: newId('evt') },
        correlationId: newId('cor'),
        summary: summary(n),
        payload: { n, guest: { name: 'Zoë Ünal' } },
      });
    }
  });
}

async function collect(lines: () => AsyncGenerator<string>): Promise<string[]> {
  let text = '';
  for await (const chunk of lines()) text += chunk;
  return text.split('\n').filter((line) => line !== '');
}

describe('ledger page services', () => {
  let pg: TestPostgres;
  let alpha: SignUpCreated;
  let beta: SignUpCreated;
  /** Entries sign-up wrote before the seed. */
  let base: number;

  /** Tampers as the superuser with triggers off, as an attacker with database access could. */
  const tamper = (statement: string) =>
    pg.psql(`set session_replication_role = replica; ${statement}`);

  beforeAll(async () => {
    pg = await startPostgres({ migrate: runMigrations });
    await configureDatabase({ appUrl: pg.appUrl, ownerUrl: pg.ownerUrl });
    alpha = await signUp('Alpha Hotels');
    beta = await signUp('Beta Resorts');
    const first = await listLedgerEntries(readerOf(alpha), alpha.workspaceId, view());
    base = first.total;
    await seed(readerOf(alpha).tenant, alpha.workspaceId, 120);
    await seed(
      readerOf(alpha).tenant,
      alpha.workspaceId,
      3,
      'approval.granted',
      (n) => `Approval ${n} granted by duty manager`,
    );
  });

  afterAll(async () => {
    await closeDatabase();
    await pg?.stop();
  });

  describe('list', () => {
    it('shows the newest 50 entries first with exact counts', async () => {
      const page = await listLedgerEntries(readerOf(alpha), alpha.workspaceId, view());
      const total = base + 123;
      expect(page).toMatchObject({
        total,
        capped: false,
        page: 1,
        pages: Math.ceil(total / 50),
        hasNewer: false,
        hasOlder: true,
        before: null,
        after: null,
      });
      expect(page.entries).toHaveLength(50);
      expect(page.entries[0]?.seq).toBe(total);
      expect(page.entries.map((e) => e.seq)).toEqual(
        Array.from({ length: 50 }, (_, i) => total - i),
      );
      expect(page.entries[0]?.ts).toMatch(/^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d\.\d{3}Z$/);
      expect(page.entries[0]).not.toHaveProperty('payload');
    });

    it('pages older and newer with seq cursors', async () => {
      const total = base + 123;
      const first = await listLedgerEntries(readerOf(alpha), alpha.workspaceId, view());
      const oldest = first.entries.at(-1)?.seq ?? 0;
      const second = await listLedgerEntries(
        readerOf(alpha),
        alpha.workspaceId,
        view({ before: oldest }),
      );
      expect(second).toMatchObject({ page: 2, hasNewer: true, hasOlder: true, before: oldest });
      expect(second.entries[0]?.seq).toBe(oldest - 1);

      const third = await listLedgerEntries(
        readerOf(alpha),
        alpha.workspaceId,
        view({ before: second.entries.at(-1)?.seq ?? 0 }),
      );
      expect(third.hasOlder).toBe(false);
      expect(third.entries.at(-1)?.seq).toBe(1);
      expect(third.page).toBe(Math.ceil(total / 50));

      const back = await listLedgerEntries(
        readerOf(alpha),
        alpha.workspaceId,
        view({ after: third.entries[0]?.seq ?? 0 }),
      );
      expect(back.entries.map((e) => e.seq)).toEqual(second.entries.map((e) => e.seq));
      expect(back).toMatchObject({ page: 2, hasNewer: true, after: third.entries[0]?.seq });

      // A newer page that reaches the head becomes the newest page.
      const top = await listLedgerEntries(
        readerOf(alpha),
        alpha.workspaceId,
        view({ after: second.entries[0]?.seq ?? 0 }),
      );
      expect(top).toMatchObject({ page: 1, hasNewer: false, after: null, before: null });
      expect(top.entries[0]?.seq).toBe(total);
    });

    it('filters by type group', async () => {
      const page = await listLedgerEntries(
        readerOf(alpha),
        alpha.workspaceId,
        view({ type: 'people' }),
      );
      expect(page.total).toBe(3);
      expect(page.entries.every((e) => e.type === 'approval.granted')).toBe(true);
      expect(page).toMatchObject({ hasOlder: false, hasNewer: false, page: 1, pages: 1 });
    });

    it('searches summary, actor, subject, correlation, hash and entry number', async () => {
      const reader = readerOf(alpha);
      const all = await listLedgerEntries(reader, alpha.workspaceId, view());
      const sample = all.entries[10];
      if (!sample?.correlationId) throw new Error('expected a seeded entry');

      const bySummary = await listLedgerEntries(reader, alpha.workspaceId, view({ q: 'DUTY MAN' }));
      expect(bySummary.total).toBe(3);
      const byActor = await listLedgerEntries(reader, alpha.workspaceId, view({ q: 'seed key' }));
      expect(byActor.total).toBe(123);
      const bySubject = await listLedgerEntries(
        reader,
        alpha.workspaceId,
        view({ q: sample.subject.id }),
      );
      expect(bySubject.entries.map((e) => e.seq)).toEqual([sample.seq]);
      const byCorrelation = await listLedgerEntries(
        reader,
        alpha.workspaceId,
        view({ q: sample.correlationId }),
      );
      expect(byCorrelation.entries.map((e) => e.seq)).toEqual([sample.seq]);
      const byHash = await listLedgerEntries(
        reader,
        alpha.workspaceId,
        view({ q: sample.hash.slice(0, 16) }),
      );
      expect(byHash.entries.map((e) => e.seq)).toContain(sample.seq);
      const bySeq = await listLedgerEntries(
        reader,
        alpha.workspaceId,
        view({ q: `#${sample.seq}` }),
      );
      expect(bySeq.entries.map((e) => e.seq)).toContain(sample.seq);
    });

    it('takes LIKE wildcards literally', async () => {
      const page = await listLedgerEntries(readerOf(alpha), alpha.workspaceId, view({ q: '%' }));
      expect(page.total).toBe(0);
      expect(page.entries).toEqual([]);
      expect(page).toMatchObject({ hasOlder: false, hasNewer: false });
    });

    it('never shows another tenant’s entries', async () => {
      const page = await listLedgerEntries(readerOf(beta), beta.workspaceId, view({ q: 'Seed' }));
      expect(page.total).toBe(0);
      await expect(
        listLedgerEntries(readerOf(beta), alpha.workspaceId, view()),
      ).rejects.toBeInstanceOf(NotFound);
      // A forged context for the other organisation's workspace still sees nothing (RLS).
      const forged: LedgerReader = {
        role: 'owner',
        tenant: { ...readerOf(beta).tenant, workspaceIds: [alpha.workspaceId] },
      };
      const leaked = await listLedgerEntries(forged, alpha.workspaceId, view());
      expect(leaked).toMatchObject({ total: 0, entries: [] });
    });

    it('refuses roles outside the matrix', async () => {
      await expect(
        listLedgerEntries(readerOf(alpha, 'guest'), alpha.workspaceId, view()),
      ).rejects.toBeInstanceOf(Forbidden);
    });
  });

  describe('entry sheet', () => {
    it('returns an entry with its payload and a passing check', async () => {
      const detail = await getLedgerEntry(readerOf(alpha), alpha.workspaceId, base + 5);
      expect(detail.entry).toMatchObject({ seq: base + 5, type: 'event.received' });
      expect(detail.entry.payload).toEqual({ n: 5, guest: { name: 'Zoë Ünal' } });
      expect(detail.check).toEqual({ ok: true, reasons: [] });
      const first = await getLedgerEntry(readerOf(alpha), alpha.workspaceId, 1);
      expect(first.entry.prevHash).toBe(GENESIS_HASH);
      expect(first.check.ok).toBe(true);
    });

    it('answers not found for unknown entries and other tenants', async () => {
      await expect(
        getLedgerEntry(readerOf(alpha), alpha.workspaceId, 999_999),
      ).rejects.toBeInstanceOf(NotFound);
      await expect(getLedgerEntry(readerOf(beta), alpha.workspaceId, 1)).rejects.toBeInstanceOf(
        NotFound,
      );
    });
  });

  describe('export', () => {
    it('streams the view as JSON Lines, oldest first, and records ledger.exported first', async () => {
      const reader = readerOf(alpha);
      const exported = await exportLedgerView(reader, alpha.workspaceId, view({ type: 'people' }), {
        batchSize: 2,
      });
      expect(exported.count).toBe(3);
      expect(exported.recorded).toMatchObject({
        type: 'ledger.exported',
        actor: { kind: 'user', label: 'Morgan West' },
        subject: { kind: 'ledger', id: alpha.workspaceId },
        summary: 'Exported 3 ledger entries',
        payload: {
          filter: { q: null, type: 'people' },
          rows: 3,
          upToSeq: exported.upToSeq,
          format: 'jsonl',
        },
      });
      expect(exported.recorded.seq).toBe(exported.upToSeq + 1);

      const lines = (await collect(exported.lines)).map((line) => JSON.parse(line));
      expect(lines).toHaveLength(3);
      expect(lines.map((l) => l.seq)).toEqual([...lines.map((l) => l.seq)].sort((x, y) => x - y));
      expect(Object.keys(lines[0])).toEqual([
        'seq',
        'ts',
        'type',
        'actor',
        'subject',
        'correlationId',
        'summary',
        'payloadHash',
        'prevHash',
        'hash',
        'redacted',
      ]);
      expect(JSON.stringify(lines)).not.toContain('Zoë');
    });

    it('exports the whole ledger up to the head it started at', async () => {
      const reader = readerOf(alpha);
      const exported = await exportLedgerView(reader, alpha.workspaceId, view(), {
        batchSize: 40,
      });
      // Appended after the export started: not in the file.
      await seed(reader.tenant, alpha.workspaceId, 1);
      const lines = (await collect(exported.lines)).map((line) => JSON.parse(line));
      expect(lines).toHaveLength(exported.count);
      expect(exported.count).toBe(exported.upToSeq);
      expect(lines.map((l) => l.seq)).toEqual(
        Array.from({ length: exported.upToSeq }, (_, i) => i + 1),
      );
      // Every link in the file checks out against the previous line.
      for (let i = 1; i < lines.length; i += 1) {
        expect(lines[i].prevHash).toBe(lines[i - 1].hash);
      }
    });
  });

  describe('verify integrity (acceptance)', () => {
    it('passes on seeded data and records ledger.verified', async () => {
      const reader = readerOf(alpha);
      const progress: number[] = [];
      const result = await verifyLedgerIntegrity(reader, alpha.workspaceId, {
        batchSize: 25,
        onProgress: (p) => progress.push(p.checked),
      });
      expect(result).toMatchObject({ ok: true, failures: 0, firstBreak: null });
      expect(result.anchor).toBe(GENESIS_HASH);
      expect(progress.length).toBeGreaterThan(1);
      expect(progress.at(-1)).toBe(result.count);
      expect(result.recorded).toMatchObject({
        type: 'ledger.verified',
        seq: result.count + 1,
        summary: `Integrity check: ${result.count} entries, 0 failures`,
        subject: { kind: 'ledger', id: alpha.workspaceId },
      });
    });

    it('allows one verification per workspace at a time', async () => {
      const reader = readerOf(beta);
      const first = verifyLedgerIntegrity(reader, beta.workspaceId);
      await expect(verifyLedgerIntegrity(reader, beta.workspaceId)).rejects.toBeInstanceOf(
        Conflict,
      );
      await expect(first).resolves.toMatchObject({ ok: true });
    });

    it('records nothing when aborted', async () => {
      const reader = readerOf(beta);
      const before = await listLedgerEntries(reader, beta.workspaceId, view());
      const controller = new AbortController();
      controller.abort(new Error('client went away'));
      await expect(
        verifyLedgerIntegrity(reader, beta.workspaceId, { signal: controller.signal }),
      ).rejects.toThrow('client went away');
      const after = await listLedgerEntries(reader, beta.workspaceId, view());
      expect(after.total).toBe(before.total);
    });

    it('fails on a tampered row, names the first break and flags the entry in the sheet', async () => {
      const reader = readerOf(alpha);
      const seq = base + 7;
      await tamper(
        `update ledger_entries set payload = '{"n":7,"guest":{"name":"Someone else"}}' where workspace_id = '${alpha.workspaceId}' and seq = ${seq}`,
      );
      const result = await verifyLedgerIntegrity(reader, alpha.workspaceId, { batchSize: 50 });
      expect(result.ok).toBe(false);
      expect(result.failures).toBe(1);
      expect(result.firstBreak).toEqual({ seq, reasons: ['payload_hash_mismatch'] });
      expect(result.recorded?.summary).toBe(`Integrity check: ${result.count} entries, 1 failures`);

      const sheet = await getLedgerEntry(reader, alpha.workspaceId, seq);
      expect(sheet.check).toEqual({ ok: false, reasons: ['payload_hash_mismatch'] });
      const neighbour = await getLedgerEntry(reader, alpha.workspaceId, seq + 1);
      expect(neighbour.check.ok).toBe(true);
    });

    it('flags a rewritten hash and the broken link after it', async () => {
      const reader = readerOf(alpha);
      const seq = base + 20;
      await tamper(
        `update ledger_entries set hash = '${'f'.repeat(64)}' where workspace_id = '${alpha.workspaceId}' and seq = ${seq}`,
      );
      const result = await verifyLedgerIntegrity(reader, alpha.workspaceId);
      expect(result.failures).toBe(3);
      const sheet = await getLedgerEntry(reader, alpha.workspaceId, seq + 1);
      expect(sheet.check).toEqual({ ok: false, reasons: ['prev_hash_mismatch'] });
    });

    it('flags a deleted entry as a gap in the sheet', async () => {
      const reader = readerOf(alpha);
      const seq = base + 40;
      await tamper(
        `delete from ledger_entries where workspace_id = '${alpha.workspaceId}' and seq = ${seq}`,
      );
      const sheet = await getLedgerEntry(reader, alpha.workspaceId, seq + 1);
      expect(sheet.check.ok).toBe(false);
      expect(sheet.check.reasons).toContain('seq_gap');
    });
  });
});
