// Command palette search against the real migrations and RLS (T6.5, FR-123, SEC-01): flows, agents,
// contracts, runs and events of the workspace by name, ID or correlation ID; runs and events only
// from two characters; nothing from another organisation.

import {
  closeDatabase,
  configureDatabase,
  type JobQueue,
  runMigrations,
  schema,
  type TenantCtx,
  withTenant,
} from '@weir/db';
import { createFlowRouter, publish } from '@weir/gateway';
import { blankFlowDraft, type FlowDraft, NotFound, signUpSchema } from '@weir/schemas';
import { startPostgres, type TestPostgres } from '@weir/testing';
import { eq } from 'drizzle-orm';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { seedSampleAgents } from '../agents/sample-agents';
import { seedSampleContracts } from '../contracts/sample-contracts';
import { createFlow, publishFlow } from '../flows/manage';
import { type SignUpCreated, signUpOwner } from '../identity/sign-up';
import { type PaletteSearchReader, searchPalette } from './palette';

const EVENT = 'guest.checkout.late_request';
const silentQueue: JobQueue = {
  send: async () => '1',
  schedule: async () => '1',
  cancelQueued: async () => 0,
};

let pg: TestPostgres;
let counter = 0;

async function signUp(): Promise<SignUpCreated> {
  counter += 1;
  const result = await signUpOwner(
    signUpSchema.parse({
      name: 'Morgan West',
      email: `owner${counter}@palette.example`,
      password: 'correct horse battery staple',
      organisationName: `Palette ${counter}`,
      terms: true,
    }),
    { hashPassword: async (p: string) => `test-hash:${p.length}` },
  );
  if (result.kind !== 'created') throw new Error('sign-up failed');
  return result;
}

const tenantOf = (created: SignUpCreated): TenantCtx => ({
  orgId: created.orgId,
  workspaceIds: [created.workspaceId],
  userId: created.userId,
  actor: { kind: 'human', id: created.userId, label: 'Morgan West' },
});

/** trigger -> "Notify desk" (emit). */
function lateDraft(): FlowDraft {
  const blank = blankFlowDraft({ kind: 'event', name: EVENT });
  return {
    ...blank,
    nodes: [
      ...blank.nodes,
      {
        id: 'n2',
        type: 'emit',
        name: 'Notify desk',
        x: 400,
        y: 180,
        cfg: { event: 'guest.reply.requested', data: { id: '{{ event.data.id }}' } },
      },
    ],
    edges: [{ id: 'n1-n2-out', from: 'n1', to: 'n2', port: 'out' }],
  };
}

const readerOf = (created: SignUpCreated, role = 'viewer'): PaletteSearchReader => ({
  tenant: tenantOf(created),
  workspace: { id: created.workspaceId },
  role,
});

describe('searchPalette', () => {
  let acme: SignUpCreated;
  let bravo: SignUpCreated;
  let flowId: string;
  let runId: string;
  let eventId: string;
  let correlationId: string;
  let oldRunId: string;
  let oldEventId: string;
  let agent: { id: string; name: string };
  let contract: { id: string; name: string };

  beforeAll(async () => {
    pg = await startPostgres({ migrate: runMigrations });
    await configureDatabase({ appUrl: pg.appUrl, ownerUrl: pg.ownerUrl });
    acme = await signUp();
    bravo = await signUp();
    const tenant = tenantOf(acme);
    const ws = acme.workspaceId;
    const owner = { tenant, role: 'owner' };
    const flow = await createFlow(owner, ws, {
      name: 'Late checkout',
      draft: lateDraft(),
    });
    flowId = flow.id;
    await publishFlow(owner, ws, flow.id, { expectedRevision: 1, note: 'First version' });
    const seededContracts = await seedSampleContracts(owner, ws, 'arvel');
    await seedSampleAgents(owner, ws, 'arvel', seededContracts);
    const sent = await publish(
      tenant,
      {
        workspaceId: ws,
        name: EVENT,
        data: { id: 'R-1' },
        source: { kind: 'human', id: acme.userId, label: 'Morgan West' },
        principal: { kind: 'session', userId: acme.userId },
        test: false,
      },
      {
        clock: { now: () => new Date() },
        router: createFlowRouter({ queue: silentQueue }),
      },
    );
    eventId = sent.event.id;
    correlationId = sent.event.correlationId;
    runId = String(sent.routed.runIds[0]);
    // An old run and event: text matching is bounded to the recent window, exact IDs are not.
    const old = await publish(
      tenant,
      {
        workspaceId: ws,
        name: EVENT,
        data: { id: 'R-0' },
        source: { kind: 'human', id: acme.userId, label: 'Morgan West' },
        principal: { kind: 'session', userId: acme.userId },
        test: false,
      },
      {
        clock: { now: () => new Date(Date.now() - 60 * 24 * 3600 * 1000) },
        router: createFlowRouter({ queue: silentQueue }),
      },
    );
    oldEventId = old.event.id;
    oldRunId = String(old.routed.runIds[0]);
    [agent, contract] = await withTenant(tenant, async (tx) => {
      const [a] = await tx
        .select({ id: schema.agents.id, name: schema.agents.name })
        .from(schema.agents)
        .where(eq(schema.agents.workspaceId, ws))
        .limit(1);
      const [c] = await tx
        .select({ id: schema.contracts.id, name: schema.contracts.name })
        .from(schema.contracts)
        .where(eq(schema.contracts.workspaceId, ws))
        .limit(1);
      if (!a || !c) throw new Error('seed missing');
      return [a, c] as const;
    });
  });

  afterAll(async () => {
    await closeDatabase();
    await pg?.stop();
  });

  it('returns nothing for an empty query', async () => {
    expect(await searchPalette(readerOf(acme), '   ')).toEqual({
      flows: [],
      agents: [],
      contracts: [],
      runs: [],
      events: [],
    });
  });

  it('finds a run, its event and its flow by run ID, event ID and correlation ID', async () => {
    const byRun = await searchPalette(readerOf(acme), runId.toUpperCase());
    expect(byRun.runs).toEqual([{ id: runId, flowName: 'Late checkout' }]);
    const byEvent = await searchPalette(readerOf(acme), eventId);
    expect(byEvent.events).toEqual([{ id: eventId, name: EVENT }]);
    const byCorrelation = await searchPalette(readerOf(acme), correlationId);
    expect(byCorrelation.runs.map((r) => r.id)).toEqual([runId]);
    expect(byCorrelation.events.map((e) => e.id)).toEqual([eventId]);
  });

  it('matches flows by name, trigger and ID, and runs by flow name', async () => {
    const byName = await searchPalette(readerOf(acme), 'late CHECK');
    expect(byName.flows).toEqual([{ id: flowId, name: 'Late checkout', version: 1 }]);
    expect(byName.runs.map((r) => r.id)).toEqual([runId]);
    expect((await searchPalette(readerOf(acme), 'late_request')).flows).toHaveLength(1);
    expect((await searchPalette(readerOf(acme), flowId)).flows).toHaveLength(1);
    // An ID matches from its start when the query looks like one, never by a random substring.
    const flowPrefix = await searchPalette(readerOf(acme), flowId.slice(0, 10));
    expect(flowPrefix.flows.map((f) => f.id)).toContain(flowId);
    expect((await searchPalette(readerOf(acme), flowId.slice(4, 12))).flows).toEqual([]);
    const runPrefix = await searchPalette(readerOf(acme), runId.slice(0, 12));
    expect(runPrefix.runs.map((r) => r.id)).toContain(runId);
    expect((await searchPalette(readerOf(acme), runId.slice(5, 14))).runs).toEqual([]);
  });

  it('matches old runs and events by exact ID only, text within the recent window (D-155)', async () => {
    const byName = await searchPalette(readerOf(acme), EVENT);
    expect(byName.events.map((e) => e.id)).toEqual([eventId]);
    expect((await searchPalette(readerOf(acme), oldRunId)).runs.map((r) => r.id)).toEqual([
      oldRunId,
    ]);
    expect((await searchPalette(readerOf(acme), oldEventId)).events.map((e) => e.id)).toEqual([
      oldEventId,
    ]);
  });

  it('matches agents and contracts by name and ID', async () => {
    const byAgent = await searchPalette(readerOf(acme), agent.name.slice(0, 5));
    expect(byAgent.agents.map((a) => a.id)).toContain(agent.id);
    expect((await searchPalette(readerOf(acme), agent.id)).agents).toHaveLength(1);
    const byContract = await searchPalette(readerOf(acme), contract.name);
    expect(byContract.contracts.map((c) => c.id)).toContain(contract.id);
    const byId = (await searchPalette(readerOf(acme), contract.id)).contracts;
    expect(byId).toEqual([{ id: contract.id, name: contract.name, version: expect.any(Number) }]);
  });

  it('searches runs and events only from two characters, and treats % and _ literally', async () => {
    const one = await searchPalette(readerOf(acme), 'l');
    expect(one.runs).toEqual([]);
    expect(one.events).toEqual([]);
    expect(one.flows).toHaveLength(1);
    const wildcard = await searchPalette(readerOf(acme), '%%');
    expect(wildcard).toMatchObject({ flows: [], runs: [], events: [] });
  });

  it('sees nothing of another organisation and refuses a workspace outside the tenant', async () => {
    const other = await searchPalette(readerOf(bravo), runId);
    expect(other.runs).toEqual([]);
    expect((await searchPalette(readerOf(bravo), 'Late checkout')).flows).toEqual([]);
    await expect(
      searchPalette({ ...readerOf(bravo), workspace: { id: acme.workspaceId } }, 'late'),
    ).rejects.toBeInstanceOf(NotFound);
  });

  it('leaves out runs and events for a role without read access', async () => {
    const results = await searchPalette(readerOf(acme, 'nobody'), correlationId);
    expect(results.runs).toEqual([]);
    expect(results.events).toEqual([]);
  });
});
