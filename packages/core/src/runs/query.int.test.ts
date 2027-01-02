// Run reads against the real migrations and roles (FR-74, FR-78, SEC-01, D-105): the Runs list with
// tabs, flow filter, search and the test toggle, capped counts, one run with its steps, next node
// and wait, the run's ledger card, the event sheet's "What it triggered", and tenant isolation.

import {
  closeDatabase,
  configureDatabase,
  type FlowId,
  type JobQueue,
  newId,
  type RunId,
  runMigrations,
  schema,
  type TenantCtx,
  type WorkspaceId,
  withTenant,
} from '@weir/db';
import { createFlowRouter, publish } from '@weir/gateway';
import { append } from '@weir/ledger';
import {
  blankFlowDraft,
  DEFAULT_RUN_FILTERS,
  type FlowDraft,
  Forbidden,
  NotFound,
  type RunListFilters,
  signUpSchema,
  ValidationFailed,
} from '@weir/schemas';
import { startPostgres, type TestPostgres } from '@weir/testing';
import { eq } from 'drizzle-orm';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { AgentActor } from '../agents/access';
import { seedSampleAgents } from '../agents/sample-agents';
import type { ContractActor } from '../contracts/access';
import { seedSampleContracts } from '../contracts/sample-contracts';
import { getEventDetail, listEvents } from '../events/query';
import type { FlowActor } from '../flows/access';
import { createFlow, publishFlow } from '../flows/manage';
import { type SignUpCreated, signUpOwner } from '../identity/sign-up';
import { cancelRun, retryRun } from './actions';
import {
  countActiveRuns,
  countRecentFailedRuns,
  countRuns,
  getRun,
  latestTestResponses,
  latestTestRunId,
  listRunFlowOptions,
  listRunLedger,
  listRuns,
  type RunsReader,
  workspaceHasRuns,
} from './query';

const { runs, steps } = schema;
const EVENT = 'guest.checkout.late_request';
const T0 = Date.parse('2026-12-05T10:00:00.000Z');
const at = (seconds: number) => new Date(T0 + seconds * 1000).toISOString();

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

async function signUp(): Promise<SignUpCreated> {
  counter += 1;
  const result = await signUpOwner(
    signUpSchema.parse({
      name: 'Morgan West',
      email: `owner${counter}@run-reads.example`,
      password: 'correct horse battery staple',
      organisationName: `Run reads ${counter}`,
    }),
    { hashPassword: async (p: string) => `test-hash:${p.length}` },
  );
  if (result.kind !== 'created') throw new Error('sign-up failed');
  return result;
}

interface Setup {
  created: SignUpCreated;
  ws: WorkspaceId;
  tenant: TenantCtx;
  actor: FlowActor;
  reader: RunsReader;
  late: string;
  wait: string;
}

const tenantOf = (created: SignUpCreated): TenantCtx => ({
  orgId: created.orgId,
  workspaceIds: [created.workspaceId],
  userId: created.userId,
  actor: { kind: 'human', id: created.userId, label: 'Morgan West' },
});

/** trigger -> "Look up reservation" (record) -> "Await dispatch confirmation" (wait). */
function waitDraft(): FlowDraft {
  const blank = blankFlowDraft({ kind: 'event', name: 'maintenance.issue.reported' });
  return {
    ...blank,
    nodes: [
      ...blank.nodes,
      {
        id: 'n2',
        type: 'record',
        name: 'Look up reservation',
        x: 400,
        y: 180,
        cfg: { connector: 'pms', op: 'get', object: 'reservation', key: '{{ event.data.id }}' },
      },
      {
        id: 'n3',
        type: 'wait',
        name: 'Await dispatch confirmation',
        x: 400,
        y: 320,
        cfg: { event: 'maintenance.dispatch.confirmed', match: 'correlationId', timeout: 'PT30M' },
      },
    ],
    edges: [
      { id: 'n1-n2-out', from: 'n1', to: 'n2', port: 'out' },
      { id: 'n2-n3-out', from: 'n2', to: 'n3', port: 'out' },
    ],
  };
}

/** trigger -> "Notify desk" (emit); deduplicated on the reservation ID (D-15). */
function lateDraft(): FlowDraft {
  const blank = blankFlowDraft({ kind: 'event', name: EVENT });
  return {
    ...blank,
    settings: { ...blank.settings, idempotency: '{{ event.data.id }}' },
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

async function setup(): Promise<Setup> {
  const created = await signUp();
  const ws = created.workspaceId;
  const tenant = tenantOf(created);
  const actor: FlowActor = { tenant, role: 'owner' };
  const late = await createFlow(actor, ws, { name: 'Late checkout', draft: lateDraft() });
  await publishFlow(actor, ws, late.id, { expectedRevision: 1, note: 'First version' });
  const wait = await createFlow(actor, ws, { name: 'Maintenance triage', draft: waitDraft() });
  await publishFlow(actor, ws, wait.id, { expectedRevision: 1, note: 'First version' });
  return {
    created,
    ws,
    tenant,
    actor,
    reader: { tenant, workspace: { id: ws }, role: 'viewer' },
    late: late.id,
    wait: wait.id,
  };
}

async function send(
  s: Setup,
  name: string,
  data: Record<string, unknown>,
  options: { test?: boolean; seconds?: number } = {},
) {
  const result = await publish(
    s.tenant,
    {
      workspaceId: s.ws,
      name,
      data,
      source: { kind: 'human', id: s.created.userId, label: 'Morgan West' },
      principal: { kind: 'session', userId: s.created.userId },
      test: options.test ?? false,
    },
    {
      clock: { now: () => new Date(T0 + (options.seconds ?? 0) * 1000) },
      router: createFlowRouter({ queue: silentQueue }),
    },
  );
  return { eventId: result.event.id, runIds: result.routed.runIds as RunId[] };
}

async function setRun(s: Setup, runId: RunId, values: Partial<typeof runs.$inferInsert>) {
  await withTenant(s.tenant, (tx) => tx.update(runs).set(values).where(eq(runs.id, runId)));
}

async function addStep(
  s: Setup,
  runId: RunId,
  values: Pick<typeof steps.$inferInsert, 'nodeId' | 'name' | 'type' | 'status' | 'startedAt'> &
    Partial<typeof steps.$inferInsert>,
) {
  const id = newId('stp');
  await withTenant(s.tenant, (tx) =>
    tx.insert(steps).values({ id, orgId: s.tenant.orgId, workspaceId: s.ws, runId, ...values }),
  );
  return id;
}

const filters = (patch: Partial<RunListFilters> = {}): RunListFilters => ({
  ...DEFAULT_RUN_FILTERS,
  ...patch,
});

describe('latestTestResponses (ADR 0009)', () => {
  it('gives the newest real output of each HTTP and record step of test runs', async () => {
    const s = await setup();
    const runOf = async (seconds: number, test: boolean) =>
      (await send(s, EVENT, { id: `R-${seconds}` }, { seconds, test })).runIds[0] as RunId;
    const add = (
      runId: RunId,
      second: number,
      type: 'http' | 'record' | 'code',
      nodeId: string,
      output: Record<string, unknown>,
      status: 'completed' | 'failed' = 'completed',
    ) => addStep(s, runId, { nodeId, name: nodeId, type, status, startedAt: at(second), output });
    const older = await runOf(1, true);
    await add(older, 1, 'http', 'h', { status: 200, body: 'old' });
    await add(older, 1, 'record', 'r', { id: 'C-1', created: true });
    await add(older, 1, 'code', 'c', { any: 1 });
    const newer = await runOf(2, true);
    await add(newer, 2, 'http', 'h', { status: 200, body: 'new' });
    const simulated = await runOf(3, true);
    await add(simulated, 3, 'http', 'h', { dryRun: true, status: 200, body: null });
    await add(simulated, 3, 'record', 'r', { id: 'x' }, 'failed');
    const live = await runOf(4, false);
    await add(live, 4, 'http', 'h', { status: 200, body: 'live' });

    expect(await latestTestResponses(s.reader, s.late)).toEqual([
      { nodeId: 'h', type: 'http', output: { status: 200, body: 'new' } },
      { nodeId: 'r', type: 'record', output: { id: 'C-1', created: true } },
    ]);
    expect(await latestTestResponses(s.reader, s.wait)).toEqual([]);
    expect(await latestTestResponses(s.reader, 'not-a-flow')).toEqual([]);
    const other = await setup();
    expect(await latestTestResponses(other.reader, s.late)).toEqual([]);
  });
});

describe('listRuns and countRuns (FR-74)', () => {
  it('lists the newest runs first with their last step, tabs, flow filter, search and test toggle', async () => {
    const s = await setup();
    const a = (await send(s, EVENT, { id: 'AA-24811', guest: 'Amelia' }, { seconds: 1 }))
      .runIds[0] as RunId;
    const b = (await send(s, 'maintenance.issue.reported', { id: 'AA-24830' }, { seconds: 2 }))
      .runIds[0] as RunId;
    const c = (await send(s, EVENT, { id: 'AA-24847' }, { seconds: 3, test: true }))
      .runIds[0] as RunId;
    const d = (await send(s, EVENT, { id: 'AA-24852' }, { seconds: 4 })).runIds[0] as RunId;

    await setRun(s, a, { status: 'completed', startedAt: at(1), endedAt: at(5), cursor: 'n2' });
    await addStep(s, a, {
      nodeId: 'n2',
      name: 'Notify desk',
      type: 'emit',
      status: 'completed',
      startedAt: at(2),
      endedAt: at(3),
    });
    await setRun(s, b, { status: 'waiting', startedAt: at(2), costMicroPence: 1_230_000 });
    await addStep(s, b, {
      nodeId: 'n2',
      name: 'Look up reservation',
      type: 'record',
      status: 'completed',
      startedAt: at(2),
    });
    await addStep(s, b, {
      nodeId: 'n3',
      name: 'Await dispatch confirmation',
      type: 'wait',
      status: 'waiting',
      startedAt: at(3),
    });
    await setRun(s, d, { status: 'cancelled', error: 'Cancelled by a person' });

    const all = await listRuns(s.reader, { filters: filters(), limit: 60 });
    expect(all.items.map((r) => r.id)).toEqual([d, b, a]);
    expect(all.remaining).toBe(0);
    expect(all.items[1]).toMatchObject({
      flowName: 'Maintenance triage',
      flowVersion: 1,
      eventName: 'maintenance.issue.reported',
      status: 'waiting',
      lastStep: 'Await dispatch confirmation',
      stepCount: 2,
      costMicroPence: 1_230_000,
      test: false,
    });
    expect(all.items[0]).toMatchObject({ lastStep: null, stepCount: 0, startedAt: null });

    const withTest = await listRuns(s.reader, { filters: filters({ test: true }), limit: 60 });
    expect(withTest.items.map((r) => r.id)).toEqual([d, c, b, a]);
    expect(withTest.items[1]?.test).toBe(true);

    // Queued runs sit under Running (mon#8); Failed covers cancelled.
    const running = await listRuns(s.reader, {
      filters: filters({ status: 'running', test: true }),
      limit: 60,
    });
    expect(running.items.map((r) => r.id)).toEqual([c]);
    const failed = await listRuns(s.reader, { filters: filters({ status: 'failed' }), limit: 60 });
    expect(failed.items.map((r) => r.id)).toEqual([d]);

    const byFlow = await listRuns(s.reader, { filters: filters({ flowId: s.wait }), limit: 60 });
    expect(byFlow.items.map((r) => r.id)).toEqual([b]);

    // Search: payload text, run ID and correlation, literally and case-insensitively.
    const byPayload = await listRuns(s.reader, { filters: filters({ q: 'amelia' }), limit: 60 });
    expect(byPayload.items.map((r) => r.id)).toEqual([a]);
    const byId = await listRuns(s.reader, { filters: filters({ q: b.slice(-10) }), limit: 60 });
    expect(byId.items.map((r) => r.id)).toEqual([b]);
    const [run] = await withTenant(s.tenant, (tx) =>
      tx.select({ correlationId: runs.correlationId }).from(runs).where(eq(runs.id, d)),
    );
    const byCorrelation = await listRuns(s.reader, {
      filters: filters({ q: run?.correlationId.toUpperCase() ?? '' }),
      limit: 60,
    });
    expect(byCorrelation.items.map((r) => r.id)).toEqual([d]);
    const wildcard = await listRuns(s.reader, { filters: filters({ q: '%' }), limit: 60 });
    expect(wildcard.items).toEqual([]);

    const page = await listRuns(s.reader, { filters: filters({ test: true }), limit: 2 });
    expect(page.items.map((r) => r.id)).toEqual([d, c]);
    expect(page.remaining).toBe(2);
    // Older pages by (created_at, id) cursor (D-196): the next two, then nothing left.
    expect(page.nextCursor).toEqual({ createdAt: page.items[1]?.createdAt, id: c });
    const older = await listRuns(s.reader, {
      filters: filters({ test: true }),
      limit: 2,
      cursor: page.nextCursor,
    });
    expect(older.items.map((r) => r.id)).toEqual([b, a]);
    expect(older.remaining).toBe(0);
    expect(older.nextCursor).toBeNull();
    expect(older.items[0]?.correlationId).toMatch(/^cor_/);

    expect(await countRuns(s.reader, { test: false })).toEqual({
      all: 3,
      running: 0,
      waiting: 1,
      completed: 1,
      failed: 1,
    });
    expect(await countRuns(s.reader, { test: true })).toMatchObject({ all: 4, running: 1 });
    // The sidebar Runs badge: running or waiting, test runs included (b is waiting).
    expect(await countActiveRuns(s.reader)).toBe(1);
    expect(await workspaceHasRuns(s.reader)).toBe(true);
    // The builder's sample values read test runs only, however many live runs are newer.
    expect(await latestTestRunId(s.reader, s.late)).toBe(c);
    expect(await latestTestRunId(s.reader, s.wait)).toBeNull();
    expect(await latestTestRunId(s.reader, 'not-a-flow')).toBeNull();
    expect((await listRunFlowOptions(s.reader)).map((f) => f.name)).toEqual([
      'Late checkout',
      'Maintenance triage',
    ]);
  });

  it('refuses malformed requests and roles without runs:read', async () => {
    const s = await setup();
    await expect(
      listRuns(s.reader, { filters: filters({ flowId: 'nope' }), limit: 60 }),
    ).rejects.toBeInstanceOf(ValidationFailed);
    await expect(listRuns(s.reader, { filters: filters(), limit: 601 })).rejects.toBeInstanceOf(
      ValidationFailed,
    );
    await expect(countRuns({ ...s.reader, role: 'guest' }, { test: false })).rejects.toBeInstanceOf(
      Forbidden,
    );
    await expect(countActiveRuns({ ...s.reader, role: 'guest' })).rejects.toBeInstanceOf(Forbidden);
    await expect(countRecentFailedRuns({ ...s.reader, role: 'guest' })).rejects.toBeInstanceOf(
      Forbidden,
    );
  });
});

describe('countRecentFailedRuns (D-354)', () => {
  it('counts production runs that failed in the last 24 hours', async () => {
    const s = await setup();
    const ago = (hours: number) => new Date(Date.now() - hours * 3_600_000).toISOString();
    const [recent, old, test, running] = [
      (await send(s, EVENT, { id: 'F-1' }, { seconds: 1 })).runIds[0] as RunId,
      (await send(s, EVENT, { id: 'F-2' }, { seconds: 2 })).runIds[0] as RunId,
      (await send(s, EVENT, { id: 'F-3' }, { seconds: 3, test: true })).runIds[0] as RunId,
      (await send(s, EVENT, { id: 'F-4' }, { seconds: 4 })).runIds[0] as RunId,
    ];
    await setRun(s, recent, { status: 'failed', startedAt: ago(2), endedAt: ago(1) });
    // Failed before the window, a failed test run and a running run are left out.
    await setRun(s, old, { status: 'failed', startedAt: ago(30), endedAt: ago(25) });
    await setRun(s, test, { status: 'failed', startedAt: ago(2), endedAt: ago(1) });
    await setRun(s, running, { status: 'running', startedAt: ago(1) });
    expect(await countRecentFailedRuns(s.reader)).toBe(1);
    // Another workspace's reader sees none of them.
    const other = await setup();
    expect(await countRecentFailedRuns(other.reader)).toBe(0);
  });
});

describe('getRun (FR-78)', () => {
  it('returns the run with its steps in start order, the next node and what it waits for', async () => {
    const s = await setup();
    const runId = (await send(s, 'maintenance.issue.reported', { id: 'AA-24866' }))
      .runIds[0] as RunId;
    await setRun(s, runId, { status: 'running', startedAt: at(0), cursor: 'n2' });

    const queued = await getRun(s.reader, runId);
    expect(queued).toMatchObject({
      id: runId,
      flowName: 'Maintenance triage',
      flowVersion: 1,
      status: 'running',
      eventName: 'maintenance.issue.reported',
      flow: { deleted: false, currentVersion: 1 },
      steps: [],
      next: { nodeId: 'n2', name: 'Look up reservation', type: 'record' },
      waiting: null,
    });

    const first = await addStep(s, runId, {
      nodeId: 'n2',
      name: 'Look up reservation',
      type: 'record',
      status: 'completed',
      attempt: 3,
      input: { key: 'AA-24866' },
      output: { unit: 'Shoreditch 5.05' },
      logs: [{ ts: at(1), level: 'info', msg: 'Completed, checkpoint saved' }],
      startedAt: at(1),
      endedAt: at(2),
    });
    await addStep(s, runId, {
      nodeId: 'n3',
      name: 'Await dispatch confirmation',
      type: 'wait',
      status: 'waiting',
      startedAt: at(3),
    });
    await setRun(s, runId, {
      status: 'waiting',
      cursor: 'n3',
      waitFor: { kind: 'wait', nodeId: 'n3', stepId: 'x', since: at(3) },
    });

    const waiting = await getRun(s.reader, runId);
    expect(waiting.next).toBeNull();
    expect(waiting.steps.map((st) => st.id)[0]).toBe(first);
    expect(waiting.steps[0]).toMatchObject({
      attempt: 3,
      input: { key: 'AA-24866' },
      output: { unit: 'Shoreditch 5.05' },
      logs: [{ msg: 'Completed, checkpoint saved' }],
      memoised: false,
      agent: null,
    });
    expect(waiting.waiting).toEqual({
      kind: 'wait',
      stepName: 'Await dispatch confirmation',
      since: at(3),
      event: 'maintenance.dispatch.confirmed',
      match: 'correlationId',
      timeoutAt: at(3 + 30 * 60),
    });
  });

  it('adds the agent reasoning of agent steps from the snapshot, the agent and the chunks (D-125)', async () => {
    const s = await setup();
    const other = await setup();
    const owner = { tenant: s.tenant, role: 'owner' } as AgentActor & ContractActor;
    const contracts = await seedSampleContracts(owner, s.ws, 'arvel');
    const ops = (await seedSampleAgents(owner, s.ws, 'arvel', contracts)).find(
      (a) => a.key === 'ops',
    );
    if (!ops) throw new Error('Operations Policy was not seeded');
    const otherOwner = { tenant: other.tenant, role: 'owner' } as AgentActor & ContractActor;
    const foreign = (
      await seedSampleAgents(
        otherOwner,
        other.ws,
        'arvel',
        await seedSampleContracts(otherOwner, other.ws, 'arvel'),
      )
    ).find((a) => a.key === 'ops');

    // One indexed chunk of the check-in policy; a second chunk ID that no longer exists.
    const sourceId = newId('ks');
    const documentId = newId('kdoc');
    const chunkId = newId('chk');
    const gone = newId('chk');
    await withTenant(s.tenant, async (tx) => {
      await tx.insert(schema.knowledgeSources).values({
        id: sourceId,
        orgId: s.tenant.orgId,
        workspaceId: s.ws,
        name: 'Check-in policy',
        docCount: 1,
      });
      await tx.insert(schema.knowledgeDocuments).values({
        id: documentId,
        orgId: s.tenant.orgId,
        workspaceId: s.ws,
        sourceId,
        externalId: 'Check-in policy.md',
        title: 'Check-in policy',
        checksum: 'a'.repeat(64),
        mediaType: 'text/markdown',
        sizeBytes: 1,
        content: new Uint8Array([1]),
      });
      await tx.insert(schema.knowledgeChunks).values({
        id: chunkId,
        orgId: s.tenant.orgId,
        workspaceId: s.ws,
        sourceId,
        documentId,
        ordinal: 0,
        title: 'Check-in policy §2.2',
        text: 'Arrivals from 08:00 to 12:00 carry a £25 fee.',
        tokens: 12,
        embedding: new Array(1536).fill(0.01),
        embeddingModel: 'openai/text-embedding-3-small',
        embeddingDimensions: 1536,
      });
    });

    const agentNode = (agentId: string, id: string, y: number) => ({
      id,
      type: 'agent' as const,
      name: id === 'n2' ? 'Apply early check-in policy' : 'Foreign agent',
      x: 400,
      y,
      cfg: {
        agentId,
        instruction: 'Decide the early check-in request.',
        decisions: ['approve_free', 'approve_with_fee'],
      },
    });
    const blank = blankFlowDraft({ kind: 'event', name: 'guest.arrival.early_ask' });
    const flow = await createFlow(s.actor, s.ws, {
      name: 'Early check-in',
      draft: {
        ...blank,
        nodes: [
          ...blank.nodes,
          agentNode(ops.agentId, 'n2', 180),
          agentNode(foreign?.agentId ?? newId('ag'), 'n3', 320),
        ],
        edges: [
          { id: 'n1-n2-out', from: 'n1', to: 'n2', port: 'out' },
          { id: 'n2-n3-out', from: 'n2', to: 'n3', port: 'out' },
        ],
      },
    });
    // validateFlow (T5.4) refuses a foreign agent at publish, so the version is stored directly:
    // it stands for a version whose agent was later moved or deleted.
    const flowId = flow.id as FlowId;
    await withTenant(s.tenant, async (tx) => {
      const [draft] = await tx
        .select({ d: schema.flows.draft })
        .from(schema.flows)
        .where(eq(schema.flows.id, flowId));
      if (!draft) throw new Error('flow not found');
      await tx.insert(schema.flowVersions).values({
        flowId,
        version: 1,
        orgId: s.tenant.orgId,
        workspaceId: s.ws,
        definition: draft.d,
        definitionHash: 'c'.repeat(64),
        note: 'First version',
        publishedBy: s.created.userId,
      });
      await tx.insert(schema.flowTriggers).values({
        flowId,
        orgId: s.tenant.orgId,
        workspaceId: s.ws,
        version: 1,
        kind: 'event',
        name: 'guest.arrival.early_ask',
      });
      await tx
        .update(schema.flows)
        .set({ currentVersion: 1, status: 'active' })
        .where(eq(schema.flows.id, flowId));
    });
    const runId = (await send(s, 'guest.arrival.early_ask', { id: 'AA-24890' })).runIds[0] as RunId;
    await setRun(s, runId, { status: 'running', startedAt: at(0) });
    await addStep(s, runId, {
      nodeId: 'n2',
      name: 'Apply early check-in policy',
      type: 'agent',
      status: 'completed',
      startedAt: at(1),
      endedAt: at(2),
      output: { decision: 'approve_with_fee', reason: 'Before 12:00 [1].' },
      agent: {
        agentId: ops.agentId,
        provider: 'google',
        model: 'gemini-2.5-pro',
        temperature: 0,
        promptHash: 'b'.repeat(64),
        retrievedChunkIds: [chunkId, gone],
        retrieved: [
          { id: chunkId, sourceId, title: 'Check-in policy §2.2', score: 0.91 },
          { id: gone, sourceId, title: 'Old heading', score: 0.4 },
        ],
        tokensIn: 2140,
        tokensOut: 186,
        costMicroPence: 362_800,
        calls: 1,
      },
    });
    await addStep(s, runId, {
      nodeId: 'n3',
      name: 'Foreign agent',
      type: 'agent',
      status: 'running',
      startedAt: at(3),
    });

    const run = await getRun(s.reader, runId);
    expect(run.steps[0]?.reasoning).toEqual({
      agentId: ops.agentId,
      agentName: 'Operations Policy',
      instruction: 'Decide the early check-in request.',
      decisions: ['approve_free', 'approve_with_fee'],
      chunks: [
        {
          id: chunkId,
          title: 'Check-in policy §2.2',
          text: 'Arrivals from 08:00 to 12:00 carry a £25 fee.',
          sourceName: 'Check-in policy',
          score: 0.91,
        },
        { id: gone, title: 'Old heading', text: null, sourceName: null, score: 0.4 },
      ],
    });
    // A running step without usage yet still names its node; another workspace's agent is not read.
    expect(run.steps[1]?.reasoning).toMatchObject({
      agentName: null,
      instruction: 'Decide the early check-in request.',
      chunks: [],
    });
    expect(run.steps[1]?.agent).toBeNull();
  });

  it('answers not found for malformed, unknown and foreign run IDs', async () => {
    const s = await setup();
    const other = await setup();
    const runId = (await send(s, EVENT, { id: 'AA-1' })).runIds[0] as RunId;
    await expect(getRun(s.reader, 'run_nope')).rejects.toBeInstanceOf(NotFound);
    await expect(getRun(s.reader, newId('run'))).rejects.toBeInstanceOf(NotFound);
    await expect(getRun(other.reader, runId)).rejects.toBeInstanceOf(NotFound);
    // Isolation: the other tenant's list, counts and ledger card see nothing of this one.
    expect((await listRuns(other.reader, { filters: filters(), limit: 60 })).items).toEqual([]);
    expect((await countRuns(other.reader, { test: true })).all).toBe(0);
    await expect(listRunLedger(other.reader, runId)).rejects.toBeInstanceOf(NotFound);
    // Even with the other workspace's ID in the request, RLS keeps the rows out.
    await expect(
      getRun({ ...other.reader, workspace: { id: s.ws } }, runId),
    ).rejects.toBeInstanceOf(NotFound);
  });
});

describe('listRunLedger (prototype §6.5)', () => {
  it('lists the newest entries of the run and its steps only, at most twelve', async () => {
    const s = await setup();
    const { runIds } = await send(s, EVENT, { id: 'AA-2' });
    const runId = runIds[0] as RunId;
    const stepId = await addStep(s, runId, {
      nodeId: 'n2',
      name: 'Notify desk',
      type: 'emit',
      status: 'failed',
      attempt: 2,
      error: 'Upstream 500',
      startedAt: at(1),
      endedAt: at(2),
    });
    await setRun(s, runId, { status: 'failed', cursor: 'n2', startedAt: at(0), endedAt: at(2) });
    await withTenant(s.tenant, async (tx) => {
      const [row] = await tx.select({ c: runs.correlationId }).from(runs).where(eq(runs.id, runId));
      if (!row) throw new Error('run not found');
      for (let i = 0; i < 12; i += 1) {
        await append(tx, s.tenant, {
          workspaceId: s.ws,
          type: 'step.retry',
          actor: { kind: 'flow', id: s.late, label: 'Late checkout' },
          subject: { kind: 'step', id: stepId },
          correlationId: row.c,
          summary: `Notify desk attempt ${i + 1} failed, retrying`,
        });
      }
    });
    await retryRun(s.actor, s.ws, runId, { queue: silentQueue });
    // Another run of the same correlation writes nothing to this card.
    const other = (await send(s, 'maintenance.issue.reported', { id: 'AA-3' })).runIds[0] as RunId;
    await cancelRun(s.actor, s.ws, other, { queue: silentQueue });

    const entries = await listRunLedger(s.reader, runId);
    expect(entries).toHaveLength(12);
    expect(entries[0]).toMatchObject({
      type: 'run.resumed',
      summary: 'Late checkout resumed from Notify desk',
    });
    expect(entries[0]?.hash).toMatch(/^[0-9a-f]{64}$/);
    expect(entries[0]?.prevHash).toMatch(/^[0-9a-f]{64}$/);
    expect(entries.map((e) => e.seq)).toEqual([...entries.map((e) => e.seq)].sort((x, y) => y - x));
    expect(entries.every((e) => e.type !== 'run.cancelled')).toBe(true);

    const detail = await getRun(s.reader, runId);
    expect(detail).toMatchObject({ status: 'queued', resumes: 1 });
    expect(detail.steps[0]).toMatchObject({ status: 'retrying', attempt: 2 });
  });
});

describe('event sheet: what it triggered (D-103, D-105)', () => {
  it('lists the runs an event started and the flows skipped as duplicates', async () => {
    const s = await setup();
    const first = await send(s, EVENT, { id: 'AA-24871' });
    const second = await send(s, EVENT, { id: 'AA-24871' }, { seconds: 5 });
    expect(second.runIds).toEqual([]);

    const reader = { tenant: s.tenant, workspace: { id: s.ws }, role: 'viewer' };
    const detail = await getEventDetail(reader, first.eventId);
    expect(detail.triggered).toEqual({
      runs: [
        {
          id: first.runIds[0],
          flowName: 'Late checkout',
          flowVersion: 1,
          draftRevision: null,
          status: 'queued',
        },
      ],
      turns: [],
      skips: [],
      agentPending: false,
    });
    const skipped = await getEventDetail(reader, second.eventId);
    expect(skipped.triggered).toEqual({
      runs: [],
      turns: [],
      skips: [{ flowName: 'Late checkout', duplicateOf: first.runIds[0] }],
      agentPending: false,
    });

    const page = await listEvents(reader, {
      filters: { q: '', source: 'all', name: null, status: 'all' },
    });
    expect(page.items.map((e) => e.runCount)).toEqual([0, 1]);
  });
});
