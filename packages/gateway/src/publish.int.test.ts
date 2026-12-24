// gateway.publish() against the real infra/postgres image, roles and migrations (BUILD_PLAN T1.5,
// SPEC FR-22..24, §7.2, D-05, D-06, D-77..D-80): the happy path, every real block, the FR-22 order
// and skipped semantics, atomicity of event, ledger entry and NOTIFY, concurrency, and isolation.

import {
  closeDatabase,
  configureDatabase,
  type EventId,
  newId,
  type OrgId,
  runMigrations,
  schema,
  type TenantCtx,
  type UserId,
  type WorkspaceId,
  withTenant,
} from '@weir/db';
import { verify } from '@weir/ledger';
import {
  DEFAULT_POLICY,
  GATEWAY_CHECK_NAMES,
  GatewayBlocked,
  NotFound,
  type Policy,
  RateLimited,
  ValidationFailed,
} from '@weir/schemas';
import { createFakeClock, startPostgres, type TestPostgres } from '@weir/testing';
import { eq, sql } from 'drizzle-orm';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { assertAccepted, publish } from './publish';
import { getPolicy, insertDefaultPolicy, MissingPolicyError } from './store';
import type { GatewayDeps, PublishInput } from './types';

const clock = createFakeClock('2026-12-05T10:00:00.000Z');
const deps: GatewayDeps = { clock };

interface Tenant {
  orgId: OrgId;
  userId: UserId;
  ctx: TenantCtx;
}

let pg: TestPostgres;

async function makeTenant(
  name: string,
  workspaceCount = 1,
  withPolicy = true,
): Promise<Tenant & { ws: WorkspaceId[] }> {
  const orgId = newId('org');
  const userId = newId('usr');
  const ws = Array.from({ length: workspaceCount }, () => newId('ws'));
  const ctx: TenantCtx = {
    orgId,
    workspaceIds: ws,
    userId,
    actor: { kind: 'human', id: userId, label: 'Sam Tester' },
  };
  await withTenant(ctx, async (tx) => {
    await tx.execute(
      sql`insert into organisations (id, name, slug) values (${orgId}, ${name}, ${`${name}-${orgId}`})`,
    );
    for (const id of ws) {
      await tx.execute(
        sql`insert into workspaces (id, org_id, name) values (${id}, ${orgId}, 'Production')`,
      );
      if (withPolicy) await insertDefaultPolicy(tx, { orgId, workspaceId: id });
    }
  });
  return { orgId, userId, ctx, ws };
}

function human(
  t: Tenant,
  workspaceId: WorkspaceId,
  patch: Partial<PublishInput> = {},
): PublishInput {
  return {
    workspaceId,
    name: 'guest.checkin.requested',
    data: { reservationId: 'AA-24811', guestName: 'Zoë Ünal' },
    source: { kind: 'human', id: t.userId, label: 'Sam Tester' },
    principal: { kind: 'session', userId: t.userId },
    ...patch,
  };
}

async function setPolicy(
  t: Tenant,
  workspaceId: WorkspaceId,
  patch: Partial<Omit<Policy, 'piiFields' | 'retention'>>,
) {
  await withTenant(t.ctx, (tx) =>
    tx.update(schema.policies).set(patch).where(eq(schema.policies.workspaceId, workspaceId)),
  );
}

async function storedEvents(t: Tenant, workspaceId: WorkspaceId) {
  return withTenant(t.ctx, (tx) =>
    tx.select().from(schema.events).where(eq(schema.events.workspaceId, workspaceId)),
  );
}

async function ledgerFor(t: Tenant, workspaceId: WorkspaceId) {
  return withTenant(t.ctx, (tx) =>
    tx
      .select()
      .from(schema.ledgerEntries)
      .where(eq(schema.ledgerEntries.workspaceId, workspaceId))
      .orderBy(schema.ledgerEntries.seq),
  );
}

/** Collects NOTIFY payloads on `channel` while `during` runs, through psql in the container. */
async function listen(channel: string, during: () => Promise<unknown>): Promise<string[]> {
  const marker = `listen-${newId('evt')}`;
  const session = pg.psql(
    `/* ${marker} */ LISTEN "${channel}"; COMMIT; SELECT pg_sleep(2);`,
    'postgres',
  );
  // Wait until the listener is registered (LISTEN takes effect at its COMMIT).
  for (let i = 0; i < 50; i += 1) {
    const active = await pg.psql(
      `select count(*) from pg_stat_activity where query like '%${marker}%' and state = 'active' and pid <> pg_backend_pid()`,
    );
    if (active === '1') break;
    await new Promise((r) => setTimeout(r, 50));
  }
  await new Promise((r) => setTimeout(r, 100));
  await during().catch(() => undefined);
  const output = await session;
  return [
    ...output.matchAll(/Asynchronous notification "([^"]+)" with payload "(.*)" received/g),
  ].map((m) => `${m[1]} ${m[2]}`);
}

function sqlState(error: unknown): string | undefined {
  let current: unknown = error;
  while (current instanceof Error) {
    const code = (current as { code?: unknown }).code;
    if (typeof code === 'string' && /^[0-9A-Z]{5}$/.test(code)) return code;
    current = current.cause;
  }
  return undefined;
}

beforeAll(async () => {
  pg = await startPostgres({ migrate: runMigrations });
  await configureDatabase({ appUrl: pg.appUrl, ownerUrl: pg.ownerUrl, poolMax: 20 });
});

afterAll(async () => {
  await closeDatabase();
  await pg?.stop();
});

beforeEach(() => {
  clock.set('2026-12-05T10:00:00.000Z');
});

describe('policies (D-05)', () => {
  it('inserts DEFAULT_POLICY, and the column defaults match it', async () => {
    const t = await makeTenant('defaults', 2, false);
    const [first, second] = t.ws as [WorkspaceId, WorkspaceId];
    const [explicit, defaults] = await withTenant(t.ctx, async (tx) => {
      await insertDefaultPolicy(tx, { orgId: t.orgId, workspaceId: first });
      await tx
        .insert(schema.policies)
        .values({ id: newId('pol'), orgId: t.orgId, workspaceId: second });
      return [await getPolicy(tx, first), await getPolicy(tx, second)];
    });
    expect(explicit).toEqual(DEFAULT_POLICY);
    expect(defaults).toEqual(DEFAULT_POLICY);
  });

  it('refuses to publish into a workspace without a policy', async () => {
    const t = await makeTenant('nopolicy', 1, false);
    const ws = t.ws[0] as WorkspaceId;
    await expect(publish(t.ctx, human(t, ws), deps)).rejects.toThrow(MissingPolicyError);
    expect(await storedEvents(t, ws)).toEqual([]);
  });
});

describe('publish: accepted (FR-22, FR-23)', () => {
  it('stores the event with all eight checks in order, writes event.received and notifies', async () => {
    const t = await makeTenant('happy');
    const ws = t.ws[0] as WorkspaceId;
    let result: Awaited<ReturnType<typeof publish>> | undefined;
    const notes = await listen(`ws:${ws}`, async () => {
      result = await publish(t.ctx, human(t, ws), deps);
    });
    if (!result) throw new Error('publish did not run');

    expect(result.accepted).toBe(true);
    expect(result.duplicateOf).toBeNull();
    expect(result.routed).toEqual({ runIds: [], turnIds: [], resumedRunIds: [] });
    expect(result.checks).toEqual([
      { k: 'Authentication', ok: true, d: 'Signed-in console user' },
      { k: 'Schema', ok: true, d: 'Typed event, no contract attached' },
      { k: 'Permission', ok: true, d: 'Signed-in console user' },
      { k: 'Budget', ok: true, d: 'Not an agent source' },
      { k: 'Rate limit', ok: true, d: '599 of 600 left this minute' },
      { k: 'Hop limit', ok: true, d: '0 of 8' },
      { k: 'Agent chain', ok: true, d: 'Not an agent source' },
      { k: 'Idempotency', ok: true, d: 'No idempotency key' },
    ]);
    expect(() => assertAccepted(result as never)).not.toThrow();

    const [row] = await storedEvents(t, ws);
    expect(row).toMatchObject({
      id: result.event.id,
      orgId: t.orgId,
      ts: '2026-12-05T10:00:00.000Z',
      name: 'guest.checkin.requested',
      data: { reservationId: 'AA-24811', guestName: 'Zoë Ünal' },
      source: { kind: 'human', id: t.userId, label: 'Sam Tester' },
      hop: 0,
      causationId: null,
      status: 'accepted',
      reason: null,
      checks: result.checks,
      idempotencyKey: null,
      test: false,
      meta: {},
    });
    expect(row?.correlationId).toMatch(/^cor_/);
    expect(result.event).toEqual({
      ...result.event,
      id: row?.id,
      correlationId: row?.correlationId,
      contractId: null,
      contractVersion: null,
    });

    const ledger = await ledgerFor(t, ws);
    expect(ledger).toHaveLength(1);
    expect(ledger[0]).toMatchObject({
      seq: result.ledgerSeq,
      type: 'event.received',
      actor: { kind: 'human', id: t.userId, label: 'Sam Tester' },
      subject: { kind: 'event', id: result.event.id },
      correlationId: result.event.correlationId,
      summary: 'guest.checkin.requested accepted from a person',
      payload: {
        name: 'guest.checkin.requested',
        data: { reservationId: 'AA-24811', guestName: 'Zoë Ünal' },
        hop: 0,
        causationId: null,
        test: false,
        checks: GATEWAY_CHECK_NAMES.map((k) => `${k}: pass`),
      },
    });
    expect((await verify(t.ctx, ws, { record: false })).ok).toBe(true);

    expect(notes).toEqual([`ws:${ws} {"t":"event","id":"${result.event.id}"}`]);
  });

  it('derives hop and correlation from the causation event (D-79)', async () => {
    const t = await makeTenant('chain');
    const ws = t.ws[0] as WorkspaceId;
    const origin = await publish(t.ctx, human(t, ws), deps);
    const child = await publish(
      t.ctx,
      human(t, ws, { causationId: origin.event.id as EventId }),
      deps,
    );
    expect(child.event).toMatchObject({
      hop: 1,
      causationId: origin.event.id,
      correlationId: origin.event.correlationId,
    });
    const grandchild = await publish(
      t.ctx,
      human(t, ws, {
        causationId: child.event.id as EventId,
        correlationId: origin.event.correlationId as never,
      }),
      deps,
    );
    expect(grandchild.event.hop).toBe(2);

    const given = newId('cor');
    const fresh = await publish(t.ctx, human(t, ws, { correlationId: given }), deps);
    expect(fresh.event).toMatchObject({ hop: 0, correlationId: given });
  });

  it('records test traffic and meta as given', async () => {
    const t = await makeTenant('meta');
    const ws = t.ws[0] as WorkspaceId;
    const result = await publish(
      t.ctx,
      human(t, ws, { test: true, meta: { conversationId: 'conv-1' } }),
      deps,
    );
    expect(result.event).toMatchObject({ test: true, meta: { conversationId: 'conv-1' } });
  });
});

describe('publish: blocked (FR-22, FR-24)', () => {
  async function expectBlocked(
    t: Tenant,
    ws: WorkspaceId,
    result: Awaited<ReturnType<typeof publish>>,
    failing: (typeof GATEWAY_CHECK_NAMES)[number],
    reason: string,
  ) {
    expect(result.accepted).toBe(false);
    expect(result.event.status).toBe('blocked');
    expect(result.event.reason).toBe(reason);
    // FR-22: order respected; checks before the failure ran, the rest are skipped.
    expect(result.checks.map((c) => c.k)).toEqual([...GATEWAY_CHECK_NAMES]);
    const at = GATEWAY_CHECK_NAMES.indexOf(failing);
    result.checks.forEach((check, i) => {
      if (i < at) expect(check.ok, check.k).toBe(true);
      if (i === at) expect(check.ok, check.k).toBe(false);
      if (i > at) expect(check, check.k).toEqual({ k: check.k, ok: null, d: 'Skipped' });
    });
    expect(() => assertAccepted(result)).toThrow(
      failing === 'Rate limit' ? RateLimited : GatewayBlocked,
    );

    const rows = await storedEvents(t, ws);
    const row = rows.find((r) => r.id === result.event.id);
    expect(row).toMatchObject({ status: 'blocked', reason, checks: result.checks });
    const entry = (await ledgerFor(t, ws)).find((e) => e.subject.id === result.event.id);
    expect(entry).toMatchObject({
      type: 'event.blocked',
      summary: `guest.checkin.requested blocked: ${reason}`,
      payload: { reason },
    });
  }

  it('blocks an unauthenticated event at Authentication and skips the rest', async () => {
    const t = await makeTenant('auth');
    const ws = t.ws[0] as WorkspaceId;
    const result = await publish(t.ctx, human(t, ws, { principal: null }), deps);
    await expectBlocked(
      t,
      ws,
      result,
      'Authentication',
      'Authentication failed: No credentials were presented',
    );
  });

  it('blocks a console user posing as an agent (D-07, D-78)', async () => {
    const t = await makeTenant('spoof');
    const ws = t.ws[0] as WorkspaceId;
    const result = await publish(
      t.ctx,
      human(t, ws, {
        source: { kind: 'agent', id: newId('ag'), label: 'Guest Experience' },
        idempotencyBasis: {
          kind: 'agent',
          triggerEventId: newId('evt'),
          contractName: 'guest.reply.requested',
        },
      }),
      deps,
    );
    await expectBlocked(
      t,
      ws,
      result,
      'Authentication',
      'Authentication failed: Credentials do not match the agent source',
    );
  });

  it('blocks once the workspace bucket is empty, spends nothing while blocked, and refills (D-131)', async () => {
    const t = await makeTenant('rate');
    const ws = t.ws[0] as WorkspaceId;
    await setPolicy(t, ws, { rateLimit: 3 });
    // A bucket of 3 that refills at 0.05 tokens per second.
    for (let i = 0; i < 3; i += 1) {
      expect((await publish(t.ctx, human(t, ws), deps)).accepted).toBe(true);
      clock.advance(1000);
    }
    const blocked = await publish(t.ctx, human(t, ws), deps);
    await expectBlocked(t, ws, blocked, 'Rate limit', 'Rate limit reached: 3 events per minute');
    // 0.15 tokens after 3 s; 0.85 more take 17 s.
    expect(blocked.checks[4]).toEqual({
      k: 'Rate limit',
      ok: false,
      d: 'No capacity left: 3 events per minute. Try again in 17 s',
    });
    expect(blocked.rateLimit).toEqual({
      limit: 3,
      remaining: 0,
      resetSeconds: 57,
      retryAfterSeconds: 17,
    });
    // A refused event takes no token, so it does not extend the wait.
    clock.advance(16_000);
    expect((await publish(t.ctx, human(t, ws), deps)).accepted).toBe(false);
    clock.advance(1_500);
    const again = await publish(t.ctx, human(t, ws), deps);
    expect(again.accepted).toBe(true);
    expect(again.checks[4]).toEqual({ k: 'Rate limit', ok: true, d: '0 of 3 left this minute' });
  });

  it('blocks beyond the hop limit unless loop detection is off', async () => {
    const t = await makeTenant('hops');
    const ws = t.ws[0] as WorkspaceId;
    await setPolicy(t, ws, { maxHops: 2 });
    let parent = await publish(t.ctx, human(t, ws), deps);
    for (const hop of [1, 2]) {
      parent = await publish(
        t.ctx,
        human(t, ws, { causationId: parent.event.id as EventId }),
        deps,
      );
      expect(parent.event).toMatchObject({ hop, status: 'accepted' });
    }
    const looping = await publish(
      t.ctx,
      human(t, ws, { causationId: parent.event.id as EventId }),
      deps,
    );
    expect(looping.event.hop).toBe(3);
    await expectBlocked(
      t,
      ws,
      looping,
      'Hop limit',
      'Hop limit exceeded (3 of 2): possible loop between flows or agents',
    );

    await setPolicy(t, ws, { loopDetect: false });
    const allowed = await publish(
      t.ctx,
      human(t, ws, { causationId: parent.event.id as EventId }),
      deps,
    );
    expect(allowed.accepted).toBe(true);
    expect(allowed.checks[5]).toEqual({
      k: 'Hop limit',
      ok: true,
      d: '3 of 2 (loop detection off)',
    });
  });

  it('blocks a duplicate key within the window, returns the original, and allows it after', async () => {
    const t = await makeTenant('idem');
    const ws = t.ws[0] as WorkspaceId;
    await setPolicy(t, ws, { idemWindowMin: 10 });
    const first = await publish(t.ctx, human(t, ws, { idempotencyKey: 'AA-24811:early' }), deps);
    expect(first.event.idempotencyKey).toBe('AA-24811:early');
    expect(first.checks[7]).toEqual({
      k: 'Idempotency',
      ok: true,
      d: 'No earlier event with this key',
    });

    clock.advance(9 * 60_000);
    const dup = await publish(t.ctx, human(t, ws, { idempotencyKey: 'AA-24811:early' }), deps);
    expect(dup.duplicateOf).toBe(first.event.id);
    await expectBlocked(
      t,
      ws,
      dup,
      'Idempotency',
      `Duplicate: same idempotency key as ${first.event.id} within 10 minutes`,
    );
    expect(dup.checks[7]).toEqual({
      k: 'Idempotency',
      ok: false,
      d: `Duplicate of ${first.event.id}`,
    });

    // Other keys and other workspaces are unaffected.
    expect(
      (await publish(t.ctx, human(t, ws, { idempotencyKey: 'AA-24811:late' }), deps)).accepted,
    ).toBe(true);

    clock.advance(60_001); // first is now older than 10 minutes
    const later = await publish(t.ctx, human(t, ws, { idempotencyKey: 'AA-24811:early' }), deps);
    expect(later.accepted).toBe(true);
  });

  it('does not treat a blocked event as the original of a key', async () => {
    const t = await makeTenant('idemblocked');
    const ws = t.ws[0] as WorkspaceId;
    const refused = await publish(
      t.ctx,
      human(t, ws, { idempotencyKey: 'k1', principal: null }),
      deps,
    );
    expect(refused.accepted).toBe(false);
    expect((await publish(t.ctx, human(t, ws, { idempotencyKey: 'k1' }), deps)).accepted).toBe(
      true,
    );
  });

  it('bypasses only idempotency for a replay (FR-25, D-08)', async () => {
    const t = await makeTenant('replay');
    const ws = t.ws[0] as WorkspaceId;
    const original = await publish(t.ctx, human(t, ws, { idempotencyKey: 'k1' }), deps);
    const replay = await publish(
      t.ctx,
      human(t, ws, {
        idempotencyKey: 'k1',
        source: { kind: 'human', id: t.userId, label: 'Sam Tester (replay)' },
        meta: { replayOf: original.event.id },
      }),
      deps,
    );
    expect(replay.accepted).toBe(true);
    expect(replay.event).toMatchObject({
      idempotencyKey: null,
      meta: { replayOf: original.event.id },
    });
    expect(replay.checks[7]).toEqual({ k: 'Idempotency', ok: true, d: 'Bypassed for replay' });
    const unauthenticated = await publish(
      t.ctx,
      human(t, ws, { principal: null, meta: { replayOf: original.event.id } }),
      deps,
    );
    expect(unauthenticated.accepted).toBe(false);
  });

  it('notifies live subscribers of blocked events too', async () => {
    const t = await makeTenant('notifyblocked');
    const ws = t.ws[0] as WorkspaceId;
    let id = '';
    const notes = await listen(`ws:${ws}`, async () => {
      id = (await publish(t.ctx, human(t, ws, { principal: null }), deps)).event.id;
    });
    expect(notes).toEqual([`ws:${ws} {"t":"event","id":"${id}"}`]);
  });
});

describe('publish: atomicity (SPEC §7.2, CONVENTIONS §6)', () => {
  it('commits the event and its ledger entry in the same transaction', async () => {
    const t = await makeTenant('sametx');
    const ws = t.ws[0] as WorkspaceId;
    const accepted = await publish(t.ctx, human(t, ws), deps);
    const blocked = await publish(t.ctx, human(t, ws, { principal: null }), deps);
    for (const { event } of [accepted, blocked]) {
      const xids = await pg.psql(
        `select (select xmin::text from events where id = '${event.id}') || ' ' ||
                (select xmin::text from ledger_entries where subject->>'id' = '${event.id}')`,
      );
      const [eventXid, ledgerXid] = xids.split(' ');
      expect(eventXid).toBeTruthy();
      expect(eventXid).toBe(ledgerXid);
    }
  });

  it('rolls back event, ledger entry and notification when routing fails', async () => {
    const t = await makeTenant('rollback');
    const ws = t.ws[0] as WorkspaceId;
    const failing: GatewayDeps = {
      clock,
      router: {
        route: async () => {
          throw new Error('queue unavailable');
        },
      },
    };
    const notes = await listen(`ws:${ws}`, async () => {
      await expect(publish(t.ctx, human(t, ws), failing)).rejects.toThrow('queue unavailable');
    });
    expect(notes).toEqual([]);
    expect(await storedEvents(t, ws)).toEqual([]);
    expect(await ledgerFor(t, ws)).toEqual([]);
  });

  it('rolls back a blocked event when the blocked hook fails, and routes only accepted events', async () => {
    const t = await makeTenant('hooks');
    const ws = t.ws[0] as WorkspaceId;
    const routed: string[] = [];
    const blockedSeen: string[] = [];
    const hooks: GatewayDeps = {
      clock,
      router: {
        route: async (tx, _tenant, event) => {
          // Runs inside the publish transaction: the event is already visible.
          const [row] = await tx
            .select({ id: schema.events.id })
            .from(schema.events)
            .where(eq(schema.events.id, event.id as EventId));
          routed.push(row?.id ?? 'missing');
          return { runIds: ['run_x'], turnIds: [], resumedRunIds: [] };
        },
      },
      onBlocked: async (_tx, _tenant, event) => {
        blockedSeen.push(event.id);
      },
    };
    const ok = await publish(t.ctx, human(t, ws), hooks);
    const no = await publish(t.ctx, human(t, ws, { principal: null }), hooks);
    expect(routed).toEqual([ok.event.id]);
    expect(ok.routed.runIds).toEqual(['run_x']);
    expect(blockedSeen).toEqual([no.event.id]);

    const failing: GatewayDeps = {
      clock,
      onBlocked: async () => {
        throw new Error('notifications down');
      },
    };
    await expect(publish(t.ctx, human(t, ws, { principal: null }), failing)).rejects.toThrow(
      'notifications down',
    );
    expect(await storedEvents(t, ws)).toHaveLength(2);
    expect(await ledgerFor(t, ws)).toHaveLength(2);
  });
});

describe('publish: concurrency (D-77)', () => {
  it('accepts exactly one of many concurrent events with the same key', async () => {
    const t = await makeTenant('raceidem');
    const ws = t.ws[0] as WorkspaceId;
    const results = await Promise.all(
      Array.from({ length: 12 }, () =>
        publish(t.ctx, human(t, ws, { idempotencyKey: 'same' }), deps),
      ),
    );
    const accepted = results.filter((r) => r.accepted);
    expect(accepted).toHaveLength(1);
    for (const r of results.filter((x) => !x.accepted))
      expect(r.duplicateOf).toBe(accepted[0]?.event.id);
    expect((await verify(t.ctx, ws, { record: false })).ok).toBe(true);
  });

  it('never accepts more than the rate limit under concurrency', async () => {
    const t = await makeTenant('racerate');
    const ws = t.ws[0] as WorkspaceId;
    await setPolicy(t, ws, { rateLimit: 5 });
    const results = await Promise.all(
      Array.from({ length: 15 }, () => publish(t.ctx, human(t, ws), deps)),
    );
    expect(results.filter((r) => r.accepted)).toHaveLength(5);
    expect(await ledgerFor(t, ws)).toHaveLength(15);
  });
});

describe('publish: the prepare hook (D-130)', () => {
  it('runs inside the workspace lock, refuses without storing and lends its correlation', async () => {
    const t = await makeTenant('prepare');
    const ws = t.ws[0] as WorkspaceId;
    const correlationId = newId('cor');
    const ran = await publish(t.ctx, human(t, ws), {
      ...deps,
      prepare: async (tx) => {
        const locks = await tx.execute<{ n: number }>(
          sql`select count(*)::int as n from pg_locks where locktype = 'advisory' and pid = pg_backend_pid()`,
        );
        expect(locks.rows[0]?.n).toBeGreaterThan(0);
        return { correlationId };
      },
    });
    expect(ran.event.correlationId).toBe(correlationId);
    await expect(
      publish(t.ctx, human(t, ws), {
        ...deps,
        prepare: async () => {
          throw new Error('taken');
        },
      }),
    ).rejects.toThrow('taken');
    expect(await storedEvents(t, ws)).toHaveLength(1);
    expect(await ledgerFor(t, ws)).toHaveLength(1);
  });
});

describe('publish: refused input and tenancy (D-79, SEC-01)', () => {
  it('refuses input that cannot form an event and stores nothing', async () => {
    const t = await makeTenant('invalid');
    const ws = t.ws[0] as WorkspaceId;
    await expect(publish(t.ctx, human(t, ws, { name: 'Not An Event' }), deps)).rejects.toThrow(
      ValidationFailed,
    );
    await expect(publish(t.ctx, human(t, ws, { causationId: newId('evt') }), deps)).rejects.toThrow(
      ValidationFailed,
    );
    await expect(
      publish(t.ctx, human(t, ws, { meta: { replayOf: newId('evt') } }), deps),
    ).rejects.toThrow(ValidationFailed);
    const origin = await publish(t.ctx, human(t, ws), deps);
    await expect(
      publish(
        t.ctx,
        human(t, ws, { causationId: origin.event.id as EventId, correlationId: newId('cor') }),
        deps,
      ),
    ).rejects.toThrow(/not valid/);
    expect(await storedEvents(t, ws)).toHaveLength(1);
  });

  it('refuses a workspace outside the tenant context', async () => {
    const a = await makeTenant('tenanta');
    const b = await makeTenant('tenantb');
    const bWs = b.ws[0] as WorkspaceId;
    await expect(publish(a.ctx, human(a, bWs), deps)).rejects.toThrow(NotFound);
  });

  it("cannot chain onto another tenant's event", async () => {
    const a = await makeTenant('chaina');
    const b = await makeTenant('chainb');
    const other = await publish(b.ctx, human(b, b.ws[0] as WorkspaceId), deps);
    await expect(
      publish(
        a.ctx,
        human(a, a.ws[0] as WorkspaceId, { causationId: other.event.id as EventId }),
        deps,
      ),
    ).rejects.toThrow(ValidationFailed);
  });

  it('keeps the application from inserting events that bypass RLS', async () => {
    const a = await makeTenant('direct');
    const b = await makeTenant('directb');
    const error = await withTenant(a.ctx, (tx) =>
      tx.insert(schema.events).values({
        id: newId('evt'),
        orgId: b.orgId,
        workspaceId: b.ws[0] as WorkspaceId,
        ts: '2026-12-05T10:00:00.000Z',
        name: 'x.y',
        data: {},
        source: { kind: 'api', label: 'x' },
        correlationId: newId('cor'),
        hop: 0,
        status: 'accepted',
        checks: [],
      }),
    ).catch((e: unknown) => e);
    expect(sqlState(error)).toBe('42501');
  });
});
