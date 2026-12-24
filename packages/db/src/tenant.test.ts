import { afterEach, describe, expect, it } from 'vitest';
import { closeDatabase, configureDatabase } from './client';
import { InvalidIdError, newId, type OrgId, type UserId, type WorkspaceId } from './ids';
import { type TenantCtx, withTenant } from './tenant';

const actor = { kind: 'user', id: 'usr_test', label: 'Test' };

function ctx(overrides: Partial<TenantCtx> = {}): TenantCtx {
  return { orgId: newId('org'), workspaceIds: [newId('ws')], actor, ...overrides };
}

describe('withTenant input checks (no database needed)', () => {
  afterEach(async () => {
    await closeDatabase();
  });

  it('rejects a context whose IDs are not TypeIDs before touching the database', async () => {
    // An unroutable URL: reaching the database would fail with a different error.
    await configureDatabase({ appUrl: 'postgres://nobody:x@127.0.0.1:1/none' });
    const run = async () => 'ran';
    await expect(withTenant(ctx({ orgId: 'acme' as OrgId }), run)).rejects.toThrow(InvalidIdError);
    await expect(
      withTenant(ctx({ workspaceIds: [`${newId('ws')},${newId('ws')}` as WorkspaceId] }), run),
    ).rejects.toThrow(InvalidIdError);
    await expect(
      withTenant(ctx({ workspaceIds: [newId('org') as unknown as WorkspaceId] }), run),
    ).rejects.toThrow(InvalidIdError);
    await expect(withTenant(ctx({ userId: 'u1' as UserId }), run)).rejects.toThrow(InvalidIdError);
  });

  it('explains how to fix a missing DATABASE_URL', async () => {
    await configureDatabase({});
    const saved = process.env.DATABASE_URL;
    delete process.env.DATABASE_URL;
    try {
      await expect(withTenant(ctx(), async () => 'ran')).rejects.toThrow(/Set DATABASE_URL/);
    } finally {
      if (saved !== undefined) {
        process.env.DATABASE_URL = saved;
      }
    }
  });
});
