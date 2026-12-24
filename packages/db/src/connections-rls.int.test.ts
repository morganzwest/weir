// connections and conversation_messages (SPEC §10, SEC-01, SEC-03, D-17, D-106): tenant isolation,
// grants and check constraints. Runs against the real infra/postgres image, roles and migrations.

import { startPostgres, type TestPostgres } from '@weir/testing';
import { eq } from 'drizzle-orm';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { closeDatabase, configureDatabase } from './client';
import { type ConnectionId, type MessageId, newId, type OrgId, type WorkspaceId } from './ids';
import { runMigrations } from './migrate';
import { connections, conversationMessages, organisations, workspaces } from './schema';
import { type TenantCtx, withTenant } from './tenant';

const actor = { kind: 'system', id: 'test', label: 'Connections test' };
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

function connectionRow(
  tenant: Tenant,
  workspaceId: WorkspaceId,
  patch: Partial<typeof connections.$inferInsert> = {},
): typeof connections.$inferInsert & { id: ConnectionId } {
  return {
    id: newId('conn'),
    orgId: tenant.orgId,
    workspaceId,
    name: 'Payments',
    baseUrl: 'https://api.payments.example/v1',
    headerNames: ['Authorization'],
    configEnc: SEALED,
    ...patch,
  };
}

function messageRow(
  tenant: Tenant,
  workspaceId: WorkspaceId,
  patch: Partial<typeof conversationMessages.$inferInsert> = {},
): typeof conversationMessages.$inferInsert & { id: MessageId } {
  return {
    id: newId('msg'),
    orgId: tenant.orgId,
    workspaceId,
    conversationId: 'conv-1',
    channel: 'webchat',
    direction: 'outbound',
    body: 'Your room is ready.',
    sentAt: '2026-12-05T10:00:00.000Z',
    ...patch,
  };
}

describe('connection tables', () => {
  let pg: TestPostgres;
  const a = makeTenant();
  const b = makeTenant();
  const a1Only = (): TenantCtx => ({ ...a.ctx, workspaceIds: [a.workspaceIds[0]] });
  let aConn: ConnectionId;
  let a2Conn: ConnectionId;
  let bConn: ConnectionId;
  let aMsg: MessageId;
  let bMsg: MessageId;

  beforeAll(async () => {
    pg = await startPostgres({ migrate: runMigrations });
    await configureDatabase({ appUrl: pg.appUrl, ownerUrl: pg.ownerUrl });
    await seed(a, 'acme');
    await seed(b, 'bravo');
    const insert = async (tenant: Tenant, workspaceId: WorkspaceId) => {
      const conn = connectionRow(tenant, workspaceId);
      const msg = messageRow(tenant, workspaceId);
      await withTenant(tenant.ctx, async (tx) => {
        await tx.insert(connections).values(conn);
        await tx.insert(conversationMessages).values(msg);
      });
      return [conn.id, msg.id] as const;
    };
    [aConn, aMsg] = await insert(a, a.workspaceIds[0]);
    [a2Conn] = await insert(a, a.workspaceIds[1]);
    [bConn, bMsg] = await insert(b, b.workspaceIds[0]);
  });

  afterAll(async () => {
    await closeDatabase();
    await pg?.stop();
  });

  it('shows a tenant only the connections and messages of its own workspaces', async () => {
    const connIds = async (ctx: TenantCtx) =>
      (await withTenant(ctx, (tx) => tx.select({ id: connections.id }).from(connections))).map(
        (r) => r.id,
      );
    expect(await connIds(b.ctx)).toEqual([bConn]);
    expect(await connIds(a1Only())).toEqual([aConn]);
    expect((await connIds(a.ctx)).sort()).toEqual([aConn, a2Conn].sort());
    const msgIds = async (ctx: TenantCtx) =>
      (
        await withTenant(ctx, (tx) =>
          tx.select({ id: conversationMessages.id }).from(conversationMessages),
        )
      ).map((r) => r.id);
    expect(await msgIds(b.ctx)).toEqual([bMsg]);
    expect(await msgIds(a1Only())).toEqual([aMsg]);
  });

  it('refuses rows in another tenant and cannot change or delete them', async () => {
    expect(
      await failure(
        withTenant(b.ctx, (tx) =>
          tx.insert(connections).values(connectionRow(a, a.workspaceIds[0])),
        ),
      ),
    ).toBe(INSUFFICIENT_PRIVILEGE);
    expect(
      await failure(
        withTenant(b.ctx, (tx) =>
          tx.insert(conversationMessages).values(messageRow(a, a.workspaceIds[0])),
        ),
      ),
    ).toBe(INSUFFICIENT_PRIVILEGE);
    const renamed = await withTenant(b.ctx, (tx) =>
      tx.update(connections).set({ name: 'Stolen' }).where(eq(connections.id, aConn)).returning(),
    );
    expect(renamed).toEqual([]);
    const deleted = await withTenant(b.ctx, (tx) =>
      tx.delete(connections).where(eq(connections.id, aConn)).returning(),
    );
    expect(deleted).toEqual([]);
  });

  it('lets the application rotate credentials but never move a connection to another URL', async () => {
    const rotated = await withTenant(a.ctx, (tx) =>
      tx
        .update(connections)
        .set({ name: 'Payments (rotated)', configEnc: `${SEALED}x`, headerNames: [] })
        .where(eq(connections.id, aConn))
        .returning({ name: connections.name }),
    );
    expect(rotated).toEqual([{ name: 'Payments (rotated)' }]);
    expect(
      await failure(
        withTenant(a.ctx, (tx) =>
          tx
            .update(connections)
            .set({ baseUrl: 'https://evil.example' })
            .where(eq(connections.id, aConn)),
        ),
      ),
    ).toBe(INSUFFICIENT_PRIVILEGE);
  });

  it('stores only sealed credentials and https base URLs', async () => {
    const bad: Partial<typeof connections.$inferInsert>[] = [
      { configEnc: '{"headers":{"Authorization":"Bearer x"}}' },
      { baseUrl: 'http://api.example.com' },
      { baseUrl: 'https://user:pw@api.example.com' },
      { baseUrl: 'https://api.example.com/?q=1' },
      { kind: 'ftp' as never },
      { name: 'ab' },
      { headerNames: Array.from({ length: 11 }, (_, i) => `X-${i}`) },
    ];
    for (const patch of bad) {
      expect(
        await failure(
          withTenant(a.ctx, (tx) =>
            tx.insert(connections).values(connectionRow(a, a.workspaceIds[0], patch)),
          ),
        ),
      ).toBe(CHECK_VIOLATION);
    }
  });

  it('keeps conversation messages insert-only, one per side-effect key', async () => {
    expect(
      await failure(
        withTenant(a.ctx, (tx) =>
          tx
            .update(conversationMessages)
            .set({ body: 'Changed' })
            .where(eq(conversationMessages.id, aMsg)),
        ),
      ),
    ).toBe(INSUFFICIENT_PRIVILEGE);
    expect(
      await failure(
        withTenant(a.ctx, (tx) =>
          tx.delete(conversationMessages).where(eq(conversationMessages.id, aMsg)),
        ),
      ),
    ).toBe(INSUFFICIENT_PRIVILEGE);
    const ws = a.workspaceIds[1];
    // A step-sent message names its run, node and key together.
    expect(
      await failure(
        withTenant(a.ctx, (tx) =>
          tx.insert(conversationMessages).values(messageRow(a, ws, { idempotencyKey: 'k:n:1' })),
        ),
      ),
    ).toBe(CHECK_VIOLATION);
    for (const patch of [
      { body: '' },
      { channel: 'sms' as never },
      { direction: 'sideways' as never },
      { conversationId: '' },
    ]) {
      expect(
        await failure(
          withTenant(a.ctx, (tx) =>
            tx.insert(conversationMessages).values(messageRow(a, ws, patch)),
          ),
        ),
      ).toBe(CHECK_VIOLATION);
    }
    // Messages without a key (inbound, T3.10) do not collide; keyed ones are unique per
    // workspace (exercised by the webchat adapter's integration test in @weir/engine).
    await withTenant(a.ctx, async (tx) => {
      await tx.insert(conversationMessages).values(messageRow(a, ws));
      await tx.insert(conversationMessages).values(messageRow(a, ws));
    });
  });
});
