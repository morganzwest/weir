// stripe_connections and stripe_actions (D-350, SEC-01, SEC-03): tenant isolation, grants, check
// constraints and stripe_webhook_tenant(). Runs against the real infra/postgres image, roles and
// migrations.

import { startPostgres, type TestPostgres } from '@weir/testing';
import { eq, sql } from 'drizzle-orm';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { appDatabase, closeDatabase, configureDatabase } from './client';
import { newId, type OrgId, type StripeConnectionId, type WorkspaceId } from './ids';
import { runMigrations } from './migrate';
import {
  contracts,
  contractVersions,
  organisations,
  stripeActions,
  stripeConnections,
  workspaces,
} from './schema';
import { stripeWebhookTenant } from './stripe-webhook-tenant';
import { type TenantCtx, withTenant } from './tenant';

const actor = { kind: 'system', id: 'test', label: 'Stripe test' };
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

let n = 0;
function stripeRow(
  tenant: Tenant,
  workspaceId: WorkspaceId,
  patch: Partial<typeof stripeConnections.$inferInsert> = {},
): typeof stripeConnections.$inferInsert & { id: StripeConnectionId } {
  n += 1;
  return {
    id: newId('stc'),
    orgId: tenant.orgId,
    workspaceId,
    name: 'Payments',
    mode: 'test',
    accountId: `acct_${n}AbC`,
    keyEnc: SEALED,
    keyHint: 'AbCd',
    events: ['stripe.payment.succeeded', 'stripe.invoice.paid'],
    endpointId: `we_${n}Xyz`,
    webhookSecretEnc: SEALED,
    ...patch,
  };
}

describe('stripe tables (D-350)', () => {
  let pg: TestPostgres;
  const a = makeTenant();
  const b = makeTenant();
  const a1Only = (): TenantCtx => ({ ...a.ctx, workspaceIds: [a.workspaceIds[0]] });
  let aConn: StripeConnectionId;
  let a2Conn: StripeConnectionId;
  let bConn: StripeConnectionId;

  beforeAll(async () => {
    pg = await startPostgres({ migrate: runMigrations });
    await configureDatabase({ appUrl: pg.appUrl, ownerUrl: pg.ownerUrl });
    await seed(a, 'acme');
    await seed(b, 'globex');
    const aRow = stripeRow(a, a.workspaceIds[0]);
    const a2Row = stripeRow(a, a.workspaceIds[1]);
    const bRow = stripeRow(b, b.workspaceIds[0]);
    aConn = aRow.id;
    a2Conn = a2Row.id;
    bConn = bRow.id;
    await withTenant(a.ctx, (tx) => tx.insert(stripeConnections).values([aRow, a2Row]));
    await withTenant(b.ctx, (tx) => tx.insert(stripeConnections).values(bRow));
  }, 180_000);

  afterAll(async () => {
    await closeDatabase();
    await pg?.stop();
  });

  it('shows a tenant only its own connections, and a workspace only its own', async () => {
    const seenByA = await withTenant(a.ctx, (tx) =>
      tx.select({ id: stripeConnections.id }).from(stripeConnections),
    );
    expect(seenByA.map((r) => r.id).sort()).toEqual([aConn, a2Conn].sort());
    const seenByA1 = await withTenant(a1Only(), (tx) =>
      tx.select({ id: stripeConnections.id }).from(stripeConnections),
    );
    expect(seenByA1.map((r) => r.id)).toEqual([aConn]);
    const seenByB = await withTenant(b.ctx, (tx) =>
      tx.select({ id: stripeConnections.id }).from(stripeConnections),
    );
    expect(seenByB.map((r) => r.id)).toEqual([bConn]);
  });

  it('cannot write another tenant’s rows, or insert into another tenant', async () => {
    const updated = await withTenant(a.ctx, (tx) =>
      tx
        .update(stripeConnections)
        .set({ name: 'Taken over' })
        .where(eq(stripeConnections.id, bConn))
        .returning({ id: stripeConnections.id }),
    );
    expect(updated).toEqual([]);
    expect(
      await failure(
        withTenant(a.ctx, (tx) =>
          tx.insert(stripeConnections).values(stripeRow(b, b.workspaceIds[0])),
        ),
      ),
    ).toBe(INSUFFICIENT_PRIVILEGE);
  });

  it('keeps the tenant and mode fixed', async () => {
    expect(
      await failure(
        withTenant(a.ctx, (tx) =>
          tx.update(stripeConnections).set({ mode: 'live' }).where(eq(stripeConnections.id, aConn)),
        ),
      ),
    ).toBe(INSUFFICIENT_PRIVILEGE);
    expect(
      await failure(
        withTenant(a.ctx, (tx) =>
          tx
            .update(stripeConnections)
            .set({ workspaceId: a.workspaceIds[1] })
            .where(eq(stripeConnections.id, aConn)),
        ),
      ),
    ).toBe(INSUFFICIENT_PRIVILEGE);
  });

  it('refuses unsealed keys, unknown events, bad hints and a second link to one account', async () => {
    const ws = a.workspaceIds[0];
    const insert = (patch: Partial<typeof stripeConnections.$inferInsert>) =>
      failure(
        withTenant(a.ctx, (tx) => tx.insert(stripeConnections).values(stripeRow(a, ws, patch))),
      );
    expect(await insert({ keyEnc: 'rk_test_plain' })).toBe(CHECK_VIOLATION);
    expect(await insert({ webhookSecretEnc: 'whsec_plain' })).toBe(CHECK_VIOLATION);
    expect(await insert({ events: ['stripe.customer.deleted'] })).toBe(CHECK_VIOLATION);
    expect(await insert({ events: [] })).toBe(CHECK_VIOLATION);
    expect(await insert({ keyHint: 'abc' })).toBe(CHECK_VIOLATION);
    expect(await insert({ endpointId: 'https://example.com' })).toBe(CHECK_VIOLATION);
    expect(await insert({ mode: 'sandbox' as 'test' })).toBe(CHECK_VIOLATION);
    const [existing] = await withTenant(a.ctx, (tx) =>
      tx
        .select({ accountId: stripeConnections.accountId })
        .from(stripeConnections)
        .where(eq(stripeConnections.id, aConn)),
    );
    expect(await insert({ accountId: existing?.accountId ?? null })).toBe(UNIQUE_VIOLATION);
  });

  it('finds a connection’s tenant for a webhook URL, and nothing for anything else', async () => {
    expect(await stripeWebhookTenant(aConn)).toEqual({
      orgId: a.orgId,
      workspaceId: a.workspaceIds[0],
      connectionId: aConn,
    });
    expect(await stripeWebhookTenant(newId('stc'))).toBeNull();
    expect(await stripeWebhookTenant("stc_x' or true --")).toBeNull();
    expect(await stripeWebhookTenant(newId('hsc'))).toBeNull();
    // The definer's switch does not leak into the caller's session.
    const db = await appDatabase();
    const { rows } = await db.execute<{ value: string | null }>(
      sql`select current_setting('app.stripe_webhook', true) as value`,
    );
    expect(rows[0]?.value ?? '').toBe('');
  });

  it('isolates actions, needs a contract to turn one on and keeps identity fixed', async () => {
    const contractId = newId('ctr');
    await withTenant(a.ctx, async (tx) => {
      await tx.insert(contracts).values({
        id: contractId,
        orgId: a.orgId,
        workspaceId: a.workspaceIds[0],
        name: 'stripe.refund_payment',
        currentVersion: 1,
        risk: 'high',
        approvalPolicy: 'None',
      });
      await tx.insert(contractVersions).values({
        contractId,
        version: 1,
        orgId: a.orgId,
        workspaceId: a.workspaceIds[0],
        title: 'Refund a payment',
        fields: [{ name: 'payment', type: 'string', required: true, description: '' }],
        jsonSchema: { type: 'object' },
        schemaHash: 'a'.repeat(64),
        note: 'First version',
      });
      await tx.insert(stripeActions).values({
        connectionId: aConn,
        action: 'refund_payment',
        orgId: a.orgId,
        workspaceId: a.workspaceIds[0],
        enabled: true,
        contractId,
      });
    });
    expect(await withTenant(b.ctx, (tx) => tx.select().from(stripeActions))).toEqual([]);
    expect(
      await failure(
        withTenant(a.ctx, (tx) =>
          tx.insert(stripeActions).values({
            connectionId: aConn,
            action: 'create_invoice',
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
          tx.insert(stripeActions).values({
            connectionId: aConn,
            action: 'delete_customer' as 'refund_payment',
            orgId: a.orgId,
            workspaceId: a.workspaceIds[0],
          }),
        ),
      ),
    ).toBe(CHECK_VIOLATION);
    expect(
      await failure(
        withTenant(a.ctx, (tx) =>
          tx
            .update(stripeActions)
            .set({ action: 'create_invoice' })
            .where(eq(stripeActions.connectionId, aConn)),
        ),
      ),
    ).toBe(INSUFFICIENT_PRIVILEGE);
    // Deleting the connection takes its action rows with it; the contract stays.
    await withTenant(a.ctx, (tx) =>
      tx.delete(stripeConnections).where(eq(stripeConnections.id, aConn)),
    );
    expect(await withTenant(a.ctx, (tx) => tx.select().from(stripeActions))).toEqual([]);
    expect(
      await withTenant(a.ctx, (tx) =>
        tx.select({ id: contracts.id }).from(contracts).where(eq(contracts.id, contractId)),
      ),
    ).toEqual([{ id: contractId }]);
  });
});
