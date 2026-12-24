// Events page services against the real migrations, roles and RLS (T1.8, SPEC FR-20, FR-25, FR-26,
// SEC-01, D-07, D-08, D-78): send as the signed-in person, list with every filter and the (ts, id)
// cursor, newer rows for the live list, counts, names, detail, replay and tenant isolation.

import {
  closeDatabase,
  configureDatabase,
  newId,
  runMigrations,
  schema,
  type TenantCtx,
  withTenant,
} from '@weir/db';
import { publish } from '@weir/gateway';
import {
  DEFAULT_EVENT_FILTERS,
  EVENT_PAGE_SIZE,
  type EventListFilters,
  Forbidden,
  NotFound,
  signUpSchema,
  ValidationFailed,
} from '@weir/schemas';
import { createFakeClock, startPostgres, type TestPostgres } from '@weir/testing';
import { eq } from 'drizzle-orm';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { type SignUpCreated, signUpOwner } from '../identity/sign-up';
import {
  BEFORE_ANY_EVENT,
  countEvents,
  countEventsSince,
  eventPauseCutoff,
  getEventDetail,
  listEventNames,
  listEvents,
  listNewerEvents,
} from './query';
import { type EventSender, replayEvent, sendConsoleEvent } from './send';

const { ledgerEntries } = schema;
const hashPassword = async (password: string) => `test-hash:${password.length}`;
const clock = createFakeClock('2026-12-05T10:00:00.000Z');
const deps = { clock };

let counter = 0;
async function signUp(organisationName: string): Promise<SignUpCreated> {
  counter += 1;
  const result = await signUpOwner(
    signUpSchema.parse({
      name: 'Morgan West',
      email: `events${counter}@nqg.example`,
      password: 'correct horse battery staple',
      organisationName,
      terms: true,
    }),
    { hashPassword },
  );
  if (result.kind !== 'created') throw new Error('sign-up failed');
  return result;
}

function senderOf(created: SignUpCreated, role = 'owner'): EventSender {
  const tenant: TenantCtx = {
    orgId: created.orgId,
    workspaceIds: [created.workspaceId],
    userId: created.userId,
    actor: { kind: 'user', id: created.userId, label: 'Morgan West' },
  };
  return {
    tenant,
    workspace: { id: created.workspaceId },
    role,
    user: { id: created.userId, name: 'Morgan West' },
  };
}

const filters = (patch: Partial<EventListFilters> = {}): EventListFilters => ({
  ...DEFAULT_EVENT_FILTERS,
  ...patch,
});

async function send(sender: EventSender, name: string, data: object = {}, key = '') {
  clock.advance(1_000);
  return sendConsoleEvent(
    sender,
    { name, payload: JSON.stringify(data), idempotencyKey: key },
    deps,
  );
}

describe('events services', () => {
  let pg: TestPostgres;
  let acme: SignUpCreated;
  let bravo: SignUpCreated;
  let owner: EventSender;

  beforeAll(async () => {
    pg = await startPostgres({ migrate: runMigrations });
    await configureDatabase({ appUrl: pg.appUrl, ownerUrl: pg.ownerUrl });
    acme = await signUp('Acme Hotels');
    bravo = await signUp('Bravo Resorts');
    owner = senderOf(acme);
  });

  afterAll(async () => {
    await closeDatabase();
    await pg?.stop();
  });

  describe('sendConsoleEvent', () => {
    it('publishes as the signed-in person through the gateway and writes the ledger', async () => {
      const sent = await send(owner, 'guest.issue.report', { unit: 'Shoreditch 4.12' });
      expect(sent.accepted).toBe(true);
      expect(sent.runCount).toBe(0);
      expect(sent.event).toMatchObject({
        name: 'guest.issue.report',
        data: { unit: 'Shoreditch 4.12' },
        source: { kind: 'human', id: acme.userId, label: 'Morgan West' },
        hop: 0,
        status: 'accepted',
        idempotencyKey: null,
        meta: {},
      });
      expect(sent.event.checks[0]).toEqual({
        k: 'Authentication',
        ok: true,
        d: 'Signed-in console user',
      });
      const ledger = await withTenant(owner.tenant, (tx) =>
        tx
          .select({ type: ledgerEntries.type, subject: ledgerEntries.subject })
          .from(ledgerEntries)
          .where(eq(ledgerEntries.workspaceId, acme.workspaceId)),
      );
      expect(ledger).toContainEqual({
        type: 'event.received',
        subject: { kind: 'event', id: sent.event.id },
      });
    });

    it('records a duplicate idempotency key as a blocked event, not an error', async () => {
      const first = await send(owner, 'billing.refund.request', { amount: 160 }, 'AA-24811:refund');
      const second = await send(
        owner,
        'billing.refund.request',
        { amount: 160 },
        'AA-24811:refund',
      );
      expect(first.accepted).toBe(true);
      expect(second.accepted).toBe(false);
      expect(second.event.status).toBe('blocked');
      expect(second.event.reason).toBe(
        `Duplicate: same idempotency key as ${first.event.id} within 60 minutes`,
      );
    });

    it('refuses invalid input with the dialog messages before storing anything', async () => {
      const attempt = sendConsoleEvent(
        owner,
        { name: 'Bad Name', payload: '[1]', idempotencyKey: '' },
        deps,
      );
      await expect(attempt).rejects.toBeInstanceOf(ValidationFailed);
      await expect(attempt).rejects.toMatchObject({
        issues: [
          {
            path: 'name',
            message: 'Event names are lower case, dot separated, e.g. guest.issue.report',
          },
          { path: 'payload', message: 'Payload must be a JSON object' },
        ],
      });
    });

    it('is refused for roles without events:send', async () => {
      for (const role of ['approver', 'viewer']) {
        await expect(send(senderOf(acme, role), 'a.b')).rejects.toBeInstanceOf(Forbidden);
      }
      await expect(send(senderOf(acme, 'builder'), 'a.b')).resolves.toMatchObject({
        accepted: true,
      });
    });

    it('refuses a sender whose user is not the tenant context user (D-78)', async () => {
      const spoofed = { ...owner, user: { id: bravo.userId, name: 'Someone else' } };
      await expect(send(spoofed, 'a.b')).rejects.toBeInstanceOf(NotFound);
    });
  });

  describe('listEvents', () => {
    let fresh: SignUpCreated;
    let sender: EventSender;
    const ids: string[] = [];

    beforeAll(async () => {
      fresh = await signUp('Listing Ltd');
      sender = senderOf(fresh);
      for (let i = 0; i < 5; i += 1) {
        const sent = await send(
          sender,
          i % 2 ? 'guest.issue.report' : 'guest.checkin.early_request',
          {
            reservationId: `AA-2481${i}`,
            note: i === 3 ? '50%_off\\deal' : 'plain',
          },
        );
        ids.push(sent.event.id);
      }
      // A duplicate, so there is one blocked event.
      const dup = await send(sender, 'pms.booking.created', {}, 'same-key');
      ids.push(dup.event.id);
      const blocked = await send(sender, 'pms.booking.created', {}, 'same-key');
      ids.push(blocked.event.id);
    });

    it('lists newest first with source, status, hop and correlation', async () => {
      const page = await listEvents(sender, { filters: filters() });
      expect(page.items.map((e) => e.id)).toEqual([...ids].reverse());
      expect(page.items[0]).toMatchObject({
        name: 'pms.booking.created',
        status: 'blocked',
        hop: 0,
        test: false,
        replayOf: null,
        source: { kind: 'human', label: 'Morgan West' },
      });
      expect(page.items[0]?.correlationId).toMatch(/^cor_/);
      expect(page.nextCursor).toBeNull();
      expect(page.remaining).toBe(0);
    });

    it('pages by (ts, id) cursor and counts what remains', async () => {
      const first = await listEvents(sender, { filters: filters(), limit: 3 });
      expect(first.items.map((e) => e.id)).toEqual([...ids].reverse().slice(0, 3));
      expect(first.remaining).toBe(4);
      const second = await listEvents(sender, {
        filters: filters(),
        cursor: first.nextCursor,
        limit: 3,
      });
      expect(second.items.map((e) => e.id)).toEqual([...ids].reverse().slice(3, 6));
      expect(second.remaining).toBe(1);
      const third = await listEvents(sender, {
        filters: filters(),
        cursor: second.nextCursor,
        limit: 3,
      });
      expect(third.items.map((e) => e.id)).toEqual([ids[0]]);
      expect(third.nextCursor).toBeNull();
    });

    it('filters by status, name and source group', async () => {
      const blocked = await listEvents(sender, { filters: filters({ status: 'blocked' }) });
      expect(blocked.items.map((e) => e.id)).toEqual([ids[6]]);
      const accepted = await listEvents(sender, { filters: filters({ status: 'accepted' }) });
      expect(accepted.items).toHaveLength(6);
      const named = await listEvents(sender, { filters: filters({ name: 'guest.issue.report' }) });
      expect(named.items.map((e) => e.id)).toEqual([ids[3], ids[1]]);
      const people = await listEvents(sender, { filters: filters({ source: 'people' }) });
      expect(people.items).toHaveLength(7);
      const agents = await listEvents(sender, { filters: filters({ source: 'agent' }) });
      expect(agents.items).toEqual([]);
    });

    it('searches ID, name, correlation and payload case-insensitively and literally', async () => {
      const byPayload = await listEvents(sender, { filters: filters({ q: 'aa-24812' }) });
      expect(byPayload.items.map((e) => e.id)).toEqual([ids[2]]);
      const literal = await listEvents(sender, { filters: filters({ q: '50%_OFF\\' }) });
      expect(literal.items.map((e) => e.id)).toEqual([ids[3]]);
      const wildcard = await listEvents(sender, { filters: filters({ q: '%' }) });
      expect(wildcard.items.map((e) => e.id)).toEqual([ids[3]]);
      const byId = await listEvents(sender, {
        filters: filters({ q: ids[4]?.toUpperCase() ?? '' }),
      });
      expect(byId.items.map((e) => e.id)).toEqual([ids[4]]);
      const page = await listEvents(sender, { filters: filters() });
      const correlation = page.items.find((e) => e.id === ids[1])?.correlationId ?? '';
      const byCorrelation = await listEvents(sender, { filters: filters({ q: correlation }) });
      expect(byCorrelation.items.map((e) => e.id)).toEqual([ids[1]]);
      const byReason = await listEvents(sender, { filters: filters({ q: 'duplicate: same' }) });
      expect(byReason.items.map((e) => e.id)).toEqual([ids[6]]);
    });

    it('shows only events up to the pause cut-off', async () => {
      const all = await listEvents(sender, { filters: filters() });
      const fourth = all.items[3];
      if (!fourth) throw new Error('too few events');
      const pausedAt = { ts: fourth.ts, id: fourth.id };
      const paused = await listEvents(sender, { filters: filters(), until: pausedAt });
      expect(paused.items.map((e) => e.id)).toEqual([...ids].reverse().slice(3));
      expect(await countEventsSince(sender, pausedAt)).toBe(3);
      expect(await countEvents(sender, { until: pausedAt })).toEqual({
        all: 4,
        accepted: 4,
        blocked: 0,
      });
    });

    it('returns rows newer than the top of the list for the live view, newest first', async () => {
      const page = await listEvents(sender, { filters: filters() });
      const top = page.items[0];
      if (!top) throw new Error('empty list');
      expect(
        await listNewerEvents(sender, { filters: filters(), after: { ts: top.ts, id: top.id } }),
      ).toEqual({
        items: [],
        more: false,
      });
      const a = await send(sender, 'guest.message.received', { message: 'Hi' });
      const b = await send(sender, 'guest.issue.report', { unit: '2.03' });
      const newer = await listNewerEvents(sender, {
        filters: filters(),
        after: { ts: top.ts, id: top.id },
      });
      expect(newer.items.map((e) => e.id)).toEqual([b.event.id, a.event.id]);
      const filtered = await listNewerEvents(sender, {
        filters: filters({ name: 'guest.message.received' }),
        after: { ts: top.ts, id: top.id },
      });
      expect(filtered.items.map((e) => e.id)).toEqual([a.event.id]);
      ids.push(a.event.id, b.event.id);
    });

    it('counts the whole workspace by status, ignoring filters', async () => {
      expect(await countEvents(sender)).toEqual({ all: 9, accepted: 8, blocked: 1 });
    });

    it('lists distinct event names, sorted', async () => {
      expect(await listEventNames(sender)).toEqual([
        'guest.checkin.early_request',
        'guest.issue.report',
        'guest.message.received',
        'pms.booking.created',
      ]);
    });

    it('refuses invalid filters, cursors and limits', async () => {
      await expect(
        listEvents(sender, { filters: { ...filters(), source: 'robots' as 'all' } }),
      ).rejects.toBeInstanceOf(ValidationFailed);
      await expect(
        listEvents(sender, { filters: filters(), cursor: { ts: 'x', id: 'y' } }),
      ).rejects.toBeInstanceOf(ValidationFailed);
      await expect(
        listEvents(sender, { filters: filters(), limit: EVENT_PAGE_SIZE + 1 }),
      ).rejects.toBeInstanceOf(ValidationFailed);
    });

    it('lets every role read', async () => {
      for (const role of ['viewer', 'approver', 'builder', 'admin']) {
        const page = await listEvents(senderOf(fresh, role), { filters: filters() });
        expect(page.items.length).toBeGreaterThan(0);
      }
    });
  });

  describe('eventPauseCutoff (D-96)', () => {
    it('is before any event in a workspace that has none', async () => {
      const empty = senderOf(await signUp('Empty Ltd'));
      const cut = await eventPauseCutoff(empty);
      expect(cut).toEqual(BEFORE_ANY_EVENT);
      expect((await listEvents(empty, { filters: filters(), until: cut })).items).toEqual([]);
      const later = await send(empty, 'guest.message.received', { message: 'Hi' });
      expect(await countEventsSince(empty, cut)).toBe(1);
      expect(await countEvents(empty, { until: cut })).toEqual({ all: 0, accepted: 0, blocked: 0 });
      expect(await eventPauseCutoff(empty)).toEqual({ ts: later.event.ts, id: later.event.id });
    });

    it('is the newest stored event and splits later ones, even in the same millisecond, exactly once', async () => {
      const paused = senderOf(await signUp('Pause Ltd'));
      await send(paused, 'guest.message.received', { n: 1 });
      const newest = await send(paused, 'guest.message.received', { n: 2 });
      const cut = await eventPauseCutoff(paused);
      expect(cut).toEqual({ ts: newest.event.ts, id: newest.event.id });

      // Arrives after pausing, stamped in the same millisecond as the cut-off (no clock advance).
      const same = await sendConsoleEvent(
        paused,
        { name: 'guest.message.received', payload: '{"n":3}', idempotencyKey: '' },
        deps,
      );
      expect(same.event.ts).toBe(cut.ts);
      const later = await send(paused, 'guest.message.received', { n: 4 });

      const shown = (await listEvents(paused, { filters: filters(), until: cut })).items.map(
        (e) => e.id,
      );
      const counted = (await countEvents(paused, { until: cut })).all;
      const since = await countEventsSince(paused, cut);
      expect(shown).not.toContain(later.event.id);
      expect(shown).toContain(newest.event.id);
      // Every event is either in the frozen view or in the banner's count, never both or neither.
      expect(counted).toBe(shown.length);
      expect(counted + since).toBe(4);
      expect(shown.includes(same.event.id)).toBe(since === 1);
    });
  });

  describe('getEventDetail', () => {
    it('returns the event, its cause and the hop limit', async () => {
      const sent = await send(owner, 'guest.checkin.early_request', { requestedTime: '12:30' });
      // A caused event: published as a flow would (internal principal) to get hop 1.
      const caused = await publish(
        owner.tenant,
        {
          workspaceId: acme.workspaceId,
          name: 'guest.reply.requested',
          source: { kind: 'flow', id: 'flw_test', label: 'Early check-in request' },
          principal: {
            kind: 'internal',
            service: 'flow',
            id: 'flw_test',
            workspaceId: acme.workspaceId,
          },
          causationId: sent.event.id as never,
          idempotencyBasis: { kind: 'emit', runId: newId('run'), nodeId: 'n1', attempt: 1 },
        },
        deps,
      );
      const detail = await getEventDetail(owner, caused.event.id);
      expect(detail.event.hop).toBe(1);
      expect(detail.event.correlationId).toBe(sent.event.correlationId);
      expect(detail.cause).toEqual({ id: sent.event.id, name: 'guest.checkin.early_request' });
      expect(detail.maxHops).toBe(8);
      const origin = await getEventDetail(owner, sent.event.id);
      expect(origin.cause).toBeNull();
      expect(origin.event.checks.map((c) => c.k)).toEqual([
        'Authentication',
        'Schema',
        'Permission',
        'Budget',
        'Rate limit',
        'Hop limit',
        'Agent chain',
        'Idempotency',
      ]);
    });

    it('answers NotFound for malformed, unknown and foreign IDs alike (SEC-01)', async () => {
      const foreign = await send(senderOf(bravo), 'guest.issue.report');
      for (const id of ['nope', 'evt_00000000000000000000000000', foreign.event.id]) {
        await expect(getEventDetail(owner, id)).rejects.toBeInstanceOf(NotFound);
      }
    });
  });

  describe('replayEvent', () => {
    it('sends a copy as "{name} (replay)" with the same chain and bypasses idempotency (D-08)', async () => {
      const original = await send(owner, 'billing.refund.request', { amount: 99 }, 'replay-key');
      clock.advance(1_000);
      const replay = await replayEvent(owner, original.event.id, deps);
      expect(replay.accepted).toBe(true);
      expect(replay.event).toMatchObject({
        name: 'billing.refund.request',
        data: { amount: 99 },
        correlationId: original.event.correlationId,
        causationId: null,
        hop: 0,
        idempotencyKey: null,
        test: false,
        source: { kind: 'human', id: acme.userId, label: 'Morgan West (replay)' },
        meta: { replayOf: original.event.id },
      });
      expect(replay.event.id).not.toBe(original.event.id);
      expect(replay.event.checks.at(-1)).toEqual({
        k: 'Idempotency',
        ok: true,
        d: 'Bypassed for replay',
      });
      const listed = await listEvents(owner, { filters: filters({ q: replay.event.id }) });
      expect(listed.items[0]?.replayOf).toBe(original.event.id);
    });

    it('keeps causation and hop when replaying a caused event', async () => {
      const parent = await send(owner, 'guest.checkin.early_request');
      const child = await publish(
        owner.tenant,
        {
          workspaceId: acme.workspaceId,
          name: 'guest.reply.requested',
          source: { kind: 'flow', id: 'flw_test', label: 'Flow' },
          principal: {
            kind: 'internal',
            service: 'flow',
            id: 'flw_test',
            workspaceId: acme.workspaceId,
          },
          causationId: parent.event.id as never,
          idempotencyBasis: { kind: 'emit', runId: newId('run'), nodeId: 'n1', attempt: 1 },
        },
        deps,
      );
      clock.advance(1_000);
      const replay = await replayEvent(owner, child.event.id, deps);
      expect(replay.event).toMatchObject({
        causationId: parent.event.id,
        correlationId: parent.event.correlationId,
        hop: 1,
      });
    });

    it('can replay a blocked event', async () => {
      await send(owner, 'pms.booking.created', {}, 'blocked-replay');
      const blocked = await send(owner, 'pms.booking.created', {}, 'blocked-replay');
      expect(blocked.accepted).toBe(false);
      const replay = await replayEvent(owner, blocked.event.id, deps);
      expect(replay.accepted).toBe(true);
    });

    it('is allowed for owners, admins and builders only', async () => {
      const original = await send(owner, 'guest.issue.report');
      for (const role of ['approver', 'viewer']) {
        await expect(
          replayEvent(senderOf(acme, role), original.event.id, deps),
        ).rejects.toBeInstanceOf(Forbidden);
      }
      for (const role of ['admin', 'builder']) {
        await expect(
          replayEvent(senderOf(acme, role), original.event.id, deps),
        ).resolves.toMatchObject({ accepted: true });
      }
    });

    it('answers NotFound for another tenant’s event', async () => {
      const foreign = await send(senderOf(bravo), 'guest.issue.report');
      await expect(replayEvent(owner, foreign.event.id, deps)).rejects.toBeInstanceOf(NotFound);
      await expect(replayEvent(owner, 'evt_nope', deps)).rejects.toBeInstanceOf(NotFound);
    });
  });

  describe('isolation (SEC-01)', () => {
    it('never lists, counts or names another tenant’s events', async () => {
      const bravoSender = senderOf(bravo);
      await send(bravoSender, 'bravo.only.event', { secret: 'bravo' });
      const acmePage = await listEvents(owner, { filters: filters({ q: 'bravo' }) });
      expect(acmePage.items).toEqual([]);
      expect(await listEventNames(owner)).not.toContain('bravo.only.event');
      // A reader whose context names a workspace outside its tenant gets NotFound.
      const crossed = { ...owner, workspace: { id: bravo.workspaceId } };
      await expect(listEvents(crossed, { filters: filters() })).rejects.toBeInstanceOf(NotFound);
      await expect(countEvents(crossed)).rejects.toBeInstanceOf(NotFound);
    });
  });
});
