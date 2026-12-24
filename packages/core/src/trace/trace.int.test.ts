// The causation trace against the real migrations and roles (T2.9, FR-26, FR-78, SEC-01, D-109):
// a two-flow emit chain read back as a tree, a sibling chain kept apart, permissions, malformed
// and foreign correlations, and tenant isolation.

import {
  type AgentTurnId,
  agentTurns,
  closeDatabase,
  configureDatabase,
  type EventId,
  type JobQueue,
  type RunId,
  runMigrations,
  type TenantCtx,
  type WorkspaceId,
  withTenant,
} from '@weir/db';
import { createFlowRouter, publish } from '@weir/gateway';
import { blankFlowDraft, type FlowDraft, Forbidden, NotFound, signUpSchema } from '@weir/schemas';
import { startPostgres, type TestPostgres } from '@weir/testing';
import { eq } from 'drizzle-orm';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { AgentActor } from '../agents/access';
import { seedSampleAgents } from '../agents/sample-agents';
import { seedSampleContracts } from '../contracts/sample-contracts';
import type { EventsReader } from '../events/query';
import type { FlowActor } from '../flows/access';
import { createFlow, publishFlow } from '../flows/manage';
import { type SignUpCreated, signUpOwner } from '../identity/sign-up';
import type { TraceNode } from './build';
import { getCausationTrace, traceTurnOutcome } from './query';

const T0 = Date.parse('2026-12-05T10:00:00.000Z');

let pg: TestPostgres;
let counter = 0;

beforeAll(async () => {
  pg = await startPostgres({ migrate: runMigrations });
  await configureDatabase({ appUrl: pg.appUrl, ownerUrl: pg.ownerUrl });
});

afterAll(async () => {
  await closeDatabase();
  await pg?.stop();
});

const silentQueue: JobQueue = {
  send: async () => '1',
  schedule: async () => '1',
  cancelQueued: async () => 0,
};

interface Setup {
  created: SignUpCreated;
  ws: WorkspaceId;
  tenant: TenantCtx;
  reader: EventsReader;
  /** Flow IDs: Order intake, Order confirmation. */
  flows: [string, string];
}

async function setup(): Promise<Setup> {
  counter += 1;
  const result = await signUpOwner(
    signUpSchema.parse({
      name: 'Morgan West',
      email: `owner${counter}@trace.example`,
      password: 'correct horse battery staple',
      organisationName: `Trace ${counter}`,
      terms: true,
    }),
    { hashPassword: async (p: string) => `test-hash:${p.length}` },
  );
  if (result.kind !== 'created') throw new Error('sign-up failed');
  const ws = result.workspaceId;
  const tenant: TenantCtx = {
    orgId: result.orgId,
    workspaceIds: [ws],
    userId: result.userId,
    actor: { kind: 'human', id: result.userId, label: 'Morgan West' },
  };
  const actor: FlowActor = { tenant, role: 'owner' };
  const flows: string[] = [];
  for (const [name, trigger, emits] of [
    ['Order intake', 'order.placed', 'order.confirmed'],
    ['Order confirmation', 'order.confirmed', 'order.notified'],
  ] as const) {
    const flow = await createFlow(actor, ws, { name, draft: emitDraft(trigger, emits) });
    await publishFlow(actor, ws, flow.id, { expectedRevision: 1, note: 'First version' });
    flows.push(flow.id);
  }
  return {
    created: result,
    ws,
    tenant,
    reader: { tenant, workspace: { id: ws }, role: 'viewer' },
    flows: flows as [string, string],
  };
}

/** trigger -> "Emit {event}". */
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

async function send(
  s: Setup,
  name: string,
  options: { seconds: number; causationId?: EventId; emit?: { flowId: string; runId: RunId } },
) {
  const { emit } = options;
  const result = await publish(
    s.tenant,
    {
      workspaceId: s.ws,
      name,
      data: { guest: 'Amelia Hart' },
      ...(emit
        ? {
            source: { kind: 'flow', id: emit.flowId, label: 'A flow' },
            principal: { kind: 'internal', service: 'flow', id: emit.flowId, workspaceId: s.ws },
            meta: { fromRun: emit.runId },
            idempotencyBasis: { kind: 'emit', runId: emit.runId, nodeId: 'n2', attempt: 1 },
          }
        : {
            source: { kind: 'human', id: s.created.userId, label: 'Morgan West' },
            principal: { kind: 'session', userId: s.created.userId },
          }),
      ...(options.causationId ? { causationId: options.causationId } : {}),
    },
    {
      clock: { now: () => new Date(T0 + options.seconds * 1000) },
      router: createFlowRouter({ queue: silentQueue }),
    },
  );
  return { event: result.event, runIds: result.routed.runIds as RunId[] };
}

function outline(nodes: TraceNode[], depth = 0): string[] {
  return nodes.flatMap((node) => [
    `${'  '.repeat(depth)}${node.kind}:${node.kind === 'run' ? node.flowName : node.kind === 'event' ? node.name : node.agentName}`,
    ...outline(node.children, depth + 1),
  ]);
}

describe('getCausationTrace (FR-26, FR-78)', () => {
  it('nests a two-flow emit chain and leaves other correlations out', async () => {
    const s = await setup();
    const placed = await send(s, 'order.placed', { seconds: 0 });
    const intake = placed.runIds[0] as RunId;
    // What the emit step of "Order intake" publishes (D-107): the trigger as cause, fromRun.
    const confirmed = await send(s, 'order.confirmed', {
      seconds: 1,
      causationId: placed.event.id as EventId,
      emit: { flowId: s.flows[0], runId: intake },
    });
    const confirmation = confirmed.runIds[0] as RunId;
    await send(s, 'order.notified', {
      seconds: 2,
      causationId: confirmed.event.id as EventId,
      emit: { flowId: s.flows[1], runId: confirmation },
    });
    // Another chain in the same workspace.
    await send(s, 'order.placed', { seconds: 3 });

    const trace = await getCausationTrace(s.reader, placed.event.correlationId);
    expect(trace.correlationId).toBe(placed.event.correlationId);
    expect(trace.truncatedAt).toBeNull();
    expect(outline(trace.nodes)).toEqual([
      'event:order.placed',
      '  run:Order intake',
      '    event:order.confirmed',
      '      run:Order confirmation',
      '        event:order.notified',
    ]);
    const [root] = trace.nodes;
    expect(root).toMatchObject({
      kind: 'event',
      id: placed.event.id,
      status: 'accepted',
      source: { kind: 'human', label: 'Morgan West' },
      test: false,
      replayOf: null,
    });
    expect(root?.children[0]).toMatchObject({
      kind: 'run',
      id: intake,
      flowVersion: 1,
      draftRevision: null,
      status: 'queued',
    });
    // Display fields only: the payload never reaches the trace.
    expect(JSON.stringify(trace)).not.toContain('Amelia');
  });

  it('is NotFound for an unknown correlation and for a malformed one (D-177)', async () => {
    const s = await setup();
    await expect(getCausationTrace(s.reader, 'cor_00000000000000000000000000')).rejects.toThrow(
      NotFound,
    );
    await expect(getCausationTrace(s.reader, 'evt_00000000000000000000000000')).rejects.toThrow(
      NotFound,
    );
    await expect(getCausationTrace(s.reader, 'nope')).rejects.toThrow(NotFound);
  });

  it('never shows another tenant’s chain (RLS) and refuses readers without access', async () => {
    const a = await setup();
    const b = await setup();
    const placed = await send(a, 'order.placed', { seconds: 0 });
    await expect(getCausationTrace(b.reader, placed.event.correlationId)).rejects.toThrow(NotFound);
    // A workspace outside the tenant context.
    await expect(
      getCausationTrace({ ...b.reader, workspace: { id: a.ws } }, placed.event.correlationId),
    ).rejects.toThrow(NotFound);
    await expect(
      getCausationTrace({ ...a.reader, role: 'nobody' }, placed.event.correlationId),
    ).rejects.toThrow(Forbidden);
  });
});

describe('getCausationTrace: agent turns (T3.8, D-123)', () => {
  it('nests the turn under the message it answered and the contract call under the turn', async () => {
    const s = await setup();
    const actor = { tenant: s.tenant, role: 'owner' } as AgentActor;
    const contracts = await seedSampleContracts(actor, s.ws, 'arvel');
    const agents = await seedSampleAgents(actor, s.ws, 'arvel', contracts);
    const guest = agents.find((a) => a.key === 'guest');
    if (!guest) throw new Error('Guest Experience was not seeded');
    const message = await publish(
      s.tenant,
      {
        workspaceId: s.ws,
        name: 'guest.message.received',
        data: { conversationId: 'conv-1', guestName: 'Amelia Hart', message: 'Early check-in?' },
        source: { kind: 'human', id: s.created.userId, label: 'Morgan West' },
        principal: { kind: 'session', userId: s.created.userId },
      },
      { clock: { now: () => new Date(T0) }, router: createFlowRouter({ queue: silentQueue }) },
    );
    const [turnId] = message.routed.turnIds as AgentTurnId[];
    expect(turnId).toBeDefined();
    const correlationId = message.event.correlationId;

    const queued = await getCausationTrace(s.reader, correlationId);
    expect(outline(queued.nodes)).toEqual([
      'event:guest.message.received',
      '  turn:Guest Experience',
    ]);
    expect(queued.nodes[0]?.children[0]).toMatchObject({ kind: 'turn', outcome: 'working' });

    // What the turn worker publishes (FR-43): the agent as source, the message as cause, viaTurn.
    const call = await publish(
      s.tenant,
      {
        workspaceId: s.ws,
        name: 'guest.checkin.early_request',
        data: {
          reservationId: 'AA-24811',
          guestName: 'Amelia Hart',
          requestedTime: '11:00',
          conversationId: 'conv-1',
        },
        source: { kind: 'agent', id: guest.agentId, label: 'Guest Experience' },
        principal: { kind: 'internal', service: 'agent', id: guest.agentId, workspaceId: s.ws },
        causationId: message.event.id as EventId,
        idempotencyBasis: {
          kind: 'agent',
          triggerEventId: message.event.id as EventId,
          contractName: 'guest.checkin.early_request',
        },
        meta: { viaTurn: turnId },
      },
      {
        clock: { now: () => new Date(T0 + 2000) },
        router: createFlowRouter({ queue: silentQueue }),
      },
    );
    expect(call.accepted).toBe(true);
    await withTenant(s.tenant, (tx) =>
      tx
        .update(agentTurns)
        .set({
          status: 'completed',
          action: 'called_contract',
          contractName: 'guest.checkin.early_request',
          callEventId: call.event.id as EventId,
        })
        .where(eq(agentTurns.id, turnId as AgentTurnId)),
    );
    const settled = await getCausationTrace(s.reader, correlationId);
    expect(outline(settled.nodes)).toEqual([
      'event:guest.message.received',
      '  turn:Guest Experience',
      '    event:guest.checkin.early_request',
    ]);
    expect(settled.nodes[0]?.children[0]).toMatchObject({
      kind: 'turn',
      agentId: guest.agentId,
      outcome: 'called',
    });
  });

  it('words every stored outcome', () => {
    const at = (status: string, action: string | null, retrievedChunks = 0) =>
      traceTurnOutcome({ status, action, retrievedChunks });
    expect(at('queued', null)).toBe('working');
    expect(at('running', 'answered')).toBe('working');
    expect(at('completed', 'answered', 2)).toBe('answered');
    expect(at('completed', 'answered')).toBe('replied');
    expect(at('completed', 'called_contract')).toBe('called');
    expect(at('completed', 'blocked')).toBe('blocked');
    expect(at('completed', 'over_budget')).toBe('over_budget');
    expect(at('completed', 'failed')).toBe('failed');
    expect(at('completed', 'skipped')).toBe('skipped');
  });
});
