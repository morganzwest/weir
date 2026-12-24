// Emit, condition and delay against the real infra/postgres image, gateway and router (BUILD_PLAN
// T2.7, SPEC FR-20, FR-22 #6, FR-61, FR-73, §7.2 step 7, D-11, D-18, D-19, D-107): the reference
// tenant's seeded flows chain through emit (Maintenance triage -> Contractor dispatch -> back to
// Maintenance triage's wait step (T4.3, D-134) -> Guest reply, New booking welcome -> Guest reply),
// and two flows that trigger each other stop at the hop limit.

import { newSampleFlowRefs, type SampleFlow, sampleFlowsFor } from '@weir/core';
import {
  closeDatabase,
  configureDatabase,
  type EventId,
  type FlowId,
  newId,
  type RunId,
  runMigrations,
  schema,
  withTenant,
} from '@weir/db';
import { createFlowRouter, type PublishInput, publish } from '@weir/gateway';
import {
  DEFAULT_FLOW_SETTINGS,
  type FlowDefinition,
  flowDefinitionSchema,
  type NodeType,
  QUEUE_NAMES,
} from '@weir/schemas';
import { createFakeClock, startPostgres, type TestPostgres } from '@weir/testing';
import { asc, eq } from 'drizzle-orm';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { createHandlerRegistry } from './handlers';
import {
  drain,
  FakeQueue,
  ledgerOf,
  makeTenant,
  publishFlow,
  runOf,
  stepsOf,
  type Tenant,
} from './test/harness';
import type { EngineDeps, HandlerRegistry, StepHandlerEntry } from './types';

const { events, runs } = schema;

let pg: TestPostgres;
const clock = createFakeClock('2026-12-05T10:00:00.000Z');
let queue: FakeQueue;

beforeAll(async () => {
  pg = await startPostgres({ migrate: runMigrations });
  await configureDatabase({ appUrl: pg.appUrl, ownerUrl: pg.ownerUrl });
});

afterAll(async () => {
  await closeDatabase();
  await pg?.stop();
});

beforeEach(() => {
  clock.set('2026-12-05T10:00:00.000Z');
  queue = new FakeQueue(clock);
});

/** Steps other tasks implement (T2.5, T2.6, T3.7, T3.9), answered by name like the prototype. */
const STUB_OUTPUTS: Record<string, unknown> = {
  'Classify severity': { decision: 'urgent', reason: 'No heating in December.' },
  'Create work order': { created: true, workOrderId: 'WO-5012', status: 'open' },
  'Look up SLA and contractors': { chunks: [] },
  'Choose contractor and slot': {
    decision: 'booked',
    contractor: 'HomeFix London',
    eta: 'tomorrow 09:00 to 11:00',
  },
  'Book contractor by SMS': { status: 200 },
  'Enrich booking': { firstName: 'Ada', arrival: '2026-12-12', nights: 3 },
  'Retrieve tone and policy': { chunks: [] },
  'Compose reply': { decision: 'composed', text: 'Welcome!' },
  "Send on guest's channel": { delivered: true },
};

function stubbed(): { registry: HandlerRegistry; ran: string[] } {
  const ran: string[] = [];
  const stub = <T extends NodeType>(): StepHandlerEntry<T> => ({
    run: async (node, context) => {
      ran.push(node.name);
      if (node.name === 'Apply early check-in policy') {
        return { kind: 'completed', output: { decision: context.event.data.scriptedDecision } };
      }
      return { kind: 'completed', output: STUB_OUTPUTS[node.name] ?? {} };
    },
  });
  const registry = createHandlerRegistry({
    agent: stub(),
    record: stub(),
    knowledge: stub(),
    http: stub(),
    code: stub(),
    message: stub(),
  });
  return { registry, ran };
}

function depsWith(registry: HandlerRegistry): EngineDeps {
  return { clock, random: () => 0.5, handlers: registry, queue };
}

function sample(key: string): SampleFlow {
  const found = sampleFlowsFor('arvel', newSampleFlowRefs()).find((s) => s.key === key);
  if (!found) throw new Error(`no sample flow ${key}`);
  return found;
}

async function seed(t: Tenant, key: string): Promise<FlowId> {
  const flow = sample(key);
  return publishFlow(t, flow.definition, { name: flow.name });
}

async function send(
  t: Tenant,
  input: Omit<PublishInput, 'workspaceId' | 'source' | 'principal'> &
    Partial<Pick<PublishInput, 'source' | 'principal'>>,
) {
  const result = await publish(
    t.ctx,
    {
      workspaceId: t.ws,
      source: { kind: 'human', id: t.userId, label: 'Sam Tester' },
      principal: { kind: 'session', userId: t.userId },
      ...input,
    },
    { clock, router: createFlowRouter({ queue }) },
  );
  if (!result.accepted) throw new Error(`Event blocked: ${result.event.reason}`);
  return result;
}

async function eventsOf(t: Tenant) {
  return withTenant(t.ctx, (tx) =>
    tx
      .select()
      .from(events)
      .where(eq(events.workspaceId, t.ws))
      .orderBy(asc(events.ts), asc(events.hop)),
  );
}

async function runsOf(t: Tenant) {
  return withTenant(t.ctx, (tx) =>
    tx.select().from(runs).where(eq(runs.workspaceId, t.ws)).orderBy(asc(runs.hop)),
  );
}

describe('seeded flows chain through emit (T2.7 and T4.3 Accept)', () => {
  it('Maintenance triage asks Contractor dispatch, waits for its confirmation and updates the guest', async () => {
    const t = await makeTenant();
    const maintFlow = await seed(t, 'f_maint');
    const dispatchFlow = await seed(t, 'f_dispatch');
    const { registry, ran } = stubbed();

    const origin = await send(t, {
      name: 'guest.issue.report',
      data: {
        reservationId: 'AA-26001',
        unit: '4B',
        category: 'heating',
        description: 'No heating since this morning',
        conversationId: 'conv_4b_1',
        guestName: 'Ada Lovelace',
      },
    });
    const [maintRunId] = origin.routed.runIds as RunId[];
    if (!maintRunId) throw new Error('no maintenance run');
    await drain(queue, clock, depsWith(registry), { untilIdle: true });

    // Triage parked at its wait step, Contractor dispatch confirmed in the same correlation, the
    // router resumed triage, and triage asked Guest Experience to update the guest (T4.3).
    const maint = await runOf(t, maintRunId);
    expect(maint).toMatchObject({ status: 'completed', hop: 0, waitFor: null });
    const maintSteps = (await stepsOf(t, maintRunId)).sort((a, b) =>
      a.nodeId.localeCompare(b.nodeId),
    );
    expect(maintSteps.map((s) => [s.name, s.status])).toEqual([
      ['Classify severity', 'completed'],
      ['Create work order', 'completed'],
      ['Request contractor dispatch', 'completed'],
      ['Await dispatch confirmation', 'completed'],
      ['Ask Guest Experience to update guest', 'completed'],
    ]);

    const all = await eventsOf(t);
    expect(all.map((e) => [e.name, e.hop, e.status])).toEqual([
      ['guest.issue.report', 0, 'accepted'],
      ['maintenance.dispatch.requested', 1, 'accepted'],
      ['guest.reply.requested', 1, 'accepted'],
      ['maintenance.dispatch.confirmed', 2, 'accepted'],
    ]);
    const requested = all.find((e) => e.name === 'maintenance.dispatch.requested');
    const confirmed = all.find((e) => e.name === 'maintenance.dispatch.confirmed');
    const update = all.find((e) => e.name === 'guest.reply.requested');
    if (!requested || !confirmed || !update) throw new Error('missing events');

    // The wait step completed with the confirmation; the update carries its contractor and ETA.
    const waited = maintSteps.find((s) => s.nodeId === 'n5');
    expect(waited?.output).toMatchObject({
      eventId: confirmed.id,
      event: 'maintenance.dispatch.confirmed',
      correlationId: origin.event.correlationId,
    });
    expect(waited?.logs.map((l) => l.msg)).toEqual(
      expect.arrayContaining([
        'Waiting for maintenance.dispatch.confirmed in this correlation',
        `Received maintenance.dispatch.confirmed (${confirmed.id})`,
      ]),
    );
    expect(update).toMatchObject({
      source: { kind: 'flow', id: maintFlow, label: 'Maintenance triage' },
      correlationId: origin.event.correlationId,
      meta: { fromRun: maintRunId },
    });
    expect(update.data).toMatchObject({
      topic: 'maintenance',
      unit: '4B',
      contractor: 'HomeFix London',
      eta: 'tomorrow 09:00 to 11:00',
      workOrderId: 'WO-5012',
    });

    // Emit: as the flow, same correlation, caused by the trigger event, meta.fromRun, and only the
    // mapped fields (D-18: no description, no guest name).
    expect(requested).toMatchObject({
      source: { kind: 'flow', id: maintFlow, label: 'Maintenance triage' },
      correlationId: origin.event.correlationId,
      causationId: origin.event.id,
      meta: { fromRun: maintRunId },
      idempotencyKey: `drv:emit:${maintRunId}:n4:1`,
      test: false,
    });
    expect(requested.data).toEqual({
      workOrderId: 'WO-5012',
      unit: '4B',
      category: 'heating',
      severity: 'urgent',
      conversationId: 'conv_4b_1',
    });
    const emitStep = maintSteps.find((s) => s.nodeId === 'n4');
    expect(emitStep?.output).toEqual({
      eventId: requested.id,
      event: 'maintenance.dispatch.requested',
      status: 'accepted',
      hop: 1,
      runIds: [expect.any(String)],
    });

    // The dispatch flow started from the emitted event, one hop further, and confirmed back.
    const [dispatchRunId] = (emitStep?.output as { runIds: RunId[] } | undefined)?.runIds ?? [];
    if (!dispatchRunId) throw new Error('no dispatch run');
    const dispatch = await runOf(t, dispatchRunId);
    expect(dispatch).toMatchObject({
      flowId: dispatchFlow,
      status: 'completed',
      eventId: requested.id,
      correlationId: origin.event.correlationId,
      hop: 1,
    });
    expect(confirmed).toMatchObject({
      source: { kind: 'flow', id: dispatchFlow, label: 'Contractor dispatch' },
      correlationId: origin.event.correlationId,
      causationId: requested.id,
      meta: { fromRun: dispatchRunId },
    });
    expect(confirmed.data).toEqual({
      workOrderId: 'WO-5012',
      contractor: 'HomeFix London',
      eta: 'tomorrow 09:00 to 11:00',
      conversationId: 'conv_4b_1',
    });
    expect(ran).toEqual([
      'Classify severity',
      'Create work order',
      'Look up SLA and contractors',
      'Choose contractor and slot',
      'Book contractor by SMS',
    ]);
    expect((await ledgerOf(t, dispatchRunId)).map((e) => e.type)).toEqual([
      'run.started',
      'step.completed',
      'step.completed',
      'step.completed',
      'step.completed',
      'run.completed',
    ]);
  });

  it('New booking welcome sleeps until three days before arrival, then hands over to Guest reply', async () => {
    const t = await makeTenant();
    await seed(t, 'f_welcome');
    const replyFlow = await seed(t, 'f_reply');
    const { registry } = stubbed();
    const deps = depsWith(registry);

    const webhookId = newId('whk');
    const origin = await send(t, {
      name: 'pms.booking.created',
      data: {
        reservationId: 'AA-26050',
        guestName: 'Ada Lovelace',
        unit: '2A',
        conversationId: 'conv_2a_1',
      },
      source: { kind: 'webhook', id: webhookId, label: 'PMS' },
      principal: { kind: 'webhook', webhookId, workspaceId: t.ws, signatureVerified: true },
      idempotencyBasis: { kind: 'webhook', bodySha256: 'a'.repeat(64) },
    });
    const [welcomeRunId] = origin.routed.runIds as RunId[];
    if (!welcomeRunId) throw new Error('no welcome run');

    // D-11 form 3: `until <arrival> - P3D`, a date at 00:00 in the organisation's time zone.
    await drain(queue, clock, deps);
    const sleeping = (await stepsOf(t, welcomeRunId)).find((s) => s.type === 'delay');
    expect(sleeping).toMatchObject({ status: 'waiting', resumeAt: '2026-12-09T00:00:00.000Z' });
    expect(queue.pending(QUEUE_NAMES.runAdvance, welcomeRunId)[0]?.startAfter).toBe(
      Date.parse('2026-12-09T00:00:00.000Z'),
    );
    expect((await eventsOf(t)).map((e) => e.name)).toEqual(['pms.booking.created']);

    await drain(queue, clock, deps, { untilIdle: true });
    expect((await runOf(t, welcomeRunId)).status).toBe('completed');
    const welcome = (await eventsOf(t)).find((e) => e.name === 'guest.reply.requested');
    expect(welcome).toMatchObject({
      ts: '2026-12-09T00:00:00.000Z',
      hop: 1,
      causationId: origin.event.id,
      correlationId: origin.event.correlationId,
      meta: { fromRun: welcomeRunId },
    });
    expect(welcome?.data).toEqual({
      conversationId: 'conv_2a_1',
      reservationId: 'AA-26050',
      guestName: 'Ada Lovelace',
      unit: '2A',
      firstName: 'Ada',
      arrival: '2026-12-12',
      topic: 'welcome',
    });
    const reply = (await runsOf(t)).find((r) => r.flowId === replyFlow);
    expect(reply).toMatchObject({ status: 'completed', hop: 1, eventId: welcome?.id });
  });

  it('a test run of a flow with an emit step publishes nothing (FR-67)', async () => {
    const t = await makeTenant();
    const dispatchFlow = await seed(t, 'f_dispatch');
    const { registry } = stubbed();
    const result = await send(t, {
      name: 'maintenance.dispatch.requested',
      data: { workOrderId: 'WO-1', unit: '4B', category: 'heating', conversationId: 'c' },
      test: true,
    });
    const [runId] = result.routed.runIds as RunId[];
    if (!runId) throw new Error('no test run');
    await drain(queue, clock, depsWith(registry), { untilIdle: true });
    expect(await runOf(t, runId)).toMatchObject({
      flowId: dispatchFlow,
      status: 'completed',
      test: true,
    });
    const emit = (await stepsOf(t, runId)).find((s) => s.type === 'emit');
    expect(emit?.output).toEqual({ dryRun: true, event: 'maintenance.dispatch.confirmed' });
    expect((await eventsOf(t)).map((e) => e.name)).toEqual(['maintenance.dispatch.requested']);
  });
});

describe('condition steps branch on an upstream step (FR-61)', () => {
  async function checkin(t: Tenant, decision: string) {
    const { registry } = stubbed();
    const result = await send(t, {
      name: 'guest.checkin.early_request',
      data: {
        reservationId: `AA-${decision}`,
        requestedTime: '11:00',
        conversationId: 'conv_1',
        guestName: 'Ada Lovelace',
        scriptedDecision: decision,
      },
    });
    const [runId] = result.routed.runIds as RunId[];
    if (!runId) throw new Error('no check-in run');
    await drain(queue, clock, depsWith(registry), { untilIdle: true });
    const steps = await stepsOf(t, runId);
    return { run: await runOf(t, runId), condition: steps.find((s) => s.nodeId === 'n5') };
  }

  it('Early check-in request skips sign-off when the policy approves free, and asks for it otherwise', async () => {
    const t = await makeTenant();
    await seed(t, 'f_checkin');

    const free = await checkin(t, 'approve_free');
    expect(free.run).toMatchObject({ status: 'completed' });
    expect(free.condition).toMatchObject({
      status: 'completed',
      port: 'true',
      input: {
        step: 'Apply early check-in policy',
        field: 'decision',
        op: 'eq',
        value: 'approve_free',
      },
      output: { value: 'approve_free', op: 'eq', expected: 'approve_free', result: true },
    });
    const reply = (await eventsOf(t)).find((e) => e.name === 'guest.reply.requested');
    expect(reply?.data).toEqual({
      conversationId: 'conv_1',
      reservationId: 'AA-approve_free',
      guestName: 'Ada Lovelace',
      unit: null,
      requestedTime: '11:00',
      decision: 'approve_free',
      topic: 'early_checkin',
    });

    const review = await checkin(t, 'needs_review');
    expect(review.condition).toMatchObject({ port: 'false', output: { result: false } });
    expect(review.run).toMatchObject({ status: 'waiting', cursor: 'n6' });
  });
});

function emitFlow(on: string, emit: string, name: string): FlowDefinition {
  return flowDefinitionSchema.parse({
    schemaVersion: 1,
    trigger: { kind: 'event', name: on },
    settings: DEFAULT_FLOW_SETTINGS,
    nodes: [
      { id: 'n1', type: 'trigger', name: 'Trigger', x: 0, y: 0, cfg: { kind: 'event', name: on } },
      {
        id: 'n2',
        type: 'emit',
        name,
        x: 0,
        y: 100,
        cfg: { event: emit, data: { ticket: '{{ event.data.ticket }}' } },
      },
    ],
    edges: [{ id: 'n1-n2-out', from: 'n1', to: 'n2', port: 'out' }],
  });
}

describe('an attempt that runs again after a crash publishes once (D-06, D-19)', () => {
  it('counts the gateway duplicate of its own derived key as published', async () => {
    const t = await makeTenant();
    const ping = await publishFlow(t, emitFlow('loop.ping', 'loop.pong', 'Send pong'), {
      name: 'Ping',
    });
    const origin = await send(t, { name: 'loop.ping', data: { ticket: 'T-2' } });
    const [runId] = origin.routed.runIds as RunId[];
    if (!runId) throw new Error('no run');
    // What the interrupted first execution of attempt 1 already published.
    const first = await publish(
      t.ctx,
      {
        workspaceId: t.ws,
        name: 'loop.pong',
        data: { ticket: 'T-2' },
        source: { kind: 'flow', id: ping, label: 'Ping' },
        principal: { kind: 'internal', service: 'flow', id: ping, workspaceId: t.ws },
        causationId: origin.event.id as EventId,
        idempotencyBasis: { kind: 'emit', runId, nodeId: 'n2', attempt: 1 },
        meta: { fromRun: runId },
      },
      { clock, router: createFlowRouter({ queue }) },
    );
    expect(first.accepted).toBe(true);

    const { registry } = stubbed();
    await drain(queue, clock, depsWith(registry), { untilIdle: true });
    expect(await runOf(t, runId)).toMatchObject({ status: 'completed' });
    const [step] = await stepsOf(t, runId);
    expect(step?.output).toEqual({
      eventId: first.event.id,
      event: 'loop.pong',
      status: 'accepted',
      duplicate: true,
    });
    const pongs = (await eventsOf(t)).filter((e) => e.name === 'loop.pong');
    expect(pongs.map((e) => e.status)).toEqual(['accepted', 'blocked']);
  });
});

describe('loops between flows stop at the hop limit (FR-22 #6, D-10, D-19)', () => {
  it('two flows that trigger each other run until the gateway blocks hop 9, failing that run', async () => {
    const t = await makeTenant();
    const ping = await publishFlow(t, emitFlow('loop.ping', 'loop.pong', 'Send pong'), {
      name: 'Ping',
    });
    const pong = await publishFlow(t, emitFlow('loop.pong', 'loop.ping', 'Send ping'), {
      name: 'Pong',
    });
    const { registry } = stubbed();
    const origin = await send(t, { name: 'loop.ping', data: { ticket: 'T-1' } });
    await drain(queue, clock, depsWith(registry), { untilIdle: true, maxJobs: 1000 });

    // Default policy: maxHops 8, loop detection on. Hops 0..8 start runs; hop 9 is blocked.
    const all = await eventsOf(t);
    expect(all.map((e) => [e.hop, e.status])).toEqual([
      ...Array.from({ length: 9 }, (_, hop) => [hop, 'accepted']),
      [9, 'blocked'],
    ]);
    expect(new Set(all.map((e) => e.correlationId))).toEqual(new Set([origin.event.correlationId]));
    const blocked = all.at(-1);
    expect(blocked).toMatchObject({
      name: 'loop.pong',
      reason: 'Hop limit exceeded (9 of 8): possible loop between flows or agents',
      data: { ticket: 'T-1' },
    });

    const allRuns = await runsOf(t);
    expect(allRuns.map((r) => [r.hop, r.flowId, r.status])).toEqual(
      Array.from({ length: 9 }, (_, hop) => [
        hop,
        hop % 2 === 0 ? ping : pong,
        hop === 8 ? 'failed' : 'completed',
      ]),
    );
    const last = allRuns.at(-1);
    if (!last) throw new Error('no runs');
    const expectedError =
      'Send pong: Gateway blocked loop.pong: Hop limit exceeded (9 of 8): possible loop between flows or agents';
    expect(last.error).toBe(expectedError);
    // Not retryable: one attempt, then the run fails.
    const [step] = await stepsOf(t, last.id as RunId);
    expect(step).toMatchObject({ status: 'failed', attempt: 1 });
    expect((await ledgerOf(t, last.id as RunId)).map((e) => e.type)).toEqual([
      'run.started',
      'step.failed',
      'run.failed',
    ]);
    // The blocked event is on the ledger too.
    const ledger = await withTenant(t.ctx, (tx) =>
      tx
        .select({ type: schema.ledgerEntries.type, subject: schema.ledgerEntries.subject })
        .from(schema.ledgerEntries)
        .where(eq(schema.ledgerEntries.workspaceId, t.ws)),
    );
    expect(
      ledger.filter((e) => e.type === 'event.blocked').map((e) => e.subject.id as EventId),
    ).toEqual([blocked?.id]);
  });
});
