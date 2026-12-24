// webhooks (SPEC §10, FR-113, SEC-01, SEC-03, SEC-08, D-13, D-124): tenant isolation, grants, check
// constraints, the pre-authentication lookup and the conversation index on events. Runs against
// the real infra/postgres image, roles and migrations.

import { startPostgres, type TestPostgres } from '@weir/testing';
import { eq, sql } from 'drizzle-orm';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { closeDatabase, configureDatabase } from './client';
import { newId, type OrgId, type WebhookId, type WorkspaceId } from './ids';
import { runMigrations } from './migrate';
import { organisations, webhookDeliveries, webhooks, workspaces } from './schema';
import { type TenantCtx, withTenant } from './tenant';
import { findWebhookBySlug } from './webhook-lookup';

const actor = { kind: 'system', id: 'test', label: 'Webhooks test' };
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

function webhookRow(
  tenant: Tenant,
  workspaceId: WorkspaceId,
  patch: Partial<typeof webhooks.$inferInsert> = {},
): typeof webhooks.$inferInsert & { id: WebhookId } {
  return {
    id: newId('whk'),
    orgId: tenant.orgId,
    workspaceId,
    name: 'Website chat',
    slug: 'website-chat',
    eventName: 'guest.message.received',
    channel: 'webchat',
    secretEnc: SEALED,
    ...patch,
  };
}

describe('webhooks table', () => {
  let pg: TestPostgres;
  const a = makeTenant();
  const b = makeTenant();
  const a1Only = (): TenantCtx => ({ ...a.ctx, workspaceIds: [a.workspaceIds[0]] });
  let aHook: WebhookId;
  let a2Hook: WebhookId;
  let bHook: WebhookId;

  beforeAll(async () => {
    pg = await startPostgres({ migrate: runMigrations });
    await configureDatabase({ appUrl: pg.appUrl, ownerUrl: pg.ownerUrl });
    await seed(a, 'acme');
    await seed(b, 'bravo');
    const insert = async (tenant: Tenant, workspaceId: WorkspaceId) => {
      const row = webhookRow(tenant, workspaceId);
      await withTenant(tenant.ctx, (tx) => tx.insert(webhooks).values(row));
      return row.id;
    };
    aHook = await insert(a, a.workspaceIds[0]);
    a2Hook = await insert(a, a.workspaceIds[1]);
    bHook = await insert(b, b.workspaceIds[0]);
  });

  afterAll(async () => {
    await closeDatabase();
    await pg?.stop();
  });

  const ids = async (ctx: TenantCtx) =>
    (await withTenant(ctx, (tx) => tx.select({ id: webhooks.id }).from(webhooks))).map((r) => r.id);

  it('shows a tenant only the webhooks of its own workspaces', async () => {
    expect(await ids(b.ctx)).toEqual([bHook]);
    expect(await ids(a1Only())).toEqual([aHook]);
    expect((await ids(a.ctx)).sort()).toEqual([aHook, a2Hook].sort());
  });

  it('refuses inserts into another tenant or a workspace outside the context', async () => {
    expect(
      await failure(
        withTenant(a.ctx, (tx) =>
          tx.insert(webhooks).values(webhookRow(b, b.workspaceIds[0], { slug: 'other-tenant' })),
        ),
      ),
    ).toBe(INSUFFICIENT_PRIVILEGE);
    expect(
      await failure(
        withTenant(a1Only(), (tx) =>
          tx.insert(webhooks).values(webhookRow(a, a.workspaceIds[1], { slug: 'other-ws' })),
        ),
      ),
    ).toBe(INSUFFICIENT_PRIVILEGE);
  });

  it('cannot update or count deliveries on another tenant', async () => {
    const touched = await withTenant(a.ctx, (tx) =>
      tx
        .update(webhooks)
        .set({ receivedCount: 99 })
        .where(eq(webhooks.id, bHook))
        .returning({ id: webhooks.id }),
    );
    expect(touched).toEqual([]);
  });

  it('never lets the app read the sealed secret, delete a row or change its identity', async () => {
    expect(
      await failure(withTenant(a.ctx, (tx) => tx.select({ s: webhooks.secretEnc }).from(webhooks))),
    ).toBe(INSUFFICIENT_PRIVILEGE);
    expect(
      await failure(withTenant(a.ctx, (tx) => tx.delete(webhooks).where(eq(webhooks.id, aHook)))),
    ).toBe(INSUFFICIENT_PRIVILEGE);
    expect(
      await failure(
        withTenant(a.ctx, (tx) =>
          tx.update(webhooks).set({ slug: 'renamed' }).where(eq(webhooks.id, aHook)),
        ),
      ),
    ).toBe(INSUFFICIENT_PRIVILEGE);
    const counted = await withTenant(a.ctx, (tx) =>
      tx
        .update(webhooks)
        .set({ receivedCount: sql`${webhooks.receivedCount} + 1` })
        .where(eq(webhooks.id, aHook))
        .returning({ n: webhooks.receivedCount }),
    );
    expect(counted).toEqual([{ n: 1 }]);
  });

  it('checks slugs, names, event names, channels and sealed secrets', async () => {
    const bad = async (patch: Partial<typeof webhooks.$inferInsert>) =>
      failure(
        withTenant(a.ctx, (tx) =>
          tx.insert(webhooks).values(webhookRow(a, a.workspaceIds[0], { slug: 'fresh', ...patch })),
        ),
      );
    expect(await bad({ slug: 'No Spaces' })).toBe(CHECK_VIOLATION);
    expect(await bad({ name: 'ab' })).toBe(CHECK_VIOLATION);
    expect(await bad({ eventName: 'notdotted' })).toBe(CHECK_VIOLATION);
    expect(await bad({ secretEnc: 'plain-secret' })).toBe(CHECK_VIOLATION);
    // A web chat channel publishes guest messages only.
    expect(await bad({ eventName: 'pms.booking.created' })).toBe(CHECK_VIOLATION);
    expect(await bad({ status: 'paused' as 'active' })).toBe(CHECK_VIOLATION);
    // D-165: disabled is a status.
    await withTenant(a.ctx, (tx) =>
      tx
        .insert(webhooks)
        .values(webhookRow(a, a.workspaceIds[0], { slug: 'website-chat-2', status: 'disabled' })),
    );
    // Slugs are unique per workspace.
    expect(await bad({ slug: 'website-chat' })).toBe(UNIQUE_VIOLATION);
    // A plain webhook may map any event name.
    await withTenant(a.ctx, (tx) =>
      tx.insert(webhooks).values(
        webhookRow(a, a.workspaceIds[0], {
          slug: 'pms-bookings',
          channel: null,
          eventName: 'pms.booking.created',
        }),
      ),
    );
  });

  describe('webhook_lookup()', () => {
    it('returns the one endpoint with that workspace and slug, from any tenant', async () => {
      const found = await findWebhookBySlug(b.workspaceIds[0], 'website-chat');
      expect(found).toEqual({
        id: bHook,
        orgId: b.orgId,
        workspaceId: b.workspaceIds[0],
        eventName: 'guest.message.received',
        channel: 'webchat',
        secretEnc: SEALED,
        status: 'active',
      });
    });

    it('returns nothing for unknown or malformed input', async () => {
      expect(await findWebhookBySlug(b.workspaceIds[0], 'missing')).toBeNull();
      expect(await findWebhookBySlug('ws_nope', 'website-chat')).toBeNull();
      expect(await findWebhookBySlug(b.workspaceIds[0], "x' or '1'='1")).toBeNull();
      expect(await findWebhookBySlug(newId('ws'), 'website-chat')).toBeNull();
    });

    it('leaves no lookup setting behind in the calling transaction', async () => {
      const after = await withTenant(a.ctx, async (tx) => {
        await tx.execute(sql`select * from webhook_lookup(${b.workspaceIds[0]}, 'website-chat')`);
        const result = await tx.execute<{ v: string | null }>(
          sql`select current_setting('app.webhook_lookup', true) as v`,
        );
        return result.rows[0]?.v ?? null;
      });
      expect(after ?? '').toBe('');
    });

    it('is not executable by other roles and not readable by the owner without the setting', async () => {
      const ownerRows = await pg.psql('select count(*) from webhooks', 'weir_owner');
      expect(ownerRows.trim()).toBe('0');
      const grants = await pg.psql(
        "select has_function_privilege('public', 'webhook_lookup(text, text)', 'execute')",
      );
      expect(grants.trim()).toBe('f');
    });
  });

  it('indexes events by conversation', async () => {
    const plan = await pg.psql(
      "select indexdef from pg_indexes where indexname = 'events_conversation_idx'",
    );
    expect(plan).toContain("(meta ->> 'conversationId'::text)");
  });

  it('frees the slug of a revoked endpoint and never looks a revoked one up (D-165)', async () => {
    const ws = a.workspaceIds[0];
    const old = webhookRow(a, ws, { slug: 'reused-slug', channel: null, eventName: 'pms.x.y' });
    await withTenant(a.ctx, (tx) => tx.insert(webhooks).values(old));
    await withTenant(a.ctx, (tx) =>
      tx.update(webhooks).set({ status: 'revoked' }).where(eq(webhooks.id, old.id)),
    );
    expect(await findWebhookBySlug(ws, 'reused-slug')).toBeNull();
    const fresh = webhookRow(a, ws, { slug: 'reused-slug', channel: null, eventName: 'pms.x.y' });
    await withTenant(a.ctx, (tx) => tx.insert(webhooks).values(fresh));
    expect((await findWebhookBySlug(ws, 'reused-slug'))?.id).toBe(fresh.id);
    await withTenant(a.ctx, (tx) =>
      tx.update(webhooks).set({ status: 'disabled' }).where(eq(webhooks.id, fresh.id)),
    );
    expect((await findWebhookBySlug(ws, 'reused-slug'))?.status).toBe('disabled');
  });

  describe('webhook_deliveries', () => {
    const delivery = (
      tenant: Tenant,
      webhookId: WebhookId,
      workspaceId: WorkspaceId,
      patch: Partial<typeof webhookDeliveries.$inferInsert> = {},
    ): typeof webhookDeliveries.$inferInsert => ({
      id: newId('whd'),
      orgId: tenant.orgId,
      workspaceId,
      webhookId,
      receivedAt: '2026-12-06T10:00:00.000Z',
      signedAt: '2026-12-06T10:00:00.000Z',
      digest: newId('whd')
        .slice(4)
        .padEnd(64, '0')
        .replace(/[^0-9a-f]/g, 'a'),
      bodyBytes: 12,
      ...patch,
    });

    it('isolates deliveries by tenant and workspace', async () => {
      await withTenant(a.ctx, (tx) =>
        tx.insert(webhookDeliveries).values(delivery(a, aHook, a.workspaceIds[0])),
      );
      await withTenant(b.ctx, (tx) =>
        tx.insert(webhookDeliveries).values(delivery(b, bHook, b.workspaceIds[0])),
      );
      const seen = async (ctx: TenantCtx) =>
        (
          await withTenant(ctx, (tx) =>
            tx.select({ w: webhookDeliveries.webhookId }).from(webhookDeliveries),
          )
        ).map((r) => r.w);
      expect(await seen(b.ctx)).toEqual([bHook]);
      expect(await seen(a1Only())).toEqual([aHook]);
      expect(
        await failure(
          withTenant(a.ctx, (tx) =>
            tx.insert(webhookDeliveries).values(delivery(b, bHook, b.workspaceIds[0])),
          ),
        ),
      ).toBe(INSUFFICIENT_PRIVILEGE);
      const gone = await withTenant(a.ctx, (tx) =>
        tx
          .delete(webhookDeliveries)
          .where(eq(webhookDeliveries.webhookId, bHook))
          .returning({ id: webhookDeliveries.id }),
      );
      expect(gone).toEqual([]);
    });

    it('refuses a second row for the same signed request and identity changes', async () => {
      const row = delivery(a, aHook, a.workspaceIds[0], { digest: 'f'.repeat(64) });
      await withTenant(a.ctx, (tx) => tx.insert(webhookDeliveries).values(row));
      expect(
        await failure(
          withTenant(a.ctx, (tx) =>
            tx.insert(webhookDeliveries).values({ ...row, id: newId('whd') }),
          ),
        ),
      ).toBe(UNIQUE_VIOLATION);
      expect(
        await failure(
          withTenant(a.ctx, (tx) =>
            tx
              .update(webhookDeliveries)
              .set({ digest: 'e'.repeat(64) })
              .where(eq(webhookDeliveries.id, row.id as never)),
          ),
        ),
      ).toBe(INSUFFICIENT_PRIVILEGE);
      expect(
        await failure(
          withTenant(a.ctx, (tx) =>
            tx
              .insert(webhookDeliveries)
              .values(delivery(a, aHook, a.workspaceIds[0], { digest: 'not-hex' })),
          ),
        ),
      ).toBe(CHECK_VIOLATION);
      const updated = await withTenant(a.ctx, (tx) =>
        tx
          .update(webhookDeliveries)
          .set({ outcome: 'accepted', eventId: newId('evt') })
          .where(eq(webhookDeliveries.id, row.id as never))
          .returning({ outcome: webhookDeliveries.outcome }),
      );
      expect(updated).toEqual([{ outcome: 'accepted' }]);
    });
  });
});
