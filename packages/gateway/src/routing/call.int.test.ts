// Directed calls in the router against the real infra/postgres image (D-244, D-245, D-248): an event
// a flow publishes with `meta.call` starts exactly the called flow's live version as a child run of
// the caller, and nothing else; recursion, the hop limit, unknown callers, flows that cannot be
// called and input that does not fit are refused with a reason.

import {
  type ContractId,
  closeDatabase,
  configureDatabase,
  type EventId,
  type FlowId,
  newId,
  type OrgId,
  type RunId,
  runMigrations,
  schema,
  type TenantCtx,
  type UserId,
  type WorkspaceId,
  withTenant,
} from '@weir/db';
import {
  type ContractField,
  contractJsonSchema,
  DEFAULT_FLOW_SETTINGS,
  type FlowDefinition,
  type FlowTrigger,
  flowDefinitionSchema,
} from '@weir/schemas';
import { createFakeClock, startPostgres, type TestPostgres } from '@weir/testing';
import { asc, eq, sql } from 'drizzle-orm';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { contractSchemaHash } from '../contracts/validator';
import { publish } from '../publish';
import { insertDefaultPolicy } from '../store';
import type { GatewayDeps, PublishInput } from '../types';

const { flows, flowTriggers, flowVersions, runs, policies } = schema;

const clock = createFakeClock('2026-12-05T10:00:00.000Z');
const deps: GatewayDeps = { clock };
const HASH = 'c'.repeat(64);
const START = 'guest.checkout.late_request';
const UNIT_CHECK = 'flow.unit_check';

let pg: TestPostgres;

interface Tenant {
  orgId: OrgId;
  userId: UserId;
  ctx: TenantCtx;
  ws: WorkspaceId;
}

async function makeTenant(name: string): Promise<Tenant> {
  const orgId = newId('org');
  const userId = newId('usr');
  const ws = newId('ws');
  const ctx: TenantCtx = {
    orgId,
    workspaceIds: [ws],
    userId,
    actor: { kind: 'human', id: userId, label: 'Sam Tester' },
  };
  await withTenant(ctx, async (tx) => {
    await tx.execute(
      sql`insert into organisations (id, name, slug) values (${orgId}, ${name}, ${`${name}-${orgId}`})`,
    );
    await tx.execute(
      sql`insert into workspaces (id, org_id, name) values (${ws}, ${orgId}, 'Production')`,
    );
    await insertDefaultPolicy(tx, { orgId, workspaceId: ws });
  });
  return { orgId, userId, ctx, ws };
}

const UNIT_FIELDS: ContractField[] = [
  { name: 'unitId', type: 'string', required: true, description: '' },
  { name: 'nights', type: 'number', required: false, description: '' },
];

function definition(trigger: FlowTrigger): FlowDefinition {
  const cfg: Record<string, unknown> = { kind: trigger.kind, name: trigger.name };
  if (trigger.contractId) cfg.contractId = trigger.contractId;
  if (trigger.fields) cfg.fields = trigger.fields;
  return flowDefinitionSchema.parse({
    schemaVersion: 1,
    trigger,
    settings: { ...DEFAULT_FLOW_SETTINGS },
    nodes: [
      { id: 'n1', type: 'trigger', name: 'Trigger', x: 400, y: 40, cfg },
      { id: 'n2', type: 'code', name: 'Work', x: 400, y: 180, cfg: { source: 'return {};' } },
    ],
    edges: [{ id: 'n1-n2-out', from: 'n1', to: 'n2', port: 'out' }],
  });
}

async function makeFlow(
  t: Tenant,
  name: string,
  def: FlowDefinition,
  status: 'active' | 'paused' | 'draft' = 'active',
): Promise<FlowId> {
  const flowId = newId('flw');
  await withTenant(t.ctx, async (tx) => {
    await tx.insert(flows).values({
      id: flowId,
      orgId: t.orgId,
      workspaceId: t.ws,
      name,
      draft: def as unknown as Record<string, unknown>,
      draftHash: HASH,
    });
    if (status === 'draft') return;
    await tx.insert(flowVersions).values({
      flowId,
      version: 1,
      orgId: t.orgId,
      workspaceId: t.ws,
      definition: def as unknown as Record<string, unknown>,
      definitionHash: HASH,
      note: 'Version 1',
    });
    await tx.update(flows).set({ status, currentVersion: 1 }).where(eq(flows.id, flowId));
    await tx.insert(flowTriggers).values({
      flowId,
      orgId: t.orgId,
      workspaceId: t.ws,
      version: 1,
      kind: def.trigger.kind,
      name: def.trigger.name,
      contractId: (def.trigger.contractId ?? null) as never,
      cron: null,
      filter: null,
    });
  });
  return flowId;
}

async function makeContract(t: Tenant, name: string, fields: ContractField[]): Promise<ContractId> {
  const id = newId('ctr');
  await withTenant(t.ctx, async (tx) => {
    await tx.insert(schema.contracts).values({
      id,
      orgId: t.orgId,
      workspaceId: t.ws,
      name,
      currentVersion: 1,
      risk: 'low',
      approvalPolicy: 'None',
      status: 'active',
    });
    const jsonSchema = contractJsonSchema(name, fields);
    await tx.insert(schema.contractVersions).values({
      contractId: id,
      version: 1,
      orgId: t.orgId,
      workspaceId: t.ws,
      title: 'Check a unit',
      fields,
      jsonSchema: jsonSchema as unknown as Record<string, unknown>,
      schemaHash: contractSchemaHash(jsonSchema),
      note: 'First version',
    });
  });
  return id;
}

/** A running parent: a person's event starts flow `parentFlow`; returns its run and event. */
async function parentRun(
  t: Tenant,
  parentFlow: FlowId,
): Promise<{ runId: RunId; eventId: EventId }> {
  const result = await publish(
    t.ctx,
    {
      workspaceId: t.ws,
      name: START,
      data: { reservationId: 'AA-26001' },
      source: { kind: 'human', id: t.userId, label: 'Sam Tester' },
      principal: { kind: 'session', userId: t.userId },
    },
    deps,
  );
  const runId = result.routed.runIds.find(Boolean) as RunId;
  const [row] = await withTenant(t.ctx, (tx) =>
    tx.select({ flowId: runs.flowId }).from(runs).where(eq(runs.id, runId)),
  );
  expect(row?.flowId).toBe(parentFlow);
  return { runId, eventId: result.event.id as EventId };
}

interface CallOptions {
  caller: FlowId;
  parentRunId: RunId;
  causationId: EventId;
  flowId: FlowId;
  name?: string;
  data?: Record<string, unknown>;
  item?: number;
  test?: boolean;
}

function call(t: Tenant, options: CallOptions): PublishInput {
  const stepId = newId('stp');
  return {
    workspaceId: t.ws,
    name: options.name ?? UNIT_CHECK,
    data: options.data ?? { unitId: 'U-12' },
    source: { kind: 'flow', id: options.caller, label: 'Caller' },
    principal: { kind: 'internal', service: 'flow', id: options.caller, workspaceId: t.ws },
    causationId: options.causationId,
    idempotencyBasis: {
      kind: 'call',
      runId: options.parentRunId,
      nodeId: 'n5',
      attempt: 1,
      ...(options.item === undefined ? {} : { item: options.item }),
    },
    ...(options.test ? { test: true } : {}),
    meta: {
      fromRun: options.parentRunId,
      call: {
        flowId: options.flowId,
        parentRunId: options.parentRunId,
        parentStepId: stepId,
        attempt: 1,
        ...(options.item === undefined ? {} : { item: options.item }),
        wait: true,
      },
    },
  };
}

async function runsOf(t: Tenant) {
  return withTenant(t.ctx, (tx) =>
    tx
      .select()
      .from(runs)
      .where(eq(runs.workspaceId, t.ws))
      .orderBy(asc(runs.createdAt), asc(runs.id)),
  );
}

beforeAll(async () => {
  pg = await startPostgres({ migrate: runMigrations });
  await configureDatabase({ appUrl: pg.appUrl, ownerUrl: pg.ownerUrl });
});

afterAll(async () => {
  await closeDatabase();
  await pg?.stop();
});

describe('directed calls (D-244)', () => {
  it('starts only the called flow, as a child of the calling run, one hop down', async () => {
    const t = await makeTenant('call');
    const parent = await makeFlow(t, 'Late checkout', definition({ kind: 'event', name: START }));
    const child = await makeFlow(
      t,
      'Unit check',
      definition({ kind: 'flow', name: UNIT_CHECK, fields: [...UNIT_FIELDS] }),
    );
    // Listens to the same event name: a directed call must not start it.
    await makeFlow(t, 'Bystander', definition({ kind: 'event', name: UNIT_CHECK }));
    const { runId, eventId } = await parentRun(t, parent);

    const input = call(t, {
      caller: parent,
      parentRunId: runId,
      causationId: eventId,
      flowId: child,
      item: 3,
    });
    const result = await publish(t.ctx, input, deps);
    expect(result.accepted).toBe(true);
    expect(result.routed.call).toMatchObject({ status: 'started' });
    expect(result.routed.runIds).toHaveLength(1);
    expect(result.routed.turnIds).toEqual([]);

    const stored = await runsOf(t);
    const childRun = stored.find((r) => r.id === result.routed.runIds[0]);
    const parentRow = stored.find((r) => r.id === runId);
    expect(stored.filter((r) => r.flowId !== parent && r.flowId !== child)).toEqual([]);
    expect(childRun).toMatchObject({
      flowId: child,
      flowVersion: 1,
      status: 'queued',
      eventId: result.event.id,
      correlationId: parentRow?.correlationId,
      hop: 1,
      test: false,
      parentRunId: runId,
      parentStepId: input.meta?.call?.parentStepId,
      parentAttempt: 1,
      parentItem: 3,
      parentWaits: true,
      idempotencyKey: null,
    });
    expect(result.event.idempotencyKey).toBe(`drv:call:${runId}:n5:1:3`);

    // The same call again (an attempt that ran twice) is a duplicate and starts nothing.
    const again = await publish(t.ctx, input, deps);
    expect(again.accepted).toBe(false);
    expect(again.duplicateOf).toBe(result.event.id);
    expect(await runsOf(t)).toHaveLength(stored.length);
  });

  it('starts a test child for a test caller', async () => {
    const t = await makeTenant('calltest');
    const parent = await makeFlow(t, 'Late checkout', definition({ kind: 'event', name: START }));
    const child = await makeFlow(t, 'Unit check', definition({ kind: 'flow', name: UNIT_CHECK }));
    const { runId, eventId } = await parentRun(t, parent);
    const result = await publish(
      t.ctx,
      call(t, {
        caller: parent,
        parentRunId: runId,
        causationId: eventId,
        flowId: child,
        data: {},
        test: true,
      }),
      deps,
    );
    expect(result.routed.call).toMatchObject({ status: 'started' });
    const [childRun] = (await runsOf(t)).filter((r) => r.flowId === child);
    expect(childRun).toMatchObject({ test: true, parentItem: null });
  });

  it('calls a contract-triggered flow by its contract only', async () => {
    const t = await makeTenant('callcontract');
    const fields: ContractField[] = [
      { name: 'unitId', type: 'string', required: true, description: '' },
    ];
    const contractId = await makeContract(t, 'unit.check.requested', fields);
    const parent = await makeFlow(t, 'Late checkout', definition({ kind: 'event', name: START }));
    const child = await makeFlow(
      t,
      'Unit check',
      definition({ kind: 'contract', name: 'unit.check.requested', contractId }),
    );
    // Another flow of the same contract: not started by a call to the first.
    await makeFlow(
      t,
      'Other',
      definition({ kind: 'contract', name: 'unit.check.requested', contractId }),
    );
    const { runId, eventId } = await parentRun(t, parent);
    const base = { caller: parent, parentRunId: runId, causationId: eventId, flowId: child };

    const ok = await publish(t.ctx, call(t, { ...base, name: 'unit.check.requested' }), deps);
    expect(ok.routed.call).toMatchObject({ status: 'started' });
    expect(ok.routed.runIds).toHaveLength(1);

    // Data the contract refuses is blocked by the Schema check before routing.
    const bad = await publish(
      t.ctx,
      call(t, { ...base, name: 'unit.check.requested', data: {}, item: 1 }),
      deps,
    );
    expect(bad.accepted).toBe(false);

    // Another event name for a contract flow is refused.
    const wrong = await publish(t.ctx, call(t, { ...base, item: 2 }), deps);
    expect(wrong.routed.call).toMatchObject({ status: 'refused', reason: 'invalid_input' });
  });

  it('refuses recursion, unknown callers, flows that cannot be called and bad input', async () => {
    const t = await makeTenant('callrefuse');
    const parent = await makeFlow(t, 'Late checkout', definition({ kind: 'event', name: START }));
    const child = await makeFlow(
      t,
      'Unit check',
      definition({ kind: 'flow', name: UNIT_CHECK, fields: [...UNIT_FIELDS] }),
    );
    const paused = await makeFlow(
      t,
      'Paused',
      definition({ kind: 'flow', name: 'flow.paused' }),
      'paused',
    );
    const draft = await makeFlow(
      t,
      'Draft',
      definition({ kind: 'flow', name: 'flow.draft' }),
      'draft',
    );
    const byEvent = await makeFlow(t, 'By event', definition({ kind: 'event', name: 'x.y' }));
    const { runId, eventId } = await parentRun(t, parent);
    const base = { caller: parent, parentRunId: runId, causationId: eventId };
    let item = 0;
    const reason = async (options: Partial<CallOptions> & { flowId: FlowId }) => {
      item += 1;
      const result = await publish(t.ctx, call(t, { ...base, ...options, item }), deps);
      expect(result.accepted).toBe(true);
      expect(result.routed.runIds).toEqual([]);
      return result.routed.call?.status === 'refused' ? result.routed.call.reason : 'started';
    };

    expect(await reason({ flowId: parent, name: START })).toBe('recursion');
    expect(await reason({ flowId: paused, name: 'flow.paused', data: {} })).toBe('paused');
    expect(await reason({ flowId: draft, name: 'flow.draft', data: {} })).toBe('unpublished');
    expect(await reason({ flowId: byEvent, name: 'x.y', data: {} })).toBe('not_callable');
    expect(await reason({ flowId: newId('flw') })).toBe('not_found');
    expect(await reason({ flowId: child, data: {} })).toBe('invalid_input');
    expect(await reason({ flowId: child, data: { unitId: 'U-1', extra: 1 } })).toBe(
      'invalid_input',
    );
    // A caller that is not the run it names.
    expect(await reason({ flowId: child, caller: child })).toBe('parent_missing');
    expect(await reason({ flowId: child, parentRunId: newId('run') })).toBe('parent_missing');
    // D-246: a caller that already ended (cancelled mid-step) starts no more children.
    await withTenant(t.ctx, (tx) =>
      tx.update(runs).set({ status: 'cancelled' }).where(eq(runs.id, runId)),
    );
    expect(await reason({ flowId: child })).toBe('parent_ended');
  });

  it('refuses a chain deeper than the hop limit, and recursion further up the chain (D-248)', async () => {
    const t = await makeTenant('calldepth');
    await withTenant(t.ctx, (tx) =>
      tx
        .update(policies)
        .set({ maxHops: 2, loopDetect: false })
        .where(eq(policies.workspaceId, t.ws)),
    );
    const top = await makeFlow(t, 'Top', definition({ kind: 'event', name: START }));
    const middle = await makeFlow(t, 'Middle', definition({ kind: 'flow', name: 'flow.middle' }));
    const bottom = await makeFlow(t, 'Bottom', definition({ kind: 'flow', name: 'flow.bottom' }));
    const last = await makeFlow(t, 'Last', definition({ kind: 'flow', name: 'flow.last' }));
    const { runId, eventId } = await parentRun(t, top);

    const first = await publish(
      t.ctx,
      call(t, {
        caller: top,
        parentRunId: runId,
        causationId: eventId,
        flowId: middle,
        name: 'flow.middle',
        data: {},
      }),
      deps,
    );
    const middleRun = first.routed.runIds[0] as RunId;
    const second = await publish(
      t.ctx,
      call(t, {
        caller: middle,
        parentRunId: middleRun,
        causationId: first.event.id as EventId,
        flowId: bottom,
        name: 'flow.bottom',
        data: {},
      }),
      deps,
    );
    expect(second.event.hop).toBe(2);
    expect(second.routed.call).toMatchObject({ status: 'started' });
    const bottomRun = second.routed.runIds[0] as RunId;
    const causation = second.event.id as EventId;

    const back = await publish(
      t.ctx,
      call(t, {
        caller: bottom,
        parentRunId: bottomRun,
        causationId: causation,
        flowId: top,
        name: START,
        data: {},
      }),
      deps,
    );
    expect(back.routed.call).toMatchObject({ status: 'refused', reason: 'recursion' });

    const deeper = await publish(
      t.ctx,
      call(t, {
        caller: bottom,
        parentRunId: bottomRun,
        causationId: causation,
        flowId: last,
        name: 'flow.last',
        data: {},
        item: 1,
      }),
      deps,
    );
    expect(deeper.event.hop).toBe(3);
    expect(deeper.routed.call).toMatchObject({ status: 'refused', reason: 'too_deep' });
  });

  it('never starts a "Called by a flow" flow for a plain event with its name (D-245)', async () => {
    const t = await makeTenant('callplain');
    await makeFlow(t, 'Unit check', definition({ kind: 'flow', name: UNIT_CHECK }));
    const result = await publish(
      t.ctx,
      {
        workspaceId: t.ws,
        name: UNIT_CHECK,
        data: {},
        source: { kind: 'human', id: t.userId, label: 'Sam Tester' },
        principal: { kind: 'session', userId: t.userId },
      },
      deps,
    );
    expect(result.accepted).toBe(true);
    expect(result.routed.runIds).toEqual([]);
    expect(result.routed.call).toBeUndefined();
  });
});
