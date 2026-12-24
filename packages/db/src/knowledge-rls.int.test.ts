// knowledge_sources, knowledge_documents and knowledge_chunks (SPEC §10, FR-50..54, SEC-01, D-12,
// D-121): tenant isolation, grants, check constraints, the generated full-text vector, the
// agent_knowledge source key, the cascade from documents to chunks and the worker's tenant lookup.
// Runs against the real infra/postgres image, roles and migrations.

import { createHash } from 'node:crypto';
import { startPostgres, type TestPostgres } from '@weir/testing';
import { eq, sql } from 'drizzle-orm';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { closeDatabase, configureDatabase } from './client';
import {
  type KnowledgeDocumentId,
  type KnowledgeSourceId,
  newId,
  type OrgId,
  type WorkspaceId,
} from './ids';
import { knowledgeSourceTenant } from './knowledge-tenant';
import { runMigrations } from './migrate';
import {
  agentKnowledge,
  agents,
  knowledgeChunks,
  knowledgeDocuments,
  knowledgeSources,
  organisations,
  orgSettings,
  workspaces,
} from './schema';
import { type TenantCtx, withTenant } from './tenant';

const actor = { kind: 'system', id: 'test', label: 'Knowledge tables test' };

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

const vector = (dimensions: number, at = 0) =>
  Array.from({ length: 1536 }, (_, i) => (i === at && i < dimensions ? 1 : 0));

interface Indexed {
  sourceId: KnowledgeSourceId;
  documentId: KnowledgeDocumentId;
}

/** A source with one document and one chunk, as the service and the worker write them. */
async function indexedSource(tenant: Tenant, workspaceId: WorkspaceId, name: string) {
  const sourceId = newId('ks');
  const documentId = newId('kdoc');
  const content = new TextEncoder().encode(`# ${name}\n\nStandard check-in is from 15:00.`);
  await withTenant(tenant.ctx, async (tx) => {
    await tx
      .insert(knowledgeSources)
      .values({ id: sourceId, orgId: tenant.orgId, workspaceId, name });
    await tx.insert(knowledgeDocuments).values({
      id: documentId,
      orgId: tenant.orgId,
      workspaceId,
      sourceId,
      externalId: `${name}.md`,
      title: name,
      checksum: createHash('sha256').update(content).digest('hex'),
      mediaType: 'text/markdown',
      sizeBytes: content.byteLength,
      content,
    });
    await tx.insert(knowledgeChunks).values({
      id: newId('chk'),
      orgId: tenant.orgId,
      workspaceId,
      sourceId,
      documentId,
      ordinal: 0,
      title: 'Check-in policy §2.1',
      text: 'Standard check-in is from 15:00. Early check-in is free when the apartment is ready.',
      tokens: 20,
      embedding: vector(1536),
      embeddingModel: 'openai/text-embedding-3-small',
      embeddingDimensions: 1536,
    });
  });
  return { sourceId, documentId } satisfies Indexed;
}

describe('knowledge tables', () => {
  let pg: TestPostgres;
  const a = makeTenant();
  const b = makeTenant();
  const a1Only = (): TenantCtx => ({ ...a.ctx, workspaceIds: [a.workspaceIds[0]] });
  let aS: Indexed;
  let a2S: Indexed;
  let bS: Indexed;

  beforeAll(async () => {
    pg = await startPostgres({ migrate: runMigrations });
    await configureDatabase({ appUrl: pg.appUrl, ownerUrl: pg.ownerUrl });
    await seed(a, 'acme');
    await seed(b, 'bravo');
    aS = await indexedSource(a, a.workspaceIds[0], 'Check-in policy');
    a2S = await indexedSource(a, a.workspaceIds[1], 'Check-in policy');
    bS = await indexedSource(b, b.workspaceIds[0], 'House rules');
  });

  afterAll(async () => {
    await closeDatabase();
    await pg?.stop();
  });

  it('shows a tenant only the sources, documents and chunks of its own workspaces', async () => {
    const tables = [
      [knowledgeSources, knowledgeSources.id],
      [knowledgeDocuments, knowledgeDocuments.sourceId],
      [knowledgeChunks, knowledgeChunks.sourceId],
    ] as const;
    for (const [table, column] of tables) {
      const seenB = await withTenant(b.ctx, (tx) => tx.select({ id: column }).from(table));
      expect(seenB.map((r) => r.id)).toEqual([bS.sourceId]);
      const seenA1 = await withTenant(a1Only(), (tx) => tx.select({ id: column }).from(table));
      expect(seenA1.map((r) => r.id)).toEqual([aS.sourceId]);
      const seenA = await withTenant(a.ctx, (tx) => tx.select({ id: column }).from(table));
      expect(seenA.map((r) => r.id).sort()).toEqual([aS.sourceId, a2S.sourceId].sort());
    }
  });

  it('refuses writes into another tenant or workspace and hides rows from updates and deletes', async () => {
    expect(
      await failure(
        withTenant(b.ctx, (tx) =>
          tx.insert(knowledgeSources).values({
            id: newId('ks'),
            orgId: a.orgId,
            workspaceId: a.workspaceIds[0],
            name: 'Intruder',
          }),
        ),
      ),
    ).toBe(INSUFFICIENT_PRIVILEGE);
    expect(
      await failure(
        withTenant(a1Only(), (tx) =>
          tx.insert(knowledgeSources).values({
            id: newId('ks'),
            orgId: a.orgId,
            workspaceId: a.workspaceIds[1],
            name: 'Other workspace',
          }),
        ),
      ),
    ).toBe(INSUFFICIENT_PRIVILEGE);
    const changed = await withTenant(b.ctx, (tx) =>
      tx
        .update(knowledgeSources)
        .set({ status: 'failed' })
        .where(eq(knowledgeSources.id, aS.sourceId))
        .returning({ id: knowledgeSources.id }),
    );
    expect(changed).toEqual([]);
    const deleted = await withTenant(b.ctx, (tx) =>
      tx
        .delete(knowledgeChunks)
        .where(eq(knowledgeChunks.sourceId, aS.sourceId))
        .returning({ id: knowledgeChunks.id }),
    );
    expect(deleted).toEqual([]);
    const docs = await withTenant(b.ctx, (tx) =>
      tx
        .delete(knowledgeDocuments)
        .where(eq(knowledgeDocuments.sourceId, aS.sourceId))
        .returning({ id: knowledgeDocuments.id }),
    );
    expect(docs).toEqual([]);
  });

  it('keeps documents and chunks in the workspace of their source', async () => {
    expect(
      await failure(
        withTenant(a.ctx, (tx) =>
          tx.insert(knowledgeChunks).values({
            id: newId('chk'),
            orgId: a.orgId,
            workspaceId: a.workspaceIds[1],
            sourceId: aS.sourceId,
            documentId: aS.documentId,
            ordinal: 9,
            title: 'Moved',
            text: 'Moved',
            tokens: 1,
            embedding: vector(1536),
            embeddingModel: 'openai/text-embedding-3-small',
            embeddingDimensions: 1536,
          }),
        ),
      ),
    ).toBe(FOREIGN_KEY_VIOLATION);
  });

  it('allows only the granted columns and statements to the app role', async () => {
    expect(
      await failure(
        withTenant(a.ctx, (tx) =>
          tx
            .update(knowledgeSources)
            .set({ workspaceId: a.workspaceIds[1] })
            .where(eq(knowledgeSources.id, aS.sourceId)),
        ),
      ),
    ).toBe(INSUFFICIENT_PRIVILEGE);
    expect(
      await failure(
        withTenant(a.ctx, (tx) =>
          tx.delete(knowledgeSources).where(eq(knowledgeSources.id, aS.sourceId)),
        ),
      ),
    ).toBe(INSUFFICIENT_PRIVILEGE);
    expect(
      await failure(
        withTenant(a.ctx, (tx) =>
          tx
            .update(knowledgeChunks)
            .set({ text: 'Rewritten' })
            .where(eq(knowledgeChunks.sourceId, aS.sourceId)),
        ),
      ),
    ).toBe(INSUFFICIENT_PRIVILEGE);
    expect(
      await failure(
        withTenant(a.ctx, (tx) =>
          tx
            .update(knowledgeDocuments)
            .set({ content: new Uint8Array([1]) })
            .where(eq(knowledgeDocuments.id, aS.documentId)),
        ),
      ),
    ).toBe(INSUFFICIENT_PRIVILEGE);
  });

  it('enforces names, statuses, sizes, error codes and embedding shapes', async () => {
    const source = (patch: Partial<typeof knowledgeSources.$inferInsert>) =>
      withTenant(a.ctx, (tx) =>
        tx.insert(knowledgeSources).values({
          id: newId('ks'),
          orgId: a.orgId,
          workspaceId: a.workspaceIds[0],
          name: `Source ${Math.random()}`,
          ...patch,
        }),
      );
    expect(await failure(source({ name: '' }))).toBe(CHECK_VIOLATION);
    expect(await failure(source({ status: 'done' }))).toBe(CHECK_VIOLATION);
    expect(await failure(source({ progress: 101 }))).toBe(CHECK_VIOLATION);
    expect(await failure(source({ kind: 'plugin' }))).toBe(CHECK_VIOLATION);
    expect(await failure(source({ embeddingModel: 'anthropic/x', embeddingDimensions: 10 }))).toBe(
      CHECK_VIOLATION,
    );
    // Names are unique per workspace among sources that are not removed, ignoring case.
    expect(await failure(source({ name: 'CHECK-IN POLICY' }))).toBe(UNIQUE_VIOLATION);

    const doc = (patch: Partial<typeof knowledgeDocuments.$inferInsert>) =>
      withTenant(a.ctx, (tx) =>
        tx.insert(knowledgeDocuments).values({
          id: newId('kdoc'),
          orgId: a.orgId,
          workspaceId: a.workspaceIds[0],
          sourceId: aS.sourceId,
          externalId: 'x.txt',
          title: 'x',
          checksum: 'c'.repeat(64),
          mediaType: 'text/plain',
          sizeBytes: 3,
          content: new Uint8Array([1, 2, 3]),
          ...patch,
        }),
      );
    expect(await failure(doc({ sizeBytes: 4 }))).toBe(CHECK_VIOLATION);
    expect(await failure(doc({ mediaType: 'application/zip' }))).toBe(CHECK_VIOLATION);
    expect(await failure(doc({ status: 'failed' }))).toBe(CHECK_VIOLATION);
    expect(await failure(doc({ status: 'failed', error: 'kaboom' }))).toBe(CHECK_VIOLATION);
    expect(await failure(doc({ checksum: 'not-a-hash' }))).toBe(CHECK_VIOLATION);
  });

  it('generates the full-text vector from title and text', async () => {
    const rows = await withTenant(a1Only(), (tx) =>
      tx
        .select({ id: knowledgeChunks.id })
        .from(knowledgeChunks)
        .where(sql`${knowledgeChunks.tsv} @@ plainto_tsquery('english', 'apartments ready')`),
    );
    expect(rows).toHaveLength(1);
  });

  it('binds agent_knowledge to a source of the same workspace', async () => {
    const agentId = newId('ag');
    await withTenant(a.ctx, async (tx) => {
      await tx.insert(agents).values({
        id: agentId,
        orgId: a.orgId,
        workspaceId: a.workspaceIds[0],
        name: 'Guest Experience',
        purpose: 'Front line for guest conversations.',
        provider: 'anthropic',
        model: 'claude-sonnet-5-5',
        systemPrompt: 'You are Guest Experience.',
        temperature: 0.3,
        maxTokens: 2000,
        dailyBudgetPence: 1000,
      });
      await tx.insert(agentKnowledge).values({
        agentId,
        sourceId: aS.sourceId,
        orgId: a.orgId,
        workspaceId: a.workspaceIds[0],
      });
    });
    expect(
      await failure(
        withTenant(a.ctx, (tx) =>
          tx.insert(agentKnowledge).values({
            agentId,
            sourceId: newId('ks'),
            orgId: a.orgId,
            workspaceId: a.workspaceIds[0],
          }),
        ),
      ),
    ).toBe(FOREIGN_KEY_VIOLATION);
  });

  it('deletes a document with its chunks (removal hard-deletes content, D-12)', async () => {
    const extra = await indexedSource(b, b.workspaceIds[1], 'Removable');
    await withTenant(b.ctx, (tx) =>
      tx.delete(knowledgeDocuments).where(eq(knowledgeDocuments.sourceId, extra.sourceId)),
    );
    const left = await withTenant(b.ctx, (tx) =>
      tx
        .select({ id: knowledgeChunks.id })
        .from(knowledgeChunks)
        .where(eq(knowledgeChunks.sourceId, extra.sourceId)),
    );
    expect(left).toEqual([]);
  });

  it('stores the organisation embedding model as a pair', async () => {
    expect(
      await failure(
        withTenant(a.ctx, (tx) =>
          tx.insert(orgSettings).values({ orgId: a.orgId, embeddingProvider: 'openai' }),
        ),
      ),
    ).toBe(CHECK_VIOLATION);
    await withTenant(a.ctx, (tx) =>
      tx.insert(orgSettings).values({
        orgId: a.orgId,
        embeddingProvider: 'mistral',
        embeddingModel: 'mistral-embed',
      }),
    );
  });

  it('tells the worker the tenant of one source by exact ID, and nothing else', async () => {
    expect(await knowledgeSourceTenant(aS.sourceId)).toEqual({
      orgId: a.orgId,
      workspaceId: a.workspaceIds[0],
    });
    expect(await knowledgeSourceTenant(newId('ks'))).toBeNull();
    expect(await knowledgeSourceTenant("ks_' or true --")).toBeNull();
  });
});
