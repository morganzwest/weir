// HTTP API v1 key-scoped services against the real migrations and roles (SPEC §8, FR-75, FR-82,
// FR-90..92, FR-110, D-39, D-41, D-132, D-161): pagination, scope checks, actions as the key, the
// approver-only rule for keys and the contract allow-list at creation.

import {
  type ApprovalId,
  closeDatabase,
  configureDatabase,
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
import {
  type ApiKeyScope,
  blankFlowDraft,
  decodeSeqCursor,
  decodeTimeCursor,
  type FlowDraft,
  Forbidden,
  NotFound,
  signUpSchema,
  ValidationFailed,
} from '@weir/schemas';
import { startPostgres, type TestPostgres } from '@weir/testing';
import { eq } from 'drizzle-orm';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { AuthenticatedApiKey } from '../api-keys/authenticate';
import { createApiKey } from '../api-keys/manage';
import { getApiKeysPage } from '../api-keys/page';
import { createContract } from '../contracts/manage';
import { createFlow, publishFlow } from '../flows/manage';
import { type SignUpCreated, signUpOwner } from '../identity/sign-up';
import {
  cancelRunForKey,
  contractExistsForKey,
  decideApprovalForKey,
  getApprovalForKey,
  getEventForKey,
  getRunForKey,
  listApprovalsForKey,
  listEventsForKey,
  listLedgerForKey,
  listRunsForKey,
  verifyLedgerForKey,
} from './v1';
import {
  createFlowForKey,
  getFlowForKey,
  getFlowVersionForKey,
  listAgentsForKey,
  listContractsForKey,
  listFlowsForKey,
  listFlowVersionsForKey,
  publishFlowForKey,
  saveFlowDraftForKey,
  validateFlowForKey,
} from './v1-flows';

const { approvals, ledgerEntries, runs, steps } = schema;
const EVENT = 'guest.refund.requested';
const NOW = new Date('2026-12-06T10:00:00.000Z');

let pg: TestPostgres;
let s: Setup;

const quietQueue: JobQueue = {
  send: async () => '1',
  schedule: async () => '1',
  cancelQueued: async () => 0,
};

interface Setup {
  created: SignUpCreated;
  ws: WorkspaceId;
  owner: { tenant: TenantCtx; role: string };
  eventIds: string[];
  runIds: RunId[];
}

beforeAll(async () => {
  pg = await startPostgres({ migrate: runMigrations });
  await configureDatabase({ appUrl: pg.appUrl, ownerUrl: pg.ownerUrl });
  s = await setup();
});

afterAll(async () => {
  await closeDatabase();
  await pg?.stop();
});

async function setup(): Promise<Setup> {
  const result = await signUpOwner(
    signUpSchema.parse({
      name: 'Morgan West',
      email: 'owner@api-v1.example',
      password: 'correct horse battery staple',
      organisationName: 'Api v1',
      terms: true,
    }),
    { hashPassword: async (p: string) => `test-hash:${p.length}` },
  );
  if (result.kind !== 'created') throw new Error('sign-up failed');
  const owner = {
    tenant: {
      orgId: result.orgId,
      workspaceIds: [result.workspaceId],
      userId: result.userId,
      actor: { kind: 'human', id: result.userId, label: 'Morgan West' },
    } satisfies TenantCtx,
    role: 'owner',
  };
  const blank = blankFlowDraft({ kind: 'event', name: EVENT });
  const draft: FlowDraft = {
    ...blank,
    nodes: [
      ...blank.nodes,
      {
        id: 'ok',
        type: 'approval',
        name: 'Finance approval',
        x: 400,
        y: 180,
        cfg: { title: 'Refund needs Finance approval', role: 'approver', sla: 'PT4H' },
      },
      {
        id: 'pay',
        type: 'emit',
        name: 'Tell guest',
        x: 700,
        y: 180,
        cfg: { event: 'guest.reply.requested', data: {} },
      },
    ],
    edges: [
      { id: 'n1-ok-out', from: 'n1', to: 'ok', port: 'out' },
      { id: 'ok-pay-approved', from: 'ok', to: 'pay', port: 'approved' },
    ],
  };
  const flow = await createFlow(owner, result.workspaceId, { name: 'Refund', draft });
  await publishFlow(owner, result.workspaceId, flow.id, { expectedRevision: 1, note: 'First' });
  const eventIds: string[] = [];
  const runIds: RunId[] = [];
  for (let i = 0; i < 3; i++) {
    const published = await publish(
      owner.tenant,
      {
        workspaceId: result.workspaceId,
        name: EVENT,
        data: { n: i },
        source: { kind: 'human', id: result.userId, label: 'Morgan West' },
        principal: { kind: 'session', userId: result.userId },
      },
      {
        clock: { now: () => new Date(NOW.getTime() + i * 1000) },
        router: createFlowRouter({ queue: quietQueue }),
      },
    );
    if (!published.accepted) throw new Error('blocked');
    eventIds.push(published.event.id);
    runIds.push(published.routed.runIds[0] as RunId);
  }
  return { created: result, ws: result.workspaceId, owner, eventIds, runIds };
}

async function keyWith(...scopes: ApiKeyScope[]): Promise<AuthenticatedApiKey> {
  const { key } = await createApiKey(s.owner, s.ws, { name: `Key ${scopes.join(' ')}`, scopes });
  return {
    id: key.id as AuthenticatedApiKey['id'],
    orgId: s.created.orgId,
    workspaceId: s.ws,
    prefix: key.prefix,
    scopes: key.scopes,
    expiresAt: key.expiresAt,
  };
}

/** Parks run `runId` at an approval step the way the engine does. */
async function parkAtApproval(runId: RunId, role: 'approver' | 'admin'): Promise<ApprovalId> {
  const stepId = newId('stp');
  const approvalId = newId('apr');
  await withTenant(s.owner.tenant, async (tx) => {
    const [run] = await tx.select().from(runs).where(eq(runs.id, runId));
    if (!run) throw new Error('run not found');
    await tx
      .update(runs)
      .set({
        status: 'waiting',
        cursor: 'ok',
        startedAt: NOW.toISOString(),
        waitFor: { kind: 'approval', nodeId: 'ok', stepId, since: NOW.toISOString() },
      })
      .where(eq(runs.id, runId));
    await tx.insert(steps).values({
      id: stepId,
      orgId: s.created.orgId,
      workspaceId: s.ws,
      runId,
      nodeId: 'ok',
      name: 'Finance approval',
      type: 'approval',
      status: 'waiting',
      startedAt: NOW.toISOString(),
    });
    await tx.insert(approvals).values({
      id: approvalId,
      orgId: s.created.orgId,
      workspaceId: s.ws,
      runId,
      stepId,
      flowId: run.flowId,
      nodeId: 'ok',
      stepName: 'Finance approval',
      title: 'Refund needs Finance approval',
      role,
      sla: 'PT4H',
      slaDueAt: '2026-12-06T14:00:00.000Z',
      risk: 'high',
      context: {},
      correlationId: run.correlationId,
    });
  });
  return approvalId;
}

describe('runs', () => {
  it('lists newest first with an opaque cursor, and filters by status and flow', async () => {
    const key = await keyWith('runs:read');
    const first = await listRunsForKey(key, { test: false, cursor: null, limit: 2 });
    expect(first.items.map((r) => r.id)).toEqual([s.runIds[2], s.runIds[1]]);
    expect(first.items[0]).toMatchObject({ eventName: EVENT, flowName: 'Refund', test: false });
    expect(first.nextCursor).not.toBeNull();
    const cursor = decodeTimeCursor(first.nextCursor as string, 'run');
    const second = await listRunsForKey(key, { test: false, cursor, limit: 2 });
    expect(second.items.map((r) => r.id)).toEqual([s.runIds[0]]);
    expect(second.nextCursor).toBeNull();
    const none = await listRunsForKey(key, {
      test: false,
      cursor: null,
      limit: 10,
      status: 'rejected',
    });
    expect(none.items).toEqual([]);
  });

  it('gets one run with its steps; other IDs are not found', async () => {
    const key = await keyWith('runs:read');
    const run = await getRunForKey(key, s.runIds[0] as string);
    expect(run).toMatchObject({ id: s.runIds[0], eventId: s.eventIds[0], flowName: 'Refund' });
    expect(Array.isArray(run.steps)).toBe(true);
    await expect(getRunForKey(key, 'run_01kbqz3t5ee8j9w0r5w1y2z3a4')).rejects.toBeInstanceOf(
      NotFound,
    );
  });

  it('needs the scope, and cancels as the key with runs:write (D-39)', async () => {
    const reader = await keyWith('runs:read');
    await expect(
      listRunsForKey(await keyWith('ledger:read'), {
        test: false,
        cursor: null,
        limit: 1,
      }),
    ).rejects.toBeInstanceOf(Forbidden);
    await expect(cancelRunForKey(reader, s.runIds[0] as string)).rejects.toThrow(
      new Forbidden('This API key does not have the runs:write scope.'),
    );
    const writer = await keyWith('runs:write');
    const result = await cancelRunForKey(writer, s.runIds[0] as string, { queue: quietQueue });
    expect(result).toEqual({ runId: s.runIds[0], status: 'cancelled' });
    const [entry] = await withTenant(s.owner.tenant, (tx) =>
      tx.select().from(ledgerEntries).where(eq(ledgerEntries.type, 'run.cancelled')).limit(1),
    );
    expect(entry?.actor).toMatchObject({ kind: 'api_key', id: writer.id });
    expect(entry?.summary).not.toContain('Morgan');
  });
});

describe('approvals', () => {
  it('lists for runs:read or approvals:write, and decides approver-level approvals only', async () => {
    const approverLevel = await parkAtApproval(s.runIds[1] as RunId, 'approver');
    const adminLevel = await parkAtApproval(s.runIds[2] as RunId, 'admin');

    const reader = await keyWith('runs:read');
    const listed = await listApprovalsForKey(reader, {
      cursor: null,
      limit: 10,
      status: 'pending',
    });
    expect(listed.items.map((a) => a.id).sort()).toEqual([approverLevel, adminLevel].sort());
    expect(listed.items[0]).not.toHaveProperty('context');
    await expect(
      listApprovalsForKey(await keyWith('ledger:read'), { cursor: null, limit: 1 }),
    ).rejects.toBeInstanceOf(Forbidden);

    const decider = await keyWith('approvals:write');
    expect((await listApprovalsForKey(decider, { cursor: null, limit: 1 })).items).toHaveLength(1);
    await expect(
      decideApprovalForKey(decider, adminLevel, { decision: 'approved' }),
    ).rejects.toThrow(new Forbidden('Only an admin or owner can decide this approval.'));
    await expect(
      decideApprovalForKey(reader, approverLevel, { decision: 'approved' }),
    ).rejects.toBeInstanceOf(Forbidden);
    await expect(
      decideApprovalForKey(decider, approverLevel, { decision: 'rejected' }),
    ).rejects.toBeInstanceOf(ValidationFailed);

    const decided = await decideApprovalForKey(
      decider,
      approverLevel,
      { decision: 'approved', comment: 'Fine' },
      { queue: quietQueue, now: () => NOW },
    );
    expect(decided).toMatchObject({ approvalId: approverLevel, status: 'approved' });
    const [row] = await withTenant(s.owner.tenant, (tx) =>
      tx.select().from(approvals).where(eq(approvals.id, approverLevel)),
    );
    expect(row).toMatchObject({ status: 'approved', decidedBy: null });
    const [run] = await withTenant(s.owner.tenant, (tx) =>
      tx
        .select()
        .from(runs)
        .where(eq(runs.id, s.runIds[1] as RunId)),
    );
    expect(run?.waitFor).toMatchObject({
      resolution: { logs: [{ level: 'info', msg: 'Approved through the API' }] },
    });
  });
});

describe('ledger, events and contracts', () => {
  it('lists the ledger by seq with filters and verifies as the key', async () => {
    const key = await keyWith('ledger:read');
    const first = await listLedgerForKey(key, { afterSeq: null, limit: 2 });
    expect(first.items.map((e) => e.seq)).toEqual([1, 2]);
    expect(first.items[0]?.hash).toMatch(/^[0-9a-f]{64}$/);
    const next = await listLedgerForKey(key, {
      afterSeq: decodeSeqCursor(first.nextCursor as string),
      limit: 2,
    });
    expect(next.items[0]?.seq).toBe(3);
    const typed = await listLedgerForKey(key, {
      type: 'event.received',
      afterSeq: null,
      limit: 50,
    });
    expect(typed.items.length).toBe(3);
    expect(typed.items.every((e) => e.type === 'event.received')).toBe(true);
    expect(typed.nextCursor).toBeNull();

    const verification = await verifyLedgerForKey(key);
    expect(verification).toMatchObject({ ok: true, failures: 0 });
    expect(verification.recordedSeq).toBeGreaterThan(0);
  });

  it('gets an event with the runs it started', async () => {
    const key = await keyWith('runs:read');
    const detail = await getEventForKey(key, s.eventIds[0] as string);
    expect(detail.event.id).toBe(s.eventIds[0]);
    expect(detail.runs).toEqual([{ id: s.runIds[0] }]);
  });

  it('tells which contract names exist, and checks the allow-list at key creation (D-41)', async () => {
    const contract = await createContract(s.owner, s.ws, {
      name: 'guest.checkin.early_request',
      title: 'Request early check-in',
      description: 'Ask operations to bring an arrival forward.',
      fields: [{ name: 'reservationId', type: 'string', required: true }],
    });
    const caller = await keyWith('contracts:call');
    expect(await contractExistsForKey(caller, contract.name)).toBe(true);
    expect(await contractExistsForKey(caller, 'no.such_contract')).toBe(false);
    await expect(
      contractExistsForKey(await keyWith('runs:read'), contract.name),
    ).rejects.toBeInstanceOf(Forbidden);

    const limited = await createApiKey(s.owner, s.ws, {
      name: 'Limited',
      scopes: ['contracts:call'],
      contractNames: [contract.name],
    });
    expect(limited.key.contractNames).toEqual([contract.name]);
    await expect(
      createApiKey(s.owner, s.ws, {
        name: 'Wrong',
        scopes: ['contracts:call'],
        contractNames: ['no.such_contract'],
      }),
    ).rejects.toMatchObject({
      issues: [
        {
          path: 'contractNames',
          message: 'Not an active contract in this workspace: no.such_contract.',
        },
      ],
    });
  });

  it('gives the Developers page keys with creator names and active contracts (owners and admins)', async () => {
    const page = await getApiKeysPage(s.owner, s.ws);
    expect(page.keys.length).toBeGreaterThan(0);
    expect(page.keys.every((key) => key.createdByName === 'Morgan West')).toBe(true);
    expect(page.contracts).toEqual([{ name: 'guest.checkin.early_request', risk: 'medium' }]);
    await expect(getApiKeysPage({ ...s.owner, role: 'builder' }, s.ws)).rejects.toBeInstanceOf(
      Forbidden,
    );
  });
});

describe('events list and one approval (D-342)', () => {
  it('lists events newest first without their data, with a cursor and filters', async () => {
    const key = await keyWith('runs:read');
    const first = await listEventsForKey(key, { test: false, cursor: null, limit: 2 });
    expect(first.items.map((e) => e.id)).toEqual([s.eventIds[2], s.eventIds[1]]);
    expect(first.items[0]).not.toHaveProperty('data');
    expect(first.items[0]).toMatchObject({ name: EVENT, status: 'accepted' });
    const cursor = decodeTimeCursor(first.nextCursor as string, 'evt');
    const rest = await listEventsForKey(key, { test: false, cursor, limit: 10 });
    expect(rest.items.map((e) => e.id)).toContain(s.eventIds[0]);
    const blocked = await listEventsForKey(key, {
      test: false,
      cursor: null,
      limit: 10,
      status: 'blocked',
    });
    expect(blocked.items).toEqual([]);
    await expect(
      listEventsForKey(await keyWith('ledger:read'), { test: false, cursor: null, limit: 1 }),
    ).rejects.toBeInstanceOf(Forbidden);
  });

  it('gets one approval of the workspace', async () => {
    const key = await keyWith('approvals:write');
    const [first] = (await listApprovalsForKey(key, { cursor: null, limit: 1 })).items;
    if (!first) throw new Error('an earlier test parks a run at an approval');
    const approval = await getApprovalForKey(key, first.id);
    expect(approval).toEqual(first);
    await expect(
      getApprovalForKey(await keyWith('runs:read'), newId('apr')),
    ).rejects.toBeInstanceOf(NotFound);
  });
});

describe('contracts, agents and flows for keys (D-342)', () => {
  it('lists every contract for flows:read, and only allowed active ones for contracts:call', async () => {
    const reader = await listContractsForKey(await keyWith('flows:read'));
    expect(reader.items.map((c) => c.name)).toEqual(['guest.checkin.early_request']);
    expect(reader.items[0]?.jsonSchema).toMatchObject({ type: 'object' });
    const caller = await listContractsForKey(await keyWith('contracts:call'));
    expect(caller.items.map((c) => c.name)).toEqual(['guest.checkin.early_request']);
    const { key } = await createApiKey(s.owner, s.ws, {
      name: 'Only one',
      scopes: ['contracts:call'],
      contractNames: ['guest.checkin.early_request'],
    });
    const limited = await listContractsForKey({
      id: key.id as AuthenticatedApiKey['id'],
      orgId: s.created.orgId,
      workspaceId: s.ws,
      prefix: key.prefix,
      scopes: key.scopes,
      expiresAt: key.expiresAt,
    });
    expect(limited.items).toHaveLength(1);
    await expect(listContractsForKey(await keyWith('runs:read'))).rejects.toBeInstanceOf(Forbidden);
  });

  it('lists agents for flows:read only', async () => {
    expect((await listAgentsForKey(await keyWith('flows:read'))).items).toEqual([]);
    await expect(listAgentsForKey(await keyWith('runs:read'))).rejects.toBeInstanceOf(Forbidden);
  });

  it('creates, saves, validates and publishes a flow as the key, with the same rules', async () => {
    const reader = await keyWith('flows:read');
    const writer = await keyWith('flows:write');
    const publisher = await keyWith('flows:publish');
    const blank = blankFlowDraft({ kind: 'event', name: 'demo.ping' });
    const draft: FlowDraft = {
      ...blank,
      nodes: [
        ...blank.nodes,
        {
          id: 'pong',
          type: 'emit',
          name: 'Pong',
          x: 400,
          y: 180,
          cfg: { event: 'demo.pong', data: {} },
        },
      ],
      edges: [{ id: 'n1-pong-out', from: 'n1', to: 'pong', port: 'out' }],
    };

    await expect(createFlowForKey(reader, { name: 'Ping', draft })).rejects.toBeInstanceOf(
      Forbidden,
    );
    const created = await createFlowForKey(writer, { name: 'Ping', draft });
    expect(created).toMatchObject({ name: 'Ping', status: 'draft', draftRevision: 1 });

    const listed = await listFlowsForKey(reader, { status: 'draft' });
    expect(listed.items.map((f) => f.name)).toContain('Ping');

    const validation = await validateFlowForKey(writer, { draft, flowId: created.id });
    expect(validation.ok).toBe(true);

    const saved = await saveFlowDraftForKey(writer, created.id, {
      expectedRevision: 1,
      draft,
      description: 'Pushed from code',
    });
    expect(saved).toMatchObject({ draftRevision: 2, description: 'Pushed from code' });
    await expect(
      saveFlowDraftForKey(writer, created.id, { expectedRevision: 1, draft }),
    ).rejects.toMatchObject({ httpStatus: 409 });

    await expect(
      publishFlowForKey(writer, created.id, { expectedRevision: 2, note: 'From CI' }),
    ).rejects.toBeInstanceOf(Forbidden);
    const published = await publishFlowForKey(publisher, created.id, {
      expectedRevision: 2,
      note: 'From CI',
    });
    expect(published.version).toMatchObject({ version: 1, live: true });
    expect(published.flow).toMatchObject({ status: 'active', currentVersion: 1 });

    const one = await getFlowForKey(reader, created.id);
    expect(one.hasUnpublishedChanges).toBe(false);
    const versions = await listFlowVersionsForKey(reader, created.id);
    expect(versions.items.map((v) => v.version)).toEqual([1]);
    const v1 = await getFlowVersionForKey(reader, created.id, 1);
    expect(v1.definition).toMatchObject({ trigger: { kind: 'event', name: 'demo.ping' } });

    // The ledger names the key, not a person (D-86).
    const [entry] = await withTenant(s.owner.tenant, (tx) =>
      tx.select().from(ledgerEntries).where(eq(ledgerEntries.type, 'flow.published')),
    ).then((rows) => rows.filter((row) => (row.subject as { id: string }).id === created.id));
    expect(entry?.actor).toMatchObject({ kind: 'api_key', id: publisher.id });
  });

  it('does not find flows of another workspace or IDs that are not flows', async () => {
    await expect(getFlowForKey(await keyWith('flows:read'), 'flw_nope')).rejects.toBeInstanceOf(
      NotFound,
    );
  });
});
