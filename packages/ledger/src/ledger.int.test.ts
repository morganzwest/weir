// Ledger against the real infra/postgres image, roles and migrations (BUILD_PLAN T1.4, SPEC
// FR-90..92, §6.5, SEC-01). Covers the acceptance criterion (10,000 appends from 20 concurrent
// transactions give a gapless, valid chain), DB-versus-application hash agreement, tamper
// detection, append-only enforcement, redaction and tenant isolation.

import {
  closeDatabase,
  configureDatabase,
  newId,
  type OrgId,
  runMigrations,
  type TenantCtx,
  type WorkspaceId,
  withTenant,
} from '@weir/db';
import type { LedgerEntry } from '@weir/schemas';
import { NotFound } from '@weir/schemas';
import { startPostgres, type TestPostgres } from '@weir/testing';
import { sql } from 'drizzle-orm';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { append, type LedgerInput } from './append';
import { entryHash, GENESIS_HASH, payloadHash } from './hash';
import { redact } from './redact';
import { verifyEntry } from './verifier';
import { verify } from './verify';

const actor = { kind: 'human', id: 'usr_test', label: 'Sam Tester' };

/** Walks the cause chain (Drizzle wraps driver errors) to the Postgres SQLSTATE. */
function sqlState(error: unknown): string | undefined {
  let current: unknown = error;
  while (current instanceof Error) {
    const code = (current as { code?: unknown }).code;
    if (typeof code === 'string' && /^[0-9A-Z]{5}$/.test(code)) return code;
    current = current.cause;
  }
  return undefined;
}

async function failure(promise: Promise<unknown>): Promise<string | undefined> {
  try {
    await promise;
  } catch (error) {
    return sqlState(error);
  }
  throw new Error('Expected the statement to fail.');
}

const INSUFFICIENT_PRIVILEGE = '42501';

interface Tenant {
  orgId: OrgId;
  workspaceIds: WorkspaceId[];
  ctx: TenantCtx;
}

/** Workspaces handed out to tests, so each test gets its own chain. */
async function makeTenant(name: string, workspaceCount: number): Promise<Tenant> {
  const orgId = newId('org');
  const workspaceIds = Array.from({ length: workspaceCount }, () => newId('ws'));
  const ctx: TenantCtx = { orgId, workspaceIds, actor };
  // Plain SQL on the T0.3 columns only, so the seed does not depend on later schema changes.
  await withTenant(ctx, async (tx) => {
    await tx.execute(
      sql`insert into organisations (id, name, slug) values (${orgId}, ${name}, ${`${name}-${orgId}`})`,
    );
    for (const [i, id] of workspaceIds.entries()) {
      await tx.execute(
        sql`insert into workspaces (id, org_id, name) values (${id}, ${orgId}, ${`Workspace ${i + 1}`})`,
      );
    }
  });
  return { orgId, workspaceIds, ctx };
}

function entry(
  workspaceId: WorkspaceId,
  n: number,
  payload?: Record<string, unknown>,
): LedgerInput {
  return {
    workspaceId,
    type: 'event.received',
    actor: { kind: 'api', id: 'key_test', label: 'Test key' },
    subject: { kind: 'event', id: newId('evt') },
    correlationId: newId('cor'),
    summary: `Event ${n} received`,
    payload: payload ?? { n, guest: { name: 'Zoë Ünal', note: 'Late arrival 😀' } },
  };
}

async function appendMany(ctx: TenantCtx, ws: WorkspaceId, count: number): Promise<LedgerEntry[]> {
  return withTenant(ctx, async (tx) => {
    const out: LedgerEntry[] = [];
    for (let i = 1; i <= count; i += 1) out.push(await append(tx, ctx, entry(ws, i)));
    return out;
  });
}

/** Recomputes an entry's hash in the application, from the row the database returned. */
function appHash(e: LedgerEntry): string {
  return entryHash({
    prevHash: e.prevHash,
    seq: e.seq,
    tsEpochMs: Date.parse(e.ts),
    type: e.type,
    subjectId: e.subject.id,
    payloadHash: e.payloadHash,
  });
}

describe('ledger', () => {
  let pg: TestPostgres;
  let a: Tenant;
  let b: Tenant;
  let nextWs = 0;
  /** A fresh, empty workspace of tenant A. */
  const freshWorkspace = (): WorkspaceId => {
    const ws = a.workspaceIds[nextWs];
    nextWs += 1;
    if (!ws) throw new Error('Out of test workspaces; raise the count in beforeAll.');
    return ws;
  };

  /** Runs SQL as `role` with tenant A's settings, outside withTenant. */
  const asRole = (role: 'weir_owner' | 'weir_app', ws: WorkspaceId, statement: string) =>
    pg.psql(
      `select set_config('app.org_id', '${a.orgId}', false), set_config('app.workspace_ids', '${ws}', false); ${statement}`,
      role,
    );

  /** Tampers as the superuser with triggers off, as an attacker with database access could. */
  const tamper = (statement: string) =>
    pg.psql(`set session_replication_role = replica; ${statement}`);

  beforeAll(async () => {
    pg = await startPostgres({ migrate: runMigrations });
    await configureDatabase({ appUrl: pg.appUrl, ownerUrl: pg.ownerUrl, poolMax: 25 });
    a = await makeTenant('acme', 40);
    b = await makeTenant('bravo', 1);
  });

  afterAll(async () => {
    await closeDatabase();
    await pg?.stop();
  });

  describe('append', () => {
    it('chains entries from the genesis hash with gapless seq', async () => {
      const ws = freshWorkspace();
      const entries = await appendMany(a.ctx, ws, 3);
      expect(entries.map((e) => e.seq)).toEqual([1, 2, 3]);
      expect(entries[0]?.prevHash).toBe(GENESIS_HASH);
      expect(entries[1]?.prevHash).toBe(entries[0]?.hash);
      expect(entries[2]?.prevHash).toBe(entries[1]?.hash);
    });

    it('computes in Postgres the same hash the application recomputes (SPEC §6.5)', async () => {
      const ws = freshWorkspace();
      const entries = await appendMany(a.ctx, ws, 5);
      for (const e of entries) {
        expect(e.hash).toBe(appHash(e));
        expect(e.payloadHash).toBe(payloadHash(e.payload));
        expect(verifyEntry(e)).toEqual({ ok: true, reasons: [] });
      }
    });

    it('stores what was appended, with ts in UTC milliseconds that never go backwards', async () => {
      const ws = freshWorkspace();
      const input = entry(ws, 1);
      const [first, second] = await withTenant(a.ctx, async (tx) => [
        await append(tx, a.ctx, input),
        await append(tx, a.ctx, entry(ws, 2)),
      ]);
      expect(first).toMatchObject({
        orgId: a.orgId,
        workspaceId: ws,
        type: input.type,
        actor: input.actor,
        subject: input.subject,
        correlationId: input.correlationId,
        summary: input.summary,
        payload: input.payload,
        redacted: false,
      });
      expect(first?.ts).toMatch(/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/);
      expect(Date.parse(second?.ts ?? '')).toBeGreaterThanOrEqual(Date.parse(first?.ts ?? ''));
    });

    it('round-trips awkward JSON so stored payloads still match their digest', async () => {
      const ws = freshWorkspace();
      const payloads: Record<string, unknown>[] = [
        {
          numbers: [
            JSON.parse('333333333.33333329') as number,
            1e30,
            4.5,
            0.002,
            1e-27,
            -0,
            1e21,
            2 ** 53,
          ],
        },
        { '€': 1, '\r': 2, דּ: 3, '1': 4, '😀': 5, '\u0080': 6 },
        { text: 'line\nbreak   tab\t quote" backslash\\ slash/', empty: '' },
        { nested: { deep: [{ a: [null, true, false] }, []], z: {} } },
        { skipped: undefined, kept: 1 },
        {},
      ];
      const stored = await withTenant(a.ctx, async (tx) => {
        const out: LedgerEntry[] = [];
        for (const [i, payload] of payloads.entries()) {
          out.push(await append(tx, a.ctx, entry(ws, i, payload)));
        }
        return out;
      });
      for (const e of stored) expect(payloadHash(e.payload)).toBe(e.payloadHash);
      const result = await verify(a.ctx, ws, { record: false });
      expect(result).toMatchObject({ ok: true, count: payloads.length });
    });

    it('rolls back with the caller’s transaction and leaves no gap', async () => {
      const ws = freshWorkspace();
      await appendMany(a.ctx, ws, 2);
      await expect(
        withTenant(a.ctx, async (tx) => {
          await append(tx, a.ctx, entry(ws, 3));
          throw new Error('state change failed');
        }),
      ).rejects.toThrow('state change failed');
      const [next] = await appendMany(a.ctx, ws, 1);
      expect(next?.seq).toBe(3);
    });
  });

  describe('concurrency', () => {
    it('gives 10,000 appends from 20 concurrent transactions a gapless seq and a valid chain', async () => {
      const ws = freshWorkspace();
      const perTx = 500;
      const results = await Promise.all(
        Array.from({ length: 20 }, () => appendMany(a.ctx, ws, perTx)),
      );
      const all = results.flat();
      expect(all).toHaveLength(10_000);
      const seqs = all.map((e) => e.seq).sort((x, y) => x - y);
      expect(seqs).toEqual(Array.from({ length: 10_000 }, (_, i) => i + 1));
      for (const e of all) expect(e.hash).toBe(appHash(e));

      const progress: number[] = [];
      const result = await verify(a.ctx, ws, {
        record: false,
        onProgress: (p) => progress.push(p.checked),
      });
      expect(result).toMatchObject({
        ok: true,
        count: 10_000,
        failures: 0,
        headSeq: 10_000,
        anchor: GENESIS_HASH,
        firstBreak: null,
      });
      expect(result.head).toBe(all.find((e) => e.seq === 10_000)?.hash);
      // Streamed in batches of 5,000.
      expect(progress).toEqual([5000, 10_000]);
    });

    it('stays gapless when concurrent single-entry transactions roll back', async () => {
      const ws = freshWorkspace();
      class Rollback extends Error {}
      let committed = 0;
      await Promise.all(
        Array.from({ length: 20 }, async (_, worker) => {
          for (let i = 0; i < 25; i += 1) {
            const rollback = (worker + i) % 4 === 0;
            try {
              await withTenant(a.ctx, async (tx) => {
                await append(tx, a.ctx, entry(ws, i));
                if (rollback) throw new Rollback();
              });
              committed += 1;
            } catch (error) {
              if (!(error instanceof Rollback)) throw error;
            }
          }
        }),
      );
      const result = await verify(a.ctx, ws, { record: false, batchSize: 7 });
      expect(result).toMatchObject({ ok: true, count: committed, headSeq: committed });
    });

    it('keeps workspace chains independent', async () => {
      const [w1, w2] = [freshWorkspace(), freshWorkspace()];
      const [x, y] = await Promise.all([appendMany(a.ctx, w1, 50), appendMany(a.ctx, w2, 50)]);
      expect(x.map((e) => e.seq)).toEqual(y.map((e) => e.seq));
      expect(x[0]?.prevHash).toBe(GENESIS_HASH);
      expect(y[0]?.prevHash).toBe(GENESIS_HASH);
    });

    it('refuses to append outside READ COMMITTED, where the head read could race', async () => {
      const ws = freshWorkspace();
      await expect(
        pg.psql(
          `begin isolation level repeatable read;
           select set_config('app.org_id', '${a.orgId}', true), set_config('app.workspace_ids', '${ws}', true);
           select ledger_append('${a.orgId}', '${ws}', 'event.received', '{"kind":"api","id":"k","label":"K"}',
             '{"kind":"event","id":"evt_x"}', null, 'x', '{}', '${GENESIS_HASH}');
           commit;`,
          'weir_app',
        ),
      ).rejects.toThrow('READ COMMITTED');
    });
  });

  describe('verify', () => {
    it('records the result as ledger.verified (FR-92)', async () => {
      const ws = freshWorkspace();
      const entries = await appendMany(a.ctx, ws, 3);
      const result = await verify(a.ctx, ws);
      expect(result).toMatchObject({ ok: true, count: 3, head: entries[2]?.hash });
      expect(result.recorded).toMatchObject({
        seq: 4,
        type: 'ledger.verified',
        actor,
        subject: { kind: 'ledger', id: ws },
        summary: 'Integrity check: 3 entries, 0 failures',
        payload: {
          ok: true,
          count: 3,
          failures: 0,
          head: entries[2]?.hash,
          headSeq: 3,
          anchor: GENESIS_HASH,
          firstBreak: null,
        },
      });
      // The recorded entry is itself part of a valid chain.
      expect((await verify(a.ctx, ws, { record: false })).count).toBe(4);
    });

    it('reports an empty ledger as intact', async () => {
      const ws = freshWorkspace();
      expect(await verify(a.ctx, ws, { record: false })).toEqual({
        ok: true,
        count: 0,
        failures: 0,
        head: null,
        headSeq: null,
        anchor: null,
        firstBreak: null,
        recorded: null,
      });
    });

    it('refuses a workspace outside the tenant context', async () => {
      await expect(verify(a.ctx, b.workspaceIds[0] as WorkspaceId)).rejects.toBeInstanceOf(
        NotFound,
      );
    });

    it('stops between batches when aborted', async () => {
      const ws = freshWorkspace();
      await appendMany(a.ctx, ws, 3);
      const controller = new AbortController();
      await expect(
        verify(a.ctx, ws, {
          record: false,
          batchSize: 1,
          onProgress: () => controller.abort(new Error('cancelled')),
          signal: controller.signal,
        }),
      ).rejects.toThrow('cancelled');
    });
  });

  describe('tamper detection', () => {
    const where = (ws: WorkspaceId, seq: number) => `where workspace_id = '${ws}' and seq = ${seq}`;

    it.each([
      [
        'a rewritten payload',
        (ws: WorkspaceId) =>
          `update ledger_entries set payload = '{"n":3,"guest":"someone else"}' ${where(ws, 3)}`,
        { seq: 3, reasons: ['payload_hash_mismatch'] },
        1,
      ],
      [
        'a rewritten payload with a matching new digest',
        (ws: WorkspaceId) =>
          `update ledger_entries set payload = '{}', payload_hash = '${payloadHash({})}' ${where(ws, 3)}`,
        { seq: 3, reasons: ['hash_mismatch'] },
        1,
      ],
      [
        'a rewritten type',
        (ws: WorkspaceId) => `update ledger_entries set type = 'event.blocked' ${where(ws, 2)}`,
        { seq: 2, reasons: ['hash_mismatch'] },
        1,
      ],
      [
        'a rewritten subject',
        (ws: WorkspaceId) =>
          `update ledger_entries set subject = '{"kind":"event","id":"evt_other"}' ${where(ws, 4)}`,
        { seq: 4, reasons: ['hash_mismatch'] },
        1,
      ],
      [
        'a timestamp moved by one millisecond',
        (ws: WorkspaceId) =>
          `update ledger_entries set ts = ts + interval '1 millisecond' ${where(ws, 2)}`,
        { seq: 2, reasons: ['hash_mismatch'] },
        1,
      ],
      [
        'a timestamp moved by one microsecond',
        (ws: WorkspaceId) =>
          `alter table ledger_entries drop constraint ledger_entries_ts_check;
           update ledger_entries set ts = ts + interval '1 microsecond' ${where(ws, 2)};
           alter table ledger_entries add constraint ledger_entries_ts_check
             check (ts = date_trunc('milliseconds', ts)) not valid;`,
        { seq: 2, reasons: ['ts_precision'] },
        1,
      ],
      [
        'a recomputed hash that breaks the next link',
        (ws: WorkspaceId) => `update ledger_entries set hash = '${'f'.repeat(64)}' ${where(ws, 3)}`,
        { seq: 3, reasons: ['hash_mismatch'] },
        2,
      ],
      [
        'a deleted entry',
        (ws: WorkspaceId) => `delete from ledger_entries ${where(ws, 3)}`,
        { seq: 4, reasons: ['seq_gap', 'prev_hash_mismatch'] },
        1,
      ],
      [
        'a deleted first entry',
        (ws: WorkspaceId) => `delete from ledger_entries ${where(ws, 1)}`,
        { seq: 2, reasons: ['seq_gap', 'prev_hash_mismatch'] },
        1,
      ],
    ])('detects %s', async (_name, statement, firstBreak, failures) => {
      const ws = freshWorkspace();
      await appendMany(a.ctx, ws, 5);
      await tamper(statement(ws));
      const result = await verify(a.ctx, ws, { record: false });
      expect(result.ok).toBe(false);
      expect(result.firstBreak).toEqual(firstBreak);
      expect(result.failures).toBe(failures);
    });

    it('detects tampering across a batch boundary', async () => {
      const ws = freshWorkspace();
      await appendMany(a.ctx, ws, 12);
      await tamper(`update ledger_entries set hash = '${'e'.repeat(64)}' ${where(ws, 5)}`);
      const result = await verify(a.ctx, ws, { record: false, batchSize: 5 });
      expect(result).toMatchObject({ ok: false, count: 12, failures: 2 });
      expect(result.firstBreak).toEqual({ seq: 5, reasons: ['hash_mismatch'] });
    });
  });

  describe('append-only (FR-91)', () => {
    it('gives weir_app read access only', async () => {
      const privileges = await pg.psql(
        `select string_agg(p, ',' order by p) from unnest(array['SELECT','INSERT','UPDATE','DELETE','TRUNCATE','REFERENCES','TRIGGER']) p
          where has_table_privilege('weir_app', 'ledger_entries', p)`,
      );
      expect(privileges).toBe('SELECT');
      const fns = await pg.psql(
        `select string_agg(proname || ':' || prosecdef || ':' || has_function_privilege('public', oid, 'EXECUTE'), ',' order by proname)
           from pg_proc where proname in ('ledger_append', 'ledger_redact')`,
      );
      expect(fns).toBe('ledger_append:true:false,ledger_redact:true:false');
    });

    it('stops weir_app inserting, updating, deleting or truncating directly', async () => {
      const ws = freshWorkspace();
      await appendMany(a.ctx, ws, 1);
      const statements = [
        sql`update ledger_entries set summary = 'changed' where workspace_id = ${ws}`,
        sql`delete from ledger_entries where workspace_id = ${ws}`,
        sql`truncate ledger_entries`,
        sql`insert into ledger_entries (org_id, workspace_id, seq, ts, type, actor, subject, summary, payload, payload_hash, prev_hash, hash)
            values (${a.orgId}, ${ws}, 2, date_trunc('milliseconds', now()), 'event.received', '{"kind":"a","id":"b","label":"c"}',
              '{"kind":"event","id":"evt"}', 'forged', '{}', ${GENESIS_HASH}, ${GENESIS_HASH}, ${GENESIS_HASH})`,
      ];
      for (const statement of statements) {
        expect(await failure(withTenant(a.ctx, (tx) => tx.execute(statement)))).toBe(
          INSUFFICIENT_PRIVILEGE,
        );
      }
    });

    it('stops even the owner role changing or deleting entries outside ledger_redact()', async () => {
      const ws = freshWorkspace();
      await appendMany(a.ctx, ws, 1);
      await expect(
        asRole('weir_owner', ws, `update ledger_entries set summary = 'changed'`),
      ).rejects.toThrow('append-only');
      await expect(asRole('weir_owner', ws, 'delete from ledger_entries')).rejects.toThrow(
        'cannot be deleted',
      );
      await expect(asRole('weir_owner', ws, 'truncate ledger_entries')).rejects.toThrow(
        'cannot be deleted',
      );
      // Setting the redaction flag by hand still only allows a payload replacement.
      await expect(
        asRole(
          'weir_owner',
          ws,
          `select set_config('conduit.ledger_redact', 'on', false); update ledger_entries set summary = 'changed', redacted = true`,
        ),
      ).rejects.toThrow('only replace the payload');
    });
  });

  describe('redaction', () => {
    it('replaces the payload, keeps the digest and still verifies', async () => {
      const ws = freshWorkspace();
      const entries = await appendMany(a.ctx, ws, 4);
      const count = await withTenant(a.ctx, (tx) =>
        redact(tx, a.ctx, { workspaceId: ws, seqs: [2, 3], reason: 'retention' }),
      );
      expect(count).toBe(2);

      const rows = await withTenant(a.ctx, (tx) =>
        tx.execute<{ seq: string; payload: unknown; payload_hash: string; redacted: boolean }>(
          sql`select seq::text, payload, payload_hash, redacted from ledger_entries where workspace_id = ${ws} order by seq`,
        ),
      );
      const second = rows.rows[1];
      expect(second?.redacted).toBe(true);
      expect(second?.payload_hash).toBe(entries[1]?.payloadHash);
      expect(second?.payload).toEqual({
        redacted: true,
        reason: 'retention',
        by: actor,
        at: expect.stringMatching(/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/),
      });
      expect(rows.rows[0]?.redacted).toBe(false);
      expect(rows.rows[0]?.payload).toEqual(entries[0]?.payload);

      expect(await verify(a.ctx, ws, { record: false })).toMatchObject({ ok: true, count: 4 });
    });

    it('skips entries already redacted and requires a reason', async () => {
      const ws = freshWorkspace();
      await appendMany(a.ctx, ws, 2);
      const redactOnce = () =>
        withTenant(a.ctx, (tx) =>
          redact(tx, a.ctx, { workspaceId: ws, seqs: [1], reason: 'dsar' }),
        );
      expect(await redactOnce()).toBe(1);
      expect(await redactOnce()).toBe(0);
      await expect(
        asRole(
          'weir_app',
          ws,
          `select ledger_redact('${ws}', array[2]::bigint[], ' ', '{"kind":"a","id":"b","label":"c"}')`,
        ),
      ).rejects.toThrow('reason');
    });
  });

  describe('tenant isolation (SEC-01)', () => {
    it('hides another organisation’s entries', async () => {
      const ws = freshWorkspace();
      await appendMany(a.ctx, ws, 2);
      const seen = await withTenant({ ...b.ctx, workspaceIds: [...b.workspaceIds, ws] }, (tx) =>
        tx.execute(sql`select seq from ledger_entries where workspace_id = ${ws}`),
      );
      expect(seen.rows).toEqual([]);
    });

    it('hides entries of a workspace not in app.workspace_ids', async () => {
      const ws = freshWorkspace();
      await appendMany(a.ctx, ws, 2);
      const other = a.workspaceIds.find((id) => id !== ws) as WorkspaceId;
      const seen = await withTenant({ ...a.ctx, workspaceIds: [other] }, (tx) =>
        tx.execute(sql`select seq from ledger_entries where workspace_id = ${ws}`),
      );
      expect(seen.rows).toEqual([]);
    });

    it('refuses to append to another organisation’s workspace', async () => {
      const foreign = b.workspaceIds[0] as WorkspaceId;
      const sneaky = { ...a.ctx, workspaceIds: [foreign] };
      expect(await failure(withTenant(sneaky, (tx) => append(tx, sneaky, entry(foreign, 1))))).toBe(
        INSUFFICIENT_PRIVILEGE,
      );
    });

    it('refuses a direct ledger_append() call for a workspace outside app.workspace_ids', async () => {
      const ws = freshWorkspace();
      const other = a.workspaceIds.find((id) => id !== ws) as WorkspaceId;
      const state = await failure(
        withTenant({ ...a.ctx, workspaceIds: [other] }, (tx) =>
          tx.execute(sql`select ledger_append(${a.orgId}, ${ws}, 'event.received',
            '{"kind":"api","id":"k","label":"K"}', '{"kind":"event","id":"evt_x"}', null, 'x', '{}',
            ${GENESIS_HASH})`),
        ),
      );
      expect(state).toBe(INSUFFICIENT_PRIVILEGE);
    });

    it('refuses to redact another organisation’s entries', async () => {
      const ws = freshWorkspace();
      await appendMany(a.ctx, ws, 1);
      const sneaky = { ...b.ctx, workspaceIds: [ws] };
      const count = await withTenant(sneaky, (tx) =>
        redact(tx, sneaky, { workspaceId: ws, seqs: [1], reason: 'dsar' }),
      );
      expect(count).toBe(0);
      expect(await verify(a.ctx, ws, { record: false })).toMatchObject({ ok: true, count: 1 });
    });
  });
});
