// mcp_connections and mcp_tools (T7.10, SEC-01, SEC-03): tenant isolation, grants and check
// constraints. Runs against the real infra/postgres image, roles and migrations.

import { startPostgres, type TestPostgres } from '@weir/testing';
import { eq } from 'drizzle-orm';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { closeDatabase, configureDatabase } from './client';
import { type McpConnectionId, newId, type OrgId, type WorkspaceId } from './ids';
import { mcpSyncTargets } from './mcp-sync-targets';
import { runMigrations } from './migrate';
import { mcpConnections, mcpTools, organisations, workspaces } from './schema';
import { type TenantCtx, withTenant } from './tenant';

const actor = { kind: 'system', id: 'test', label: 'MCP connectors test' };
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

function connectionRow(
  tenant: Tenant,
  workspaceId: WorkspaceId,
  patch: Partial<typeof mcpConnections.$inferInsert> = {},
): typeof mcpConnections.$inferInsert & { id: McpConnectionId } {
  return {
    id: newId('mcp'),
    orgId: tenant.orgId,
    workspaceId,
    name: 'Property system',
    prefix: `pms_${Math.random().toString(36).slice(2, 8)}`,
    url: 'https://mcp.pms.example/mcp',
    authKind: 'bearer',
    configEnc: SEALED,
    ...patch,
  };
}

function toolRow(
  tenant: Tenant,
  workspaceId: WorkspaceId,
  connectionId: McpConnectionId,
  patch: Partial<typeof mcpTools.$inferInsert> = {},
): typeof mcpTools.$inferInsert {
  return {
    connectionId,
    name: 'get_availability',
    orgId: tenant.orgId,
    workspaceId,
    title: 'Get availability',
    inputSchema: { type: 'object', properties: {} },
    ...patch,
  };
}

describe('MCP connector tables', () => {
  let pg: TestPostgres;
  const a = makeTenant();
  const b = makeTenant();
  const a1Only = (): TenantCtx => ({ ...a.ctx, workspaceIds: [a.workspaceIds[0]] });
  let aConn: McpConnectionId;
  let a2Conn: McpConnectionId;
  let bConn: McpConnectionId;

  beforeAll(async () => {
    pg = await startPostgres({ migrate: runMigrations });
    await configureDatabase({ appUrl: pg.appUrl, ownerUrl: pg.ownerUrl });
    await seed(a, 'acme');
    await seed(b, 'bravo');
    const insert = async (tenant: Tenant, workspaceId: WorkspaceId) => {
      const conn = connectionRow(tenant, workspaceId);
      await withTenant(tenant.ctx, async (tx) => {
        await tx.insert(mcpConnections).values(conn);
        await tx.insert(mcpTools).values(toolRow(tenant, workspaceId, conn.id));
      });
      return conn.id;
    };
    aConn = await insert(a, a.workspaceIds[0]);
    a2Conn = await insert(a, a.workspaceIds[1]);
    bConn = await insert(b, b.workspaceIds[0]);
  });

  afterAll(async () => {
    await closeDatabase();
    await pg?.stop();
  });

  it('shows a tenant only the connections and tools of its own workspaces', async () => {
    const connIds = async (ctx: TenantCtx) =>
      (
        await withTenant(ctx, (tx) => tx.select({ id: mcpConnections.id }).from(mcpConnections))
      ).map((r) => r.id);
    expect(await connIds(b.ctx)).toEqual([bConn]);
    expect(await connIds(a1Only())).toEqual([aConn]);
    expect((await connIds(a.ctx)).sort()).toEqual([aConn, a2Conn].sort());
    const toolConns = async (ctx: TenantCtx) =>
      (await withTenant(ctx, (tx) => tx.select({ id: mcpTools.connectionId }).from(mcpTools))).map(
        (r) => r.id,
      );
    expect(await toolConns(b.ctx)).toEqual([bConn]);
    expect(await toolConns(a1Only())).toEqual([aConn]);
  });

  it('refuses rows in another tenant and cannot change or delete them', async () => {
    expect(
      await failure(
        withTenant(b.ctx, (tx) =>
          tx.insert(mcpConnections).values(connectionRow(a, a.workspaceIds[0])),
        ),
      ),
    ).toBe(INSUFFICIENT_PRIVILEGE);
    expect(
      await failure(
        withTenant(b.ctx, (tx) =>
          tx.insert(mcpTools).values(toolRow(a, a.workspaceIds[0], aConn, { name: 'create_hold' })),
        ),
      ),
    ).toBe(INSUFFICIENT_PRIVILEGE);
    const renamed = await withTenant(b.ctx, (tx) =>
      tx
        .update(mcpConnections)
        .set({ name: 'Stolen' })
        .where(eq(mcpConnections.id, aConn))
        .returning(),
    );
    expect(renamed).toEqual([]);
    const enabled = await withTenant(b.ctx, (tx) =>
      tx
        .update(mcpTools)
        .set({ requireApproval: true })
        .where(eq(mcpTools.connectionId, aConn))
        .returning(),
    );
    expect(enabled).toEqual([]);
    const deleted = await withTenant(b.ctx, (tx) =>
      tx.delete(mcpConnections).where(eq(mcpConnections.id, aConn)).returning(),
    );
    expect(deleted).toEqual([]);
  });

  it('lets the application rotate credentials but never move a connection to another URL', async () => {
    const rotated = await withTenant(a.ctx, (tx) =>
      tx
        .update(mcpConnections)
        .set({ name: 'PMS (rotated)', configEnc: `${SEALED}x`, status: 'connected' })
        .where(eq(mcpConnections.id, aConn))
        .returning({ name: mcpConnections.name }),
    );
    expect(rotated).toEqual([{ name: 'PMS (rotated)' }]);
    for (const patch of [
      { url: 'https://evil.example/mcp' },
      { prefix: 'evil' },
      { authKind: 'none' as const },
    ]) {
      expect(
        await failure(
          withTenant(a.ctx, (tx) =>
            tx.update(mcpConnections).set(patch).where(eq(mcpConnections.id, aConn)),
          ),
        ),
      ).toBe(INSUFFICIENT_PRIVILEGE);
    }
  });

  it('stores only sealed credentials, valid URLs and prefixes', async () => {
    const bad: Partial<typeof mcpConnections.$inferInsert>[] = [
      { configEnc: '{"token":"secret"}' },
      { url: 'ftp://mcp.example.com' },
      { url: 'https://user:pw@mcp.example.com/mcp' },
      { url: 'https://mcp.example.com/mcp#frag' },
      { prefix: 'PMS' },
      { prefix: 'p' },
      { authKind: 'basic' as never },
      { status: 'ok' as never },
      { name: 'ab' },
    ];
    for (const patch of bad) {
      expect(
        await failure(
          withTenant(a.ctx, (tx) =>
            tx.insert(mcpConnections).values(connectionRow(a, a.workspaceIds[0], patch)),
          ),
        ),
      ).toBe(CHECK_VIOLATION);
    }
    const ws = a.workspaceIds[0];
    expect(
      await failure(
        withTenant(a.ctx, (tx) =>
          tx.insert(mcpConnections).values(connectionRow(a, ws, { prefix: 'pms_dupe' })),
        ).then(() =>
          withTenant(a.ctx, (tx) =>
            tx.insert(mcpConnections).values(connectionRow(a, ws, { prefix: 'pms_dupe' })),
          ),
        ),
      ),
    ).toBe(UNIQUE_VIOLATION);
  });

  it('lets the application save a tool policy object, and nothing else there (D-223)', async () => {
    const ws = a.workspaceIds[1];
    const saved = await withTenant(a.ctx, (tx) =>
      tx
        .update(mcpTools)
        .set({ policy: { cacheSeconds: 60, locks: { building: 'Hoxton' } } })
        .where(eq(mcpTools.connectionId, a2Conn))
        .returning({ policy: mcpTools.policy }),
    );
    expect(saved).toEqual([{ policy: { cacheSeconds: 60, locks: { building: 'Hoxton' } } }]);
    for (const policy of [[], 'off', { note: 'x'.repeat(70_000) }]) {
      expect(
        await failure(
          withTenant(a.ctx, (tx) =>
            tx
              .update(mcpTools)
              .set({ policy: policy as never })
              .where(eq(mcpTools.connectionId, a2Conn)),
          ),
        ),
      ).toBe(CHECK_VIOLATION);
    }
    const [fresh] = await withTenant(a.ctx, (tx) =>
      tx
        .insert(mcpTools)
        .values(toolRow(a, ws, a2Conn, { name: 'list_bookings' }))
        .returning({ policy: mcpTools.policy }),
    );
    expect(fresh?.policy).toEqual({});
  });

  it('signs in with OAuth and lists connected connections for the re-sync cron, IDs only (D-302)', async () => {
    const ws = a.workspaceIds[1];
    const oauth = connectionRow(a, ws, { authKind: 'oauth_authorization_code' });
    await withTenant(a.ctx, (tx) => tx.insert(mcpConnections).values(oauth));
    const signedInAt = '2026-12-08T12:00:00.000Z';
    const [saved] = await withTenant(a.ctx, (tx) =>
      tx
        .update(mcpConnections)
        .set({ configEnc: `${SEALED}y`, signedInAt, status: 'connected' })
        .where(eq(mcpConnections.id, oauth.id))
        .returning({ signedInAt: mcpConnections.signedInAt }),
    );
    expect(new Date(saved?.signedInAt ?? 0).toISOString()).toBe(signedInAt);
    await withTenant(b.ctx, (tx) =>
      tx.update(mcpConnections).set({ status: 'connected' }).where(eq(mcpConnections.id, bConn)),
    );
    await withTenant(a.ctx, (tx) =>
      tx.update(mcpConnections).set({ status: 'failed' }).where(eq(mcpConnections.id, a2Conn)),
    );

    const targets = await mcpSyncTargets();
    const ids = targets.map((t) => t.connectionId);
    expect(ids).toEqual(expect.arrayContaining([oauth.id, bConn]));
    expect(ids).not.toContain(a2Conn);
    expect(targets.find((t) => t.connectionId === oauth.id)).toEqual({
      orgId: a.orgId,
      workspaceId: ws,
      connectionId: oauth.id,
    });
    // The function's flag does not leak: afterwards a tenant still sees only its own rows.
    const seen = await withTenant(b.ctx, (tx) =>
      tx.select({ id: mcpConnections.id }).from(mcpConnections),
    );
    expect(seen.map((r) => r.id)).toEqual([bConn]);
  });

  it('keeps tools consistent: enabled needs a contract, and tools go with their connection', async () => {
    const ws = a.workspaceIds[0];
    expect(
      await failure(
        withTenant(a.ctx, (tx) =>
          tx.insert(mcpTools).values(toolRow(a, ws, aConn, { name: 'x', enabled: true })),
        ),
      ),
    ).toBe(CHECK_VIOLATION);
    expect(
      await failure(
        withTenant(a.ctx, (tx) =>
          tx
            .insert(mcpTools)
            .values(toolRow(a, ws, aConn, { name: 'y', riskOverride: 'extreme' as never })),
        ),
      ),
    ).toBe(CHECK_VIOLATION);
    await withTenant(a.ctx, (tx) => tx.delete(mcpConnections).where(eq(mcpConnections.id, aConn)));
    const left = await withTenant(a.ctx, (tx) =>
      tx.select().from(mcpTools).where(eq(mcpTools.connectionId, aConn)),
    );
    expect(left).toEqual([]);
  });
});
