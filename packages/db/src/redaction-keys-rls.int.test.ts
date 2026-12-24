// redaction_keys (D-223, SEC-01, SEC-03): tenant isolation, grants and check constraints of the
// per-workspace key that redaction hashes are keyed with. Runs against the real infra/postgres
// image, roles and migrations.

import { startPostgres, type TestPostgres } from '@weir/testing';
import { eq } from 'drizzle-orm';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { closeDatabase, configureDatabase } from './client';
import { newId, type OrgId, type WorkspaceId } from './ids';
import { runMigrations } from './migrate';
import { organisations, redactionKeys, workspaces } from './schema';
import { type TenantCtx, withTenant } from './tenant';

const actor = { kind: 'system', id: 'test', label: 'Redaction keys test' };
const SEALED = 'cv2.c2VhbGVkLWtleQ';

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

const keyRow = (tenant: Tenant, workspaceId: WorkspaceId, keyEnc = SEALED) => ({
  workspaceId,
  orgId: tenant.orgId,
  keyEnc,
});

describe('redaction_keys (D-223)', () => {
  let pg: TestPostgres;
  const a = makeTenant();
  const b = makeTenant();
  const a1Only = (): TenantCtx => ({ ...a.ctx, workspaceIds: [a.workspaceIds[0]] });

  beforeAll(async () => {
    pg = await startPostgres({ migrate: runMigrations });
    await configureDatabase({ appUrl: pg.appUrl, ownerUrl: pg.ownerUrl });
    await seed(a, 'acme');
    await seed(b, 'bravo');
    // The second workspace of A has no key yet.
    await withTenant(a.ctx, (tx) => tx.insert(redactionKeys).values(keyRow(a, a.workspaceIds[0])));
    await withTenant(b.ctx, (tx) =>
      tx.insert(redactionKeys).values(keyRow(b, b.workspaceIds[0], `${SEALED}b`)),
    );
  });

  afterAll(async () => {
    await closeDatabase();
    await pg?.stop();
  });

  const workspacesSeen = async (ctx: TenantCtx) =>
    (
      await withTenant(ctx, (tx) =>
        tx.select({ ws: redactionKeys.workspaceId }).from(redactionKeys),
      )
    ).map((r) => r.ws);

  it('shows a tenant only the keys of its own workspaces', async () => {
    expect(await workspacesSeen(b.ctx)).toEqual([b.workspaceIds[0]]);
    expect(await workspacesSeen(a1Only())).toEqual([a.workspaceIds[0]]);
    expect(await workspacesSeen(a.ctx)).toEqual([a.workspaceIds[0]]);
  });

  it("refuses a key in another tenant's or an unlisted workspace", async () => {
    expect(
      await failure(
        withTenant(b.ctx, (tx) => tx.insert(redactionKeys).values(keyRow(a, a.workspaceIds[0]))),
      ),
    ).toBe(INSUFFICIENT_PRIVILEGE);
    expect(
      await failure(
        withTenant(a1Only(), (tx) => tx.insert(redactionKeys).values(keyRow(a, a.workspaceIds[1]))),
      ),
    ).toBe(INSUFFICIENT_PRIVILEGE);
  });

  it('never lets the application replace or delete a key', async () => {
    const ws = a.workspaceIds[0];
    expect(
      await failure(
        withTenant(a.ctx, (tx) =>
          tx
            .update(redactionKeys)
            .set({ keyEnc: `${SEALED}x` })
            .where(eq(redactionKeys.workspaceId, ws)),
        ),
      ),
    ).toBe(INSUFFICIENT_PRIVILEGE);
    expect(
      await failure(
        withTenant(a.ctx, (tx) =>
          tx.delete(redactionKeys).where(eq(redactionKeys.workspaceId, ws)),
        ),
      ),
    ).toBe(INSUFFICIENT_PRIVILEGE);
    // One key per workspace: a second insert conflicts (core inserts with on conflict do nothing).
    expect(
      await failure(withTenant(a.ctx, (tx) => tx.insert(redactionKeys).values(keyRow(a, ws)))),
    ).toBe(UNIQUE_VIOLATION);
  });

  it('stores only sealed keys', async () => {
    const fresh = makeTenant();
    await seed(fresh, 'charlie');
    for (const keyEnc of ['plain-key', '{"k":"secret"}', `cv1.${'a'.repeat(5000)}`]) {
      expect(
        await failure(
          withTenant(fresh.ctx, (tx) =>
            tx.insert(redactionKeys).values(keyRow(fresh, fresh.workspaceIds[0], keyEnc)),
          ),
        ),
      ).toBe(CHECK_VIOLATION);
    }
  });
});
