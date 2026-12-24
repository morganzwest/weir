// contracts, contract_versions and agent_contracts (SPEC §10, FR-30..32, SEC-01, D-115): tenant
// isolation, grants, check constraints, the deferred live-version key, version immutability and
// the name guard. Runs against the real infra/postgres image, roles and migrations.

import { startPostgres, type TestPostgres } from '@weir/testing';
import { eq } from 'drizzle-orm';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { closeDatabase, configureDatabase } from './client';
import { type AgentId, type ContractId, newId, type OrgId, type WorkspaceId } from './ids';
import { runMigrations } from './migrate';
import {
  agentContracts,
  agents,
  apiKeys,
  contracts,
  contractVersions,
  organisations,
  workspaces,
} from './schema';
import { type TenantCtx, withTenant } from './tenant';

const actor = { kind: 'system', id: 'test', label: 'Contract tables test' };
const HASH = 'b'.repeat(64);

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
const FOREIGN_KEY_VIOLATION = '23503';
const UNIQUE_VIOLATION = '23505';
const INTEGRITY_VIOLATION = '23000';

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
    for (const [i, id] of tenant.workspaceIds.entries()) {
      await tx.insert(workspaces).values({ id, orgId: tenant.orgId, name: `Workspace ${i + 1}` });
    }
  });
}

function versionRow(
  tenant: Tenant,
  workspaceId: WorkspaceId,
  contractId: ContractId,
  version: number,
  patch: Partial<typeof contractVersions.$inferInsert> = {},
): typeof contractVersions.$inferInsert {
  return {
    contractId,
    version,
    orgId: tenant.orgId,
    workspaceId,
    title: 'Request early check-in',
    fields: [{ name: 'reservationId', type: 'string', required: true, description: '' }],
    jsonSchema: { type: 'object' },
    schemaHash: HASH,
    note: 'First version',
    ...patch,
  };
}

function contractRow(
  tenant: Tenant,
  workspaceId: WorkspaceId,
  patch: Partial<typeof contracts.$inferInsert> = {},
): typeof contracts.$inferInsert & { id: ContractId } {
  return {
    id: newId('ctr'),
    orgId: tenant.orgId,
    workspaceId,
    name: 'guest.checkin.early_request',
    currentVersion: 1,
    risk: 'medium',
    approvalPolicy: 'None',
    ...patch,
  };
}

/** Inserts a contract with version 1 and one agent grant, as the service does. */
async function contractWithGrant(
  tenant: Tenant,
  workspaceId: WorkspaceId,
): Promise<{ id: ContractId; agentId: AgentId }> {
  const row = contractRow(tenant, workspaceId);
  const agentId = newId('ag');
  await withTenant(tenant.ctx, async (tx) => {
    await tx.insert(contracts).values(row);
    await tx.insert(contractVersions).values(versionRow(tenant, workspaceId, row.id, 1));
    // T3.5: the grantee is an agent of the same workspace (agent_contracts_agent_fk, D-120).
    await tx.insert(agents).values({
      id: agentId,
      orgId: tenant.orgId,
      workspaceId,
      name: 'Guest Experience',
      purpose: 'Front line for guest conversations.',
      provider: 'anthropic',
      model: 'claude-sonnet-5-5',
      systemPrompt: 'You are Guest Experience.',
      temperature: 0.3,
      maxTokens: 2000,
      dailyBudgetPence: 1000,
    });
    await tx.insert(agentContracts).values({
      agentId,
      contractId: row.id,
      orgId: tenant.orgId,
      workspaceId,
    });
  });
  return { id: row.id, agentId };
}

describe('contract tables', () => {
  let pg: TestPostgres;
  const a = makeTenant();
  const b = makeTenant();
  const a1Only = (): TenantCtx => ({ ...a.ctx, workspaceIds: [a.workspaceIds[0]] });
  let aC: { id: ContractId; agentId: AgentId };
  let a2C: { id: ContractId; agentId: AgentId };
  let bC: { id: ContractId; agentId: AgentId };

  beforeAll(async () => {
    pg = await startPostgres({ migrate: runMigrations });
    await configureDatabase({ appUrl: pg.appUrl, ownerUrl: pg.ownerUrl });
    await seed(a, 'acme');
    await seed(b, 'bravo');
    aC = await contractWithGrant(a, a.workspaceIds[0]);
    a2C = await contractWithGrant(a, a.workspaceIds[1]);
    bC = await contractWithGrant(b, b.workspaceIds[0]);
  });

  afterAll(async () => {
    await closeDatabase();
    await pg?.stop();
  });

  it('shows a tenant only the contracts, versions and grants of its own workspaces', async () => {
    const tables = [
      [contracts, contracts.id],
      [contractVersions, contractVersions.contractId],
      [agentContracts, agentContracts.contractId],
    ] as const;
    for (const [table, column] of tables) {
      const seenB = await withTenant(b.ctx, (tx) => tx.select({ id: column }).from(table));
      expect(seenB.map((r) => r.id)).toEqual([bC.id]);
      const seenA1 = await withTenant(a1Only(), (tx) => tx.select({ id: column }).from(table));
      expect(seenA1.map((r) => r.id)).toEqual([aC.id]);
      const seenA = await withTenant(a.ctx, (tx) => tx.select({ id: column }).from(table));
      expect(seenA.map((r) => r.id).sort()).toEqual([aC.id, a2C.id].sort());
    }
  });

  it('refuses writes into another tenant or workspace', async () => {
    expect(
      await failure(
        withTenant(b.ctx, async (tx) => {
          const row = contractRow(a, a.workspaceIds[0], { name: 'x.y' });
          await tx.insert(contracts).values(row);
        }),
      ),
    ).toBe(INSUFFICIENT_PRIVILEGE);
    expect(
      await failure(
        withTenant(a1Only(), (tx) =>
          tx.insert(contracts).values(contractRow(a, a.workspaceIds[1], { name: 'x.y' })),
        ),
      ),
    ).toBe(INSUFFICIENT_PRIVILEGE);
    expect(
      await failure(
        withTenant(b.ctx, (tx) =>
          tx.insert(agentContracts).values({
            agentId: newId('ag'),
            contractId: aC.id,
            orgId: a.orgId,
            workspaceId: a.workspaceIds[0],
          }),
        ),
      ),
    ).toBe(INSUFFICIENT_PRIVILEGE);
    const changed = await withTenant(b.ctx, (tx) =>
      tx
        .update(contracts)
        .set({ status: 'deprecated' })
        .where(eq(contracts.id, aC.id))
        .returning({ id: contracts.id }),
    );
    expect(changed).toEqual([]);
    const revoked = await withTenant(b.ctx, (tx) =>
      tx.delete(agentContracts).where(eq(agentContracts.contractId, aC.id)).returning(),
    );
    expect(revoked).toEqual([]);
  });

  it('keeps versions and grants in the workspace of their contract', async () => {
    expect(
      await failure(
        withTenant(a.ctx, (tx) =>
          tx.insert(contractVersions).values(versionRow(a, a.workspaceIds[1], aC.id, 2)),
        ),
      ),
    ).toBe(FOREIGN_KEY_VIOLATION);
    expect(
      await failure(
        withTenant(a.ctx, (tx) =>
          tx.insert(agentContracts).values({
            agentId: newId('ag'),
            contractId: aC.id,
            orgId: a.orgId,
            workspaceId: a.workspaceIds[1],
          }),
        ),
      ),
    ).toBe(FOREIGN_KEY_VIOLATION);
  });

  it('needs the live version to exist, checked at commit', async () => {
    expect(
      await failure(
        withTenant(a.ctx, (tx) =>
          tx.insert(contracts).values(contractRow(a, a.workspaceIds[0], { name: 'no.version' })),
        ),
      ),
    ).toBe(FOREIGN_KEY_VIOLATION);
    expect(
      await failure(
        withTenant(a.ctx, (tx) =>
          tx.update(contracts).set({ currentVersion: 7 }).where(eq(contracts.id, aC.id)),
        ),
      ),
    ).toBe(FOREIGN_KEY_VIOLATION);
  });

  it('keeps names unique per workspace', async () => {
    expect(
      await failure(
        withTenant(a.ctx, async (tx) => {
          const row = contractRow(a, a.workspaceIds[0]);
          await tx.insert(contracts).values(row);
        }),
      ),
    ).toBe(UNIQUE_VIOLATION);
  });

  it('never lets anyone change or delete a published version', async () => {
    expect(
      await failure(
        withTenant(a.ctx, (tx) =>
          tx
            .update(contractVersions)
            .set({ note: 'Rewritten' })
            .where(eq(contractVersions.contractId, aC.id)),
        ),
      ),
    ).toBe(INSUFFICIENT_PRIVILEGE);
    expect(
      await failure(
        withTenant(a.ctx, (tx) =>
          tx.delete(contractVersions).where(eq(contractVersions.contractId, aC.id)),
        ),
      ),
    ).toBe(INSUFFICIENT_PRIVILEGE);
    await expect(
      pg.psql(
        `update contract_versions set note = 'Rewritten' where contract_id = '${aC.id}'`,
        'postgres',
      ),
    ).rejects.toThrow(/contract versions are immutable/);
    await expect(
      pg.psql(`delete from contract_versions where contract_id = '${aC.id}'`, 'postgres'),
    ).rejects.toThrow(/contract versions are immutable/);
  });

  it('never deletes a contract, renames it or moves it back a version', async () => {
    expect(
      await failure(withTenant(a.ctx, (tx) => tx.delete(contracts).where(eq(contracts.id, aC.id)))),
    ).toBe(INSUFFICIENT_PRIVILEGE);
    for (const patch of [
      { name: 'guest.renamed' },
      { workspaceId: a.workspaceIds[1] },
      { orgId: b.orgId },
      { createdBy: null },
    ]) {
      expect(
        await failure(
          withTenant(a.ctx, (tx) => tx.update(contracts).set(patch).where(eq(contracts.id, aC.id))),
        ),
        JSON.stringify(patch),
      ).toBe(INSUFFICIENT_PRIVILEGE);
    }
    await withTenant(a.ctx, async (tx) => {
      await tx.insert(contractVersions).values(versionRow(a, a.workspaceIds[0], aC.id, 2));
      await tx.update(contracts).set({ currentVersion: 2 }).where(eq(contracts.id, aC.id));
    });
    expect(
      await failure(
        withTenant(a.ctx, (tx) =>
          tx.update(contracts).set({ currentVersion: 1 }).where(eq(contracts.id, aC.id)),
        ),
      ),
    ).toBe(INTEGRITY_VIOLATION);
    await expect(
      pg.psql(`update contracts set name = 'guest.renamed' where id = '${aC.id}'`, 'postgres'),
    ).rejects.toThrow(/immutable/);
  });

  it('enforces the contract and version rules in the database', async () => {
    const ws = a.workspaceIds[0];
    const badContracts: Partial<typeof contracts.$inferInsert>[] = [
      { name: 'NoDots' },
      { name: 'Upper.Case' },
      { currentVersion: 0 },
      { risk: 'extreme' as 'high' },
      { approvalPolicy: '' },
      { status: 'archived' as 'active' },
    ];
    for (const patch of badContracts) {
      const state = await failure(
        withTenant(a.ctx, async (tx) => {
          const row = contractRow(a, ws, { name: 'check.me', ...patch });
          await tx.insert(contracts).values(row);
          await tx.insert(contractVersions).values(versionRow(a, ws, row.id, 1));
        }),
      );
      expect(state, JSON.stringify(patch)).toBe(CHECK_VIOLATION);
    }
    const badVersions: Partial<typeof contractVersions.$inferInsert>[] = [
      { title: '' },
      { fields: [] },
      { fields: {} as unknown[] },
      { jsonSchema: [] as unknown as Record<string, unknown> },
      { schemaHash: 'nope' },
      { note: '' },
      { description: 'x'.repeat(1001) },
    ];
    for (const patch of badVersions) {
      const state = await failure(
        withTenant(a.ctx, (tx) =>
          tx.insert(contractVersions).values(versionRow(a, ws, aC.id, 9, patch)),
        ),
      );
      expect(state, JSON.stringify(patch)).toBe(CHECK_VIOLATION);
    }
  });

  it('lets the application edit an API key contract list but nothing else new', async () => {
    const state = await failure(
      withTenant(a.ctx, (tx) => tx.update(apiKeys).set({ scopes: ['events:write'] })),
    );
    expect(state).toBe(INSUFFICIENT_PRIVILEGE);
    // No key rows exist, so the permitted column update succeeds without touching anything.
    const updated = await withTenant(a.ctx, (tx) =>
      tx
        .update(apiKeys)
        .set({ contractNames: ['x.y'] })
        .returning({ id: apiKeys.id }),
    );
    expect(updated).toEqual([]);
  });
});
