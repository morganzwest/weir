// What an event triggered and what listens to a name, against the real migrations and RLS (FR-20,
// FR-26, prototype main-pages.md §2 and §4.1): agent turns on the event sheet and the Events
// table's agent indicator, the send dialog's listeners, the recorded hop limit and the counts.

import {
  type AgentTurnId,
  agentTurns,
  closeDatabase,
  configureDatabase,
  type JobQueue,
  runMigrations,
  type TenantCtx,
  type UserId,
  type WorkspaceId,
  withTenant,
} from '@weir/db';
import { createFlowRouter, publish } from '@weir/gateway';
import { blankFlowDraft, DEFAULT_EVENT_FILTERS, type FlowDraft, signUpSchema } from '@weir/schemas';
import { startPostgres, type TestPostgres } from '@weir/testing';
import { eq } from 'drizzle-orm';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { AgentActor } from '../agents/access';
import { seedSampleAgents } from '../agents/sample-agents';
import { seedSampleContracts } from '../contracts/sample-contracts';
import type { FlowActor } from '../flows/access';
import { createFlow, publishFlow } from '../flows/manage';
import { signUpOwner } from '../identity/sign-up';
import {
  countEvents,
  type EventsReader,
  getEventDetail,
  listEventListeners,
  listEvents,
  recordedHopLimit,
} from './query';

const T0 = Date.parse('2026-12-05T10:00:00.000Z');
const silentQueue: JobQueue = {
  send: async () => '1',
  schedule: async () => '1',
  cancelQueued: async () => 0,
};

let pg: TestPostgres;
let tenant: TenantCtx;
let ws: WorkspaceId;
let userId: UserId;
let reader: EventsReader;
let guestAgentId: string;

beforeAll(async () => {
  pg = await startPostgres({ migrate: runMigrations });
  await configureDatabase({ appUrl: pg.appUrl, ownerUrl: pg.ownerUrl });
  const result = await signUpOwner(
    signUpSchema.parse({
      name: 'Morgan West',
      email: 'owner@triggered.example',
      password: 'correct horse battery staple',
      organisationName: 'Triggered',
      terms: true,
    }),
    { hashPassword: async (p: string) => `test-hash:${p.length}` },
  );
  if (result.kind !== 'created') throw new Error('sign-up failed');
  ws = result.workspaceId;
  userId = result.userId;
  tenant = {
    orgId: result.orgId,
    workspaceIds: [ws],
    userId,
    actor: { kind: 'human', id: userId, label: 'Morgan West' },
  };
  reader = { tenant, workspace: { id: ws }, role: 'viewer' };
  const actor = { tenant, role: 'owner' } as AgentActor & FlowActor;
  const contracts = await seedSampleContracts(actor, ws, 'arvel');
  const agents = await seedSampleAgents(actor, ws, 'arvel', contracts);
  const guest = agents.find((a) => a.key === 'guest');
  if (!guest) throw new Error('Guest Experience was not seeded');
  guestAgentId = guest.agentId;
  for (const name of ['Order intake', 'Order audit']) {
    const flow = await createFlow(actor, ws, {
      name,
      draft: emitDraft('order.placed', 'order.noted'),
    });
    await publishFlow(actor, ws, flow.id, { expectedRevision: 1, note: 'First version' });
  }
});

/** trigger -> "Emit {event}", the smallest valid flow. */
function emitDraft(trigger: string, event: string): FlowDraft {
  const blank = blankFlowDraft({ kind: 'event', name: trigger });
  return {
    ...blank,
    nodes: [
      ...blank.nodes,
      { id: 'n2', type: 'emit', name: `Emit ${event}`, x: 400, y: 180, cfg: { event, data: {} } },
    ],
    edges: [{ id: 'n1-n2-out', from: 'n1', to: 'n2', port: 'out' }],
  };
}

afterAll(async () => {
  await closeDatabase();
  await pg?.stop();
});

async function send(name: string, data: Record<string, unknown>, seconds: number) {
  return publish(
    tenant,
    {
      workspaceId: ws,
      name,
      data,
      source: { kind: 'human', id: userId, label: 'Morgan West' },
      principal: { kind: 'session', userId },
    },
    {
      clock: { now: () => new Date(T0 + seconds * 1000) },
      router: createFlowRouter({ queue: silentQueue }),
    },
  );
}

describe('what an event triggered', () => {
  it('lists the agent turn with its outcome and flags the row as answered by an agent', async () => {
    const message = await send(
      'guest.message.received',
      { conversationId: 'conv-1', guestName: 'Amelia Hart', message: 'Early check-in?' },
      1,
    );
    const [turnId] = message.routed.turnIds as AgentTurnId[];
    expect(turnId).toBeDefined();

    const queued = await getEventDetail(reader, message.event.id);
    expect(queued.triggered.turns).toEqual([
      expect.objectContaining({ agentId: guestAgentId, agentName: 'Guest Experience' }),
    ]);
    expect(queued.triggered.turns[0]?.outcome).toBe('working');
    expect(queued.triggered.agentPending).toBe(false);

    const reply = `Yes, ${'a'.repeat(200)}`;
    await withTenant(tenant, (tx) =>
      tx
        .update(agentTurns)
        .set({
          status: 'completed',
          action: 'called_contract',
          contractName: 'guest.checkin.early_request',
          reply,
        })
        .where(eq(agentTurns.id, turnId as AgentTurnId)),
    );
    const settled = await getEventDetail(reader, message.event.id);
    expect(settled.triggered.turns[0]).toMatchObject({
      outcome: 'called',
      contractName: 'guest.checkin.early_request',
    });
    expect(settled.triggered.turns[0]?.reply).toBe(`${reply.slice(0, 120)}…`);

    const page = await listEvents(reader, { filters: DEFAULT_EVENT_FILTERS });
    const row = page.items.find((item) => item.id === message.event.id);
    expect(row).toMatchObject({ runCount: 0, agentTurn: true });
  });

  it('lists runs and no turns for a flow trigger, without the agent flag', async () => {
    const placed = await send('order.placed', { order: 'A-1' }, 2);
    const detail = await getEventDetail(reader, placed.event.id);
    expect(detail.triggered.runs.map((run) => run.flowName).sort()).toEqual([
      'Order audit',
      'Order intake',
    ]);
    expect(detail.triggered.turns).toEqual([]);
    expect(detail.triggered.agentPending).toBe(false);
    const page = await listEvents(reader, { filters: DEFAULT_EVENT_FILTERS });
    expect(page.items.find((item) => item.id === placed.event.id)).toMatchObject({
      runCount: 2,
      agentTurn: false,
    });
  });

  it('takes the hop limit from the recorded check, not today’s policy', async () => {
    expect(recordedHopLimit([{ k: 'Hop limit', ok: true, d: '1 of 5' }])).toBe(5);
    expect(recordedHopLimit([{ k: 'Hop limit', ok: true, d: '0 of 8 (loop detection off)' }])).toBe(
      8,
    );
    expect(recordedHopLimit([{ k: 'Schema', ok: true, d: 'Valid' }])).toBeNull();
    const sent = await send('custom.thing', {}, 3);
    const detail = await getEventDetail(reader, sent.event.id);
    expect(detail.maxHops).toBe(recordedHopLimit(sent.event.checks));
  });

  it('counts the workspace by status in one capped read', async () => {
    const counts = await countEvents(reader);
    expect(counts.all).toBe(counts.accepted + counts.blocked);
    expect(counts.all).toBeGreaterThanOrEqual(3);
  });
});

describe('listEventListeners (send dialog hint)', () => {
  it('describes active contracts and the flows each name triggers', async () => {
    const listeners = await listEventListeners(reader);
    const byName = new Map(listeners.map((listener) => [listener.name, listener]));
    expect(byName.get('billing.refund.request')).toMatchObject({
      contract: { risk: 'high', version: expect.any(Number) },
    });
    expect(byName.get('order.placed')).toEqual({
      name: 'order.placed',
      contract: null,
      flows: ['Order audit', 'Order intake'],
    });
    expect(byName.has('custom.thing')).toBe(false);
    expect(listeners.map((l) => l.name)).toEqual([...listeners.map((l) => l.name)].sort());
  });
});
