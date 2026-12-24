// aircall_connections and aircall_actions (D-351, SEC-01, SEC-03): tenant isolation, grants,
// check constraints and aircall_webhook_tenant(). Runs against the real infra/postgres image,
// roles and migrations.

import { startPostgres, type TestPostgres } from '@weir/testing';
import { eq, sql } from 'drizzle-orm';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { aircallWebhookTenant } from './aircall-webhook-tenant';
import { closeDatabase, configureDatabase } from './client';
import { type AircallConnectionId, newId, type OrgId, type WorkspaceId } from './ids';
import { runMigrations } from './migrate';
import { aircallActions, aircallConnections, organisations, workspaces } from './schema';
import { type TenantCtx, withTenant } from './tenant';

const actor = { kind: 'system', id: 'test', label: 'Aircall test' };
const SEALED = 'cv1.eyJwIjoibG9jYWwtZmlsZSJ9';

function sqlState(error: unknown): string | undefined {
  let current: unknown = error;
  while (current instanceof Error) {
    const code = (current as { code?: unknown }).code;
    if (typeof code === 'string' && /^[0-9A-Z]{5}$/.test(code)) return code;
    current = current.cause;
  }
  return undefined;
}

async function failure(promise: Promise<unknown>): Promise<string | undefined> {
  try {
    await promise;
  } catch (error) {
    return sqlState(error);
  }
  throw new Error('Expected the statement to fail.');
}

const INSUFFICIENT_PRIVILEGE = '42501';
const CHECK_VIOLATION = '23514';
const UNIQUE_VIOLATION = '23505';

interface Tenant {
  orgId: OrgId;
  workspaceIds: [WorkspaceId, WorkspaceId];
  ctx: TenantCtx;
}

function makeTenant(): Tenant {
  const orgId = newId('org');
  const workspaceIds: [WorkspaceId, WorkspaceId] = [newId('ws'), newId('ws')];
  return { orgId, workspaceIds, ctx: { orgId, workspaceIds, actor } };
}

async function seed(tenant: Tenant, name: string): Promise<void> {
  await withTenant(tenant.ctx, async (tx) => {
    await tx
      .insert(organisations)
      .values({ id: tenant.orgId, name, slug: `${name}-${tenant.orgId}` });
    for (const [i, workspaceId] of tenant.workspaceIds.entries()) {
      await tx
        .insert(workspaces)
        .values({ id: workspaceId, orgId: tenant.orgId, name: `Workspace ${i + 1}` });
    }
  });
}

function row(
  tenant: Tenant,
  workspaceId: WorkspaceId,
  patch: Partial<typeof aircallConnections.$inferInsert> = {},
): typeof aircallConnections.$inferInsert & { id: AircallConnectionId } {
  return {
    id: newId('acn'),
    orgId: tenant.orgId,
    workspaceId,
    name: `Aircall ${Math.random().toString(36).slice(2, 8)}`,
    credentialsEnc: SEALED,
    webhookId: 'c2501111-8a69-4342-bb34-bcd6cfe564ab',
    webhookTokenEnc: SEALED,
    ...patch,
  };
}

describe('aircall tables', () => {
  let pg: TestPostgres;
  const a = makeTenant();
  const b = makeTenant();
  const a1Only = (): TenantCtx => ({ ...a.ctx, workspaceIds: [a.workspaceIds[0]] });
  let aConn: AircallConnectionId;
  let a2Conn: AircallConnectionId;
  let bConn: AircallConnectionId;
  let noWebhook: AircallConnectionId;

  beforeAll(async () => {
    pg = await startPostgres({ migrate: runMigrations });
    await configureDatabase({ appUrl: pg.appUrl, ownerUrl: pg.ownerUrl });
    await seed(a, 'acme');
    await seed(b, 'bravo');
    const insert = async (
      tenant: Tenant,
      workspaceId: WorkspaceId,
      patch: Partial<typeof aircallConnections.$inferInsert> = {},
    ) => {
      const r = row(tenant, workspaceId, patch);
      await withTenant(tenant.ctx, (tx) => tx.insert(aircallConnections).values(r));
      return r.id;
    };
    aConn = await insert(a, a.workspaceIds[0]);
    a2Conn = await insert(a, a.workspaceIds[1]);
    bConn = await insert(b, b.workspaceIds[0]);
    noWebhook = await insert(a, a.workspaceIds[0], { webhookId: null, webhookTokenEnc: null });
  });

  afterAll(async () => {
    await closeDatabase();
    await pg?.stop();
  });

  it('shows a tenant only the connections of its own workspaces', async () => {
    const ids = async (ctx: TenantCtx) =>
      (
        await withTenant(ctx, (tx) =>
          tx.select({ id: aircallConnections.id }).from(aircallConnections),
        )
      )
        .map((r) => r.id)
        .sort();
    expect(await ids(b.ctx)).toEqual([bConn]);
    expect(await ids(a1Only())).toEqual([aConn, noWebhook].sort());
    expect(await ids(a.ctx)).toEqual([aConn, a2Conn, noWebhook].sort());
  });

  it('refuses rows in another tenant and cannot change or delete them', async () => {
    expect(
      await failure(
        withTenant(b.ctx, (tx) => tx.insert(aircallConnections).values(row(a, a.workspaceIds[0]))),
      ),
    ).toBe(INSUFFICIENT_PRIVILEGE);
    const paused = await withTenant(b.ctx, (tx) =>
      tx
        .update(aircallConnections)
        .set({ status: 'paused' })
        .where(eq(aircallConnections.id, aConn))
        .returning({ id: aircallConnections.id }),
    );
    expect(paused).toEqual([]);
    const deleted = await withTenant(b.ctx, (tx) =>
      tx
        .delete(aircallConnections)
        .where(eq(aircallConnections.id, aConn))
        .returning({ id: aircallConnections.id }),
    );
    expect(deleted).toEqual([]);
    expect(
      await failure(
        withTenant(b.ctx, (tx) =>
          tx.insert(aircallActions).values({
            connectionId: aConn,
            action: 'comment_call',
            orgId: a.orgId,
            workspaceId: a.workspaceIds[0],
          }),
        ),
      ),
    ).toBe(INSUFFICIENT_PRIVILEGE);
  });

  it('keeps the tenant fixed and lets the app change only granted columns', async () => {
    expect(
      await failure(
        withTenant(a.ctx, (tx) =>
          tx
            .update(aircallConnections)
            .set({ workspaceId: a.workspaceIds[1] })
            .where(eq(aircallConnections.id, aConn)),
        ),
      ),
    ).toBe(INSUFFICIENT_PRIVILEGE);
    const changed = await withTenant(a.ctx, (tx) =>
      tx
        .update(aircallConnections)
        .set({ status: 'paused', triggers: ['aircall.call.missed'], lastError: null })
        .where(eq(aircallConnections.id, aConn))
        .returning({ status: aircallConnections.status }),
    );
    expect(changed).toEqual([{ status: 'paused' }]);
  });

  it('checks sealed secrets, the webhook pair, triggers, names and actions', async () => {
    const insert = (patch: Partial<typeof aircallConnections.$inferInsert>) =>
      failure(
        withTenant(a.ctx, (tx) =>
          tx.insert(aircallConnections).values(row(a, a.workspaceIds[0], patch)),
        ),
      );
    expect(await insert({ credentialsEnc: 'plain-token' })).toBe(CHECK_VIOLATION);
    expect(await insert({ webhookTokenEnc: null })).toBe(CHECK_VIOLATION);
    expect(await insert({ webhookId: 'bad id!' })).toBe(CHECK_VIOLATION);
    expect(await insert({ triggers: ['aircall.call.started'] })).toBe(CHECK_VIOLATION);
    expect(await insert({ name: 'x' })).toBe(CHECK_VIOLATION);
    const [existing] = await withTenant(a.ctx, (tx) =>
      tx
        .select({ name: aircallConnections.name })
        .from(aircallConnections)
        .where(eq(aircallConnections.id, aConn)),
    );
    expect(await insert({ name: existing?.name ?? 'missing' })).toBe(UNIQUE_VIOLATION);
    expect(
      await failure(
        withTenant(a.ctx, (tx) =>
          tx.insert(aircallActions).values({
            connectionId: aConn,
            action: 'comment_call',
            orgId: a.orgId,
            workspaceId: a.workspaceIds[0],
            enabled: true,
          }),
        ),
      ),
    ).toBe(CHECK_VIOLATION);
    expect(
      await failure(
        withTenant(a.ctx, (tx) =>
          tx.execute(
            sql`insert into aircall_actions (connection_id, action, org_id, workspace_id) values (${aConn}, 'send_sms', ${a.orgId}, ${a.workspaceIds[0]})`,
          ),
        ),
      ),
    ).toBe(CHECK_VIOLATION);
    await withTenant(a.ctx, (tx) =>
      tx.insert(aircallActions).values({
        connectionId: aConn,
        action: 'tag_call',
        orgId: a.orgId,
        workspaceId: a.workspaceIds[0],
      }),
    );
  });

  it('finds the tenant of a connection with a webhook, and nothing else', async () => {
    expect(await aircallWebhookTenant(bConn)).toEqual({
      orgId: b.orgId,
      workspaceId: b.workspaceIds[0],
      connectionId: bConn,
    });
    expect(await aircallWebhookTenant(noWebhook)).toBeNull();
    expect(await aircallWebhookTenant(newId('acn'))).toBeNull();
    expect(await aircallWebhookTenant('acn_not-an-id')).toBeNull();
    expect(await aircallWebhookTenant(newId('hsc'))).toBeNull();
  });
});
