// T8.3 chaos finding (D-180): concurrent first publishes of a process, each routed to a flow, must
// not deadlock the weir_app pool. Before the fix the first publish started the pg-boss producer
// inside its transaction (holding the workspace lock) while every other pooled connection waited
// for that lock, so the producer's start never got a connection and the api hung for good.

import {
  closeDatabase,
  configureDatabase,
  type FlowId,
  newId,
  runMigrations,
  schema,
  type TenantCtx,
  type UserId,
  withTenant,
} from '@weir/db';
import { DEFAULT_FLOW_SETTINGS, flowDefinitionSchema } from '@weir/schemas';
import { startPostgres, type TestPostgres } from '@weir/testing';
import { eq, sql } from 'drizzle-orm';
import { afterAll, beforeAll, expect, it } from 'vitest';
import { publish } from './publish';
import { insertDefaultPolicy } from './store';
import { systemClock } from './types';

const { flows, flowTriggers, flowVersions, runs } = schema;
const EVENT = 'load.pool.requested';

let pg: TestPostgres;

beforeAll(async () => {
  pg = await startPostgres({ migrate: runMigrations });
  // A small pool, so a handful of concurrent publishes take every connection.
  await configureDatabase({ appUrl: pg.appUrl, ownerUrl: pg.ownerUrl, poolMax: 3 });
});

afterAll(async () => {
  await closeDatabase();
  await pg?.stop();
});

it('routes concurrent first publishes without exhausting the pool', async () => {
  const orgId = newId('org');
  const ws = newId('ws');
  const userId = newId('usr') as UserId;
  const ctx: TenantCtx = {
    orgId,
    workspaceIds: [ws],
    userId,
    actor: { kind: 'human', id: userId, label: 'Sam Tester' },
  };
  const def = flowDefinitionSchema.parse({
    schemaVersion: 1,
    trigger: { kind: 'event', name: EVENT },
    settings: { ...DEFAULT_FLOW_SETTINGS, idempotency: '' },
    nodes: [
      {
        id: 'n1',
        type: 'trigger',
        name: 'Trigger',
        x: 400,
        y: 40,
        cfg: { kind: 'event', name: EVENT },
      },
      {
        id: 'n2',
        type: 'emit',
        name: 'Answer',
        x: 400,
        y: 180,
        cfg: { event: 'load.pool.answered', data: { n: '{{ event.data.n }}' } },
      },
    ],
    edges: [{ id: 'n1-n2-out', from: 'n1', to: 'n2', port: 'out' }],
  });
  const flowId = newId('flw') as FlowId;
  await withTenant(ctx, async (tx) => {
    await tx.execute(
      sql`insert into organisations (id, name, slug) values (${orgId}, 'Pool', ${`pool-${orgId}`})`,
    );
    await tx.execute(
      sql`insert into workspaces (id, org_id, name) values (${ws}, ${orgId}, 'Production')`,
    );
    await insertDefaultPolicy(tx, { orgId, workspaceId: ws });
    await tx.insert(flows).values({
      id: flowId,
      orgId,
      workspaceId: ws,
      name: 'Pool',
      draft: def as unknown as Record<string, unknown>,
      draftHash: 'c'.repeat(64),
    });
    await tx.insert(flowVersions).values({
      flowId,
      version: 1,
      orgId,
      workspaceId: ws,
      definition: def as unknown as Record<string, unknown>,
      definitionHash: 'c'.repeat(64),
      note: 'Version 1',
    });
    await tx.update(flows).set({ status: 'active', currentVersion: 1 }).where(eq(flows.id, flowId));
    await tx.insert(flowTriggers).values({
      flowId,
      orgId,
      workspaceId: ws,
      version: 1,
      kind: 'event',
      name: EVENT,
      contractId: null as never,
      cron: null,
      filter: null,
    });
  });

  const results = await Promise.all(
    Array.from({ length: 8 }, (_, n) =>
      publish(
        ctx,
        {
          workspaceId: ws,
          name: EVENT,
          data: { n },
          source: { kind: 'human', id: userId, label: 'Sam Tester' },
          principal: { kind: 'session', userId },
        },
        { clock: systemClock },
      ),
    ),
  );
  expect(results.every((r) => r.accepted && r.routed.runIds.length === 1)).toBe(true);
  const started = await withTenant(ctx, (tx) =>
    tx.select().from(runs).where(eq(runs.workspaceId, ws)),
  );
  expect(started).toHaveLength(8);
}, 30_000);
