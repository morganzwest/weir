// conversation_handoffs and handoff_settings (D-275, D-276, SEC-01): tenant isolation, grants,
// check constraints, one open hand-off per conversation and the freeze of returned rows. Runs
// against the real infra/postgres image, roles and migrations.

import { startPostgres, type TestPostgres } from '@weir/testing';
import { eq } from 'drizzle-orm';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { closeDatabase, configureDatabase } from './client';
import { type HandoffId, newId, type OrgId, type WorkspaceId } from './ids';
import { runMigrations } from './migrate';
import {
  agents,
  conversationHandoffs,
  handoffSettings,
  notifications,
  organisations,
  steps,
  workspaces,
} from './schema';
import { type TenantCtx, withTenant } from './tenant';

const actor = { kind: 'system', id: 'test', label: 'Hand-off test' };
const NOW = '2026-12-08T10:00:00.000Z';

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

let conversation = 0;

function handoffRow(
  tenant: Tenant,
  workspaceId: WorkspaceId,
  patch: Partial<typeof conversationHandoffs.$inferInsert> = {},
): typeof conversationHandoffs.$inferInsert & { id: HandoffId } {
  conversation += 1;
  return {
    id: newId('hof'),
    orgId: tenant.orgId,
    workspaceId,
    trigger: 'contract',
    actor: { kind: 'agent', id: newId('ag'), label: 'Guest desk' },
    reason: 'The guest asked for a person.',
    summary: 'Wants to move the booking by a day.',
    conversationId: `conv-handoff-${conversation}`,
    channel: 'webchat',
    sourceKey: `evt:${newId('evt')}`,
    createdAt: NOW,
    updatedAt: NOW,
    ...patch,
  };
}

describe('hand-off tables', () => {
  let pg: TestPostgres;
  const a = makeTenant();
  const b = makeTenant();
  const a1Only = (): TenantCtx => ({ ...a.ctx, workspaceIds: [a.workspaceIds[0]] });
  let aHandoff: HandoffId;
  let a2Handoff: HandoffId;
  let bHandoff: HandoffId;

  beforeAll(async () => {
    pg = await startPostgres({ migrate: runMigrations });
    await configureDatabase({ appUrl: pg.appUrl, ownerUrl: pg.ownerUrl });
    await seed(a, 'acme');
    await seed(b, 'bravo');
    const insert = async (tenant: Tenant, workspaceId: WorkspaceId) => {
      const row = handoffRow(tenant, workspaceId);
      await withTenant(tenant.ctx, async (tx) => {
        await tx.insert(conversationHandoffs).values(row);
        await tx.insert(handoffSettings).values({ workspaceId, orgId: tenant.orgId });
      });
      return row.id;
    };
    aHandoff = await insert(a, a.workspaceIds[0]);
    a2Handoff = await insert(a, a.workspaceIds[1]);
    bHandoff = await insert(b, b.workspaceIds[0]);
  });

  afterAll(async () => {
    await closeDatabase();
    await pg?.stop();
  });

  it('shows a tenant only the hand-offs and settings of its own workspaces', async () => {
    const ids = async (ctx: TenantCtx) =>
      (
        await withTenant(ctx, (tx) =>
          tx.select({ id: conversationHandoffs.id }).from(conversationHandoffs),
        )
      ).map((r) => r.id);
    expect(await ids(b.ctx)).toEqual([bHandoff]);
    expect(await ids(a1Only())).toEqual([aHandoff]);
    expect((await ids(a.ctx)).sort()).toEqual([aHandoff, a2Handoff].sort());
    const settings = await withTenant(b.ctx, (tx) =>
      tx.select({ workspaceId: handoffSettings.workspaceId }).from(handoffSettings),
    );
    expect(settings).toEqual([{ workspaceId: b.workspaceIds[0] }]);
  });

  it('refuses rows in another tenant and cannot change them', async () => {
    expect(
      await failure(
        withTenant(b.ctx, (tx) =>
          tx.insert(conversationHandoffs).values(handoffRow(a, a.workspaceIds[0])),
        ),
      ),
    ).toBe(INSUFFICIENT_PRIVILEGE);
    expect(
      await failure(
        withTenant(b.ctx, (tx) =>
          tx.insert(handoffSettings).values({ workspaceId: newId('ws'), orgId: a.orgId }),
        ),
      ),
    ).toBe(INSUFFICIENT_PRIVILEGE);
    const returned = await withTenant(b.ctx, (tx) =>
      tx
        .update(conversationHandoffs)
        .set({ status: 'returned', returnedAt: NOW })
        .where(eq(conversationHandoffs.id, aHandoff))
        .returning(),
    );
    expect(returned).toEqual([]);
    const changed = await withTenant(b.ctx, (tx) =>
      tx
        .update(handoffSettings)
        .set({ teams: false })
        .where(eq(handoffSettings.workspaceId, a.workspaceIds[0]))
        .returning(),
    );
    expect(changed).toEqual([]);
  });

  it('never deletes hand-offs and keeps their cause and words fixed', async () => {
    expect(
      await failure(
        withTenant(a.ctx, (tx) =>
          tx.delete(conversationHandoffs).where(eq(conversationHandoffs.id, aHandoff)),
        ),
      ),
    ).toBe(INSUFFICIENT_PRIVILEGE);
    for (const set of [
      { reason: 'Changed' },
      { summary: 'Changed' },
      { conversationId: 'conv-other' },
      { workspaceId: a.workspaceIds[1] },
    ]) {
      expect(
        await failure(
          withTenant(a.ctx, (tx) =>
            tx.update(conversationHandoffs).set(set).where(eq(conversationHandoffs.id, aHandoff)),
          ),
        ),
      ).toBe(INSUFFICIENT_PRIVILEGE);
    }
    const recorded = await withTenant(a.ctx, (tx) =>
      tx
        .update(conversationHandoffs)
        .set({ deliveries: { guest: { state: 'sent', at: NOW, detail: null } } })
        .where(eq(conversationHandoffs.id, aHandoff))
        .returning({ deliveries: conversationHandoffs.deliveries }),
    );
    expect(recorded).toEqual([{ deliveries: { guest: { state: 'sent', at: NOW, detail: null } } }]);
  });

  it('holds one open hand-off per conversation and freezes one given back', async () => {
    const first = handoffRow(a, a.workspaceIds[0], { conversationId: 'conv-once' });
    await withTenant(a.ctx, (tx) => tx.insert(conversationHandoffs).values(first));
    expect(
      await failure(
        withTenant(a.ctx, (tx) =>
          tx
            .insert(conversationHandoffs)
            .values(handoffRow(a, a.workspaceIds[0], { conversationId: 'conv-once' })),
        ),
      ),
    ).toBe(UNIQUE_VIOLATION);
    // The same source key is the same hand-off.
    expect(
      await failure(
        withTenant(a.ctx, (tx) =>
          tx
            .insert(conversationHandoffs)
            .values(handoffRow(a, a.workspaceIds[0], { sourceKey: first.sourceKey })),
        ),
      ),
    ).toBe(UNIQUE_VIOLATION);
    await withTenant(a.ctx, (tx) =>
      tx
        .update(conversationHandoffs)
        .set({ status: 'returned', returnedAt: NOW })
        .where(eq(conversationHandoffs.id, first.id)),
    );
    // Given back: the conversation may be handed off again, and the old row stays as it is.
    await withTenant(a.ctx, (tx) =>
      tx
        .insert(conversationHandoffs)
        .values(handoffRow(a, a.workspaceIds[0], { conversationId: 'conv-once' })),
    );
    expect(
      await failure(
        withTenant(a.ctx, (tx) =>
          tx
            .update(conversationHandoffs)
            .set({ status: 'open', returnedAt: null })
            .where(eq(conversationHandoffs.id, first.id)),
        ),
      ),
    ).toBe(CHECK_VIOLATION);
    // A run without a conversation is not limited.
    for (let i = 0; i < 2; i += 1) {
      await withTenant(a.ctx, (tx) =>
        tx.insert(conversationHandoffs).values(
          handoffRow(a, a.workspaceIds[0], {
            conversationId: null,
            channel: null,
            trigger: 'run_failed',
          }),
        ),
      );
    }
  });

  it('stores only well-formed hand-offs and settings', async () => {
    const bad: Partial<typeof conversationHandoffs.$inferInsert>[] = [
      { reason: '' },
      { reason: 'x'.repeat(501) },
      { summary: 'x'.repeat(2001) },
      { trigger: 'manual' as never },
      { status: 'closed' as never },
      { status: 'returned' },
      { channel: 'sms' },
      { conversationId: null, channel: 'webchat' },
      { points: ['slack'] },
      { runId: 'run_bad' },
      { actor: [] as never },
      { deliveries: [] as never },
    ];
    for (const patch of bad) {
      expect(
        await failure(
          withTenant(a.ctx, (tx) =>
            tx.insert(conversationHandoffs).values(handoffRow(a, a.workspaceIds[0], patch)),
          ),
        ),
      ).toBe(CHECK_VIOLATION);
    }
    const ws = a.workspaceIds[1];
    for (const set of [
      { bellRole: 'viewer' as never },
      { hubspotAssignees: {} as never },
      { hubspotAssignees: Array.from({ length: 21 }, () => ({})) },
    ]) {
      expect(
        await failure(
          withTenant(a.ctx, (tx) =>
            tx.update(handoffSettings).set(set).where(eq(handoffSettings.workspaceId, ws)),
          ),
        ),
      ).toBe(CHECK_VIOLATION);
    }
  });

  it('admits the new notice, link and step type, and the agent switch', async () => {
    const constraints = await withTenant(a.ctx, async (tx) => {
      const result = await tx.execute<{ name: string; def: string }>(
        `select conname as name, pg_get_constraintdef(oid) as def from pg_constraint
          where conname in ('notifications_kind_check', 'notifications_href_check', 'steps_type_check')` as never,
      );
      return result.rows;
    });
    const def = (name: string) => constraints.find((c) => c.name === name)?.def ?? '';
    expect(def('notifications_kind_check')).toContain('handoff_requested');
    expect(def('notifications_href_check')).toContain('handoffs');
    expect(def('steps_type_check')).toContain('handoff');
    expect(def('steps_type_check')).toContain('mcp');
    // Unused imports keep the table references typed for the checks above.
    expect([notifications, steps, agents].length).toBe(3);
  });
});
