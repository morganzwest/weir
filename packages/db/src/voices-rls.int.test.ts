// agent_voices, agents.voice_id and agent_previews (D-230, D-232, SEC-01, SEC-03): tenant
// isolation, grants, check constraints, the voice foreign key and preview spend. Runs against the
// real infra/postgres image, roles and migrations.

import { startPostgres, type TestPostgres } from '@weir/testing';
import { eq } from 'drizzle-orm';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { agentSpendToday } from './agent-spend';
import { closeDatabase, configureDatabase } from './client';
import {
  type AgentId,
  type AgentPreviewId,
  newId,
  type OrgId,
  type VoiceId,
  type WorkspaceId,
} from './ids';
import { runMigrations } from './migrate';
import { agentPreviews, agents, agentVoices, organisations, workspaces } from './schema';
import { type TenantCtx, withTenant } from './tenant';

const actor = { kind: 'system', id: 'test', label: 'Voices test' };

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

let counter = 0;

function voiceRow(
  tenant: Tenant,
  workspaceId: WorkspaceId,
  patch: Partial<typeof agentVoices.$inferInsert> = {},
): typeof agentVoices.$inferInsert & { id: VoiceId } {
  counter += 1;
  return {
    id: newId('voice'),
    orgId: tenant.orgId,
    workspaceId,
    name: `Warm welcome ${counter}`,
    style: { tone: 'warm', length: 'short' },
    ...patch,
  };
}

function agentRow(
  tenant: Tenant,
  workspaceId: WorkspaceId,
  patch: Partial<typeof agents.$inferInsert> = {},
): typeof agents.$inferInsert & { id: AgentId } {
  counter += 1;
  return {
    id: newId('ag'),
    orgId: tenant.orgId,
    workspaceId,
    name: `Guest Experience ${counter}`,
    purpose: 'Front line for guest conversations.',
    provider: 'anthropic',
    model: 'claude-sonnet-5-5',
    systemPrompt: 'You are Guest Experience.',
    temperature: 0.3,
    maxTokens: 2000,
    dailyBudgetPence: 4000,
    ...patch,
  };
}

function previewRow(
  tenant: Tenant,
  workspaceId: WorkspaceId,
  agentId: AgentId,
  patch: Partial<typeof agentPreviews.$inferInsert> = {},
): typeof agentPreviews.$inferInsert & { id: AgentPreviewId } {
  return {
    id: newId('prv'),
    orgId: tenant.orgId,
    workspaceId,
    agentId,
    provider: 'anthropic',
    model: 'claude-sonnet-5-5',
    tokensIn: 900,
    tokensOut: 120,
    costMicroPence: 250_000,
    ...patch,
  };
}

describe('voice and preview tables', () => {
  let pg: TestPostgres;
  const a = makeTenant();
  const b = makeTenant();
  const a1Only = (): TenantCtx => ({ ...a.ctx, workspaceIds: [a.workspaceIds[0]] });
  let aVoice: VoiceId;
  let a2Voice: VoiceId;
  let bVoice: VoiceId;
  let aAgent: AgentId;
  let bAgent: AgentId;
  let aPreview: AgentPreviewId;
  let bPreview: AgentPreviewId;

  beforeAll(async () => {
    pg = await startPostgres({ migrate: runMigrations });
    await configureDatabase({ appUrl: pg.appUrl, ownerUrl: pg.ownerUrl });
    await seed(a, 'acme');
    await seed(b, 'bravo');
    const insert = async (tenant: Tenant, workspaceId: WorkspaceId) => {
      const voice = voiceRow(tenant, workspaceId);
      const agent = agentRow(tenant, workspaceId, { voiceId: voice.id });
      const preview = previewRow(tenant, workspaceId, agent.id);
      await withTenant(tenant.ctx, async (tx) => {
        await tx.insert(agentVoices).values(voice);
        await tx.insert(agents).values(agent);
        await tx.insert(agentPreviews).values(preview);
      });
      return [voice.id, agent.id, preview.id] as const;
    };
    [aVoice, aAgent, aPreview] = await insert(a, a.workspaceIds[0]);
    [a2Voice] = await insert(a, a.workspaceIds[1]);
    [bVoice, bAgent, bPreview] = await insert(b, b.workspaceIds[0]);
  });

  afterAll(async () => {
    await closeDatabase();
    await pg?.stop();
  });

  it('shows a tenant only the voices and previews of its own workspaces', async () => {
    const voiceIds = async (ctx: TenantCtx) =>
      (await withTenant(ctx, (tx) => tx.select({ id: agentVoices.id }).from(agentVoices))).map(
        (r) => r.id,
      );
    expect(await voiceIds(b.ctx)).toEqual([bVoice]);
    expect(await voiceIds(a1Only())).toEqual([aVoice]);
    expect((await voiceIds(a.ctx)).sort()).toEqual([aVoice, a2Voice].sort());
    const previewIds = async (ctx: TenantCtx) =>
      (await withTenant(ctx, (tx) => tx.select({ id: agentPreviews.id }).from(agentPreviews))).map(
        (r) => r.id,
      );
    expect(await previewIds(b.ctx)).toEqual([bPreview]);
    expect(await previewIds(a1Only())).toEqual([aPreview]);
  });

  it('refuses rows in another tenant and cannot change or delete them', async () => {
    expect(
      await failure(
        withTenant(b.ctx, (tx) => tx.insert(agentVoices).values(voiceRow(a, a.workspaceIds[0]))),
      ),
    ).toBe(INSUFFICIENT_PRIVILEGE);
    expect(
      await failure(
        withTenant(b.ctx, (tx) =>
          tx.insert(agentPreviews).values(previewRow(a, a.workspaceIds[0], aAgent)),
        ),
      ),
    ).toBe(INSUFFICIENT_PRIVILEGE);
    const renamed = await withTenant(b.ctx, (tx) =>
      tx
        .update(agentVoices)
        .set({ name: 'Taken over' })
        .where(eq(agentVoices.id, aVoice))
        .returning(),
    );
    expect(renamed).toEqual([]);
    const deleted = await withTenant(b.ctx, (tx) =>
      tx.delete(agentVoices).where(eq(agentVoices.id, aVoice)).returning(),
    );
    expect(deleted).toEqual([]);
  });

  it('lets the application change a voice’s name and style, never its tenant or creator', async () => {
    const updated = await withTenant(a.ctx, (tx) =>
      tx
        .update(agentVoices)
        .set({ name: 'Warm and brief', style: { tone: 'warm', emoji: 'sparingly' } })
        .where(eq(agentVoices.id, aVoice))
        .returning({ name: agentVoices.name }),
    );
    expect(updated).toEqual([{ name: 'Warm and brief' }]);
    for (const set of [
      { workspaceId: a.workspaceIds[1] },
      { orgId: b.orgId },
      { createdBy: null },
    ] as Partial<typeof agentVoices.$inferInsert>[]) {
      expect(
        await failure(
          withTenant(a.ctx, (tx) =>
            tx.update(agentVoices).set(set).where(eq(agentVoices.id, aVoice)),
          ),
        ),
      ).toBe(INSUFFICIENT_PRIVILEGE);
    }
  });

  it('never changes or deletes a preview’s usage', async () => {
    expect(
      await failure(
        withTenant(a.ctx, (tx) =>
          tx.update(agentPreviews).set({ costMicroPence: 0 }).where(eq(agentPreviews.id, aPreview)),
        ),
      ),
    ).toBe(INSUFFICIENT_PRIVILEGE);
    expect(
      await failure(
        withTenant(a.ctx, (tx) => tx.delete(agentPreviews).where(eq(agentPreviews.id, aPreview))),
      ),
    ).toBe(INSUFFICIENT_PRIVILEGE);
  });

  it('names voices once per workspace, ignoring case', async () => {
    await withTenant(a.ctx, (tx) =>
      tx.insert(agentVoices).values(voiceRow(a, a.workspaceIds[0], { name: 'Concierge' })),
    );
    expect(
      await failure(
        withTenant(a.ctx, (tx) =>
          tx.insert(agentVoices).values(voiceRow(a, a.workspaceIds[0], { name: 'CONCIERGE' })),
        ),
      ),
    ).toBe(UNIQUE_VIOLATION);
    await withTenant(a.ctx, (tx) =>
      tx.insert(agentVoices).values(voiceRow(a, a.workspaceIds[1], { name: 'Concierge' })),
    );
  });

  it('stores only well-formed voices and previews', async () => {
    const badVoices: Partial<typeof agentVoices.$inferInsert>[] = [
      { name: 'ab' },
      { name: 'x'.repeat(61) },
      { style: ['warm'] as never },
      { id: newId('ag') as never },
    ];
    for (const patch of badVoices) {
      expect(
        await failure(
          withTenant(a.ctx, (tx) =>
            tx.insert(agentVoices).values(voiceRow(a, a.workspaceIds[0], patch)),
          ),
        ),
      ).toBe(CHECK_VIOLATION);
    }
    const badPreviews: Partial<typeof agentPreviews.$inferInsert>[] = [
      { tokensIn: -1 },
      { costMicroPence: -5 },
      { provider: 'cohere' },
      { model: '' },
    ];
    for (const patch of badPreviews) {
      expect(
        await failure(
          withTenant(a.ctx, (tx) =>
            tx.insert(agentPreviews).values(previewRow(a, a.workspaceIds[0], aAgent, patch)),
          ),
        ),
      ).toBe(CHECK_VIOLATION);
    }
  });

  it('points an agent only at a voice of its own workspace and keeps a voice in use', async () => {
    // A voice of the tenant's other workspace.
    expect(
      await failure(
        withTenant(a.ctx, (tx) =>
          tx.update(agents).set({ voiceId: a2Voice }).where(eq(agents.id, aAgent)),
        ),
      ),
    ).toBe(FOREIGN_KEY_VIOLATION);
    // Another tenant's agent cannot be pointed at anything.
    const moved = await withTenant(a.ctx, (tx) =>
      tx.update(agents).set({ voiceId: aVoice }).where(eq(agents.id, bAgent)).returning(),
    );
    expect(moved).toEqual([]);
    // A voice in use is never deleted; once the agent has its own style, it can be.
    expect(
      await failure(
        withTenant(a.ctx, (tx) => tx.delete(agentVoices).where(eq(agentVoices.id, aVoice))),
      ),
    ).toBe(FOREIGN_KEY_VIOLATION);
    await withTenant(a.ctx, async (tx) => {
      await tx
        .update(agents)
        .set({ voiceId: null, replyStyle: { tone: 'warm' } })
        .where(eq(agents.id, aAgent));
      await tx.delete(agentVoices).where(eq(agentVoices.id, aVoice));
    });
    const [agent] = await withTenant(a.ctx, (tx) =>
      tx.select({ voiceId: agents.voiceId }).from(agents).where(eq(agents.id, aAgent)),
    );
    expect(agent?.voiceId).toBeNull();
    // B's voice is untouched.
    const seen = await withTenant(b.ctx, (tx) =>
      tx.select({ id: agentVoices.id }).from(agentVoices).where(eq(agentVoices.id, bVoice)),
    );
    expect(seen).toEqual([{ id: bVoice }]);
  });

  it('counts previews in the agent’s spend today', async () => {
    const spend = await withTenant(b.ctx, (tx) =>
      agentSpendToday(tx, {
        orgId: b.orgId,
        workspaceId: b.workspaceIds[0],
        agentIds: [bAgent],
        now: new Date(),
      }),
    );
    expect(spend.get(bAgent)).toEqual({ spentMicroPence: 250_000, turns: 0, steps: 0 });
  });
});
