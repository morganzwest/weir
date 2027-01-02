// The `knowledge.ingest` worker against the real migrations (SPEC §7.3, FR-51, D-121): it picks
// the organisation's embedding model, opens the key through the resolver, ingests the document
// and writes `knowledge.indexed` as the Indexer on a verifiable ledger; with no usable provider
// it fails the source (or, with fake providers, indexes with the fake embedder); malformed
// payloads are dropped.

import { createHash } from 'node:crypto';
import {
  closeDatabase,
  configureDatabase,
  type KnowledgeSourceId,
  knowledgeChunks,
  knowledgeDocuments,
  knowledgeSources,
  newId,
  type OrgId,
  orgSettings,
  providerCredentials,
  runMigrations,
  schema,
  withTenant,
} from '@weir/db';
import { readDocument } from '@weir/knowledge';
import { verify } from '@weir/ledger';
import { fakeModelAdapter } from '@weir/providers';
import { QUEUE_NAMES } from '@weir/schemas';
import { startPostgres, type TestPostgres } from '@weir/testing';
import { and, eq, sql } from 'drizzle-orm';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { registerKnowledgeWorker } from './knowledge-worker';
import type { ProviderKeyResolver } from './provider-keys';
import { makeTenant, type Tenant } from './test/harness';
import type { WorkerBoss } from './workers';

const { ledgerEntries } = schema;
let pg: TestPostgres;

beforeAll(async () => {
  pg = await startPostgres({ migrate: runMigrations });
  await configureDatabase({ appUrl: pg.appUrl, ownerUrl: pg.ownerUrl });
});

afterAll(async () => {
  await closeDatabase();
  await pg?.stop();
});

type Handler = (
  jobs: { id: string; data: unknown; retryCount: number; signal: AbortSignal }[],
) => Promise<void>;

/** A boss that records the worker's handler instead of polling. */
function capturingBoss(): { boss: WorkerBoss; handler: () => Handler } {
  let captured: Handler | undefined;
  const boss = {
    work: async (name: string, _options: unknown, handler: Handler) => {
      expect(name).toBe(QUEUE_NAMES.knowledgeIngest);
      captured = handler;
      return 'worker';
    },
    createQueue: async () => undefined,
  } as unknown as WorkerBoss;
  return {
    boss,
    handler: () => {
      if (!captured) throw new Error('no worker registered');
      return captured;
    },
  };
}

async function addSource(t: Tenant, text: string) {
  const sourceId = newId('ks');
  const documentId = newId('kdoc');
  const bytes = new TextEncoder().encode(text);
  await withTenant(t.ctx, async (tx) => {
    await tx.insert(knowledgeSources).values({
      id: sourceId,
      orgId: t.orgId,
      workspaceId: t.ws,
      name: 'House rules',
      docCount: 1,
    });
    await tx.insert(knowledgeDocuments).values({
      id: documentId,
      orgId: t.orgId,
      workspaceId: t.ws,
      sourceId,
      externalId: 'House rules.md',
      title: 'House rules',
      checksum: createHash('sha256').update(bytes).digest('hex'),
      mediaType: 'text/markdown',
      sizeBytes: bytes.byteLength,
      content: bytes,
    });
  });
  return { sourceId, documentId };
}

const job = (data: unknown, retryCount = 0) => ({
  id: newId('evt'),
  data,
  retryCount,
  signal: new AbortController().signal,
});

const keys = (connected: Record<string, string>): ProviderKeyResolver => ({
  resolve: async (_orgId: OrgId, provider) =>
    connected[provider]
      ? { provider, apiKey: connected[provider] ?? '', routing: 'eu', endpoint: null }
      : null,
});

async function entries(t: Tenant, sourceId: KnowledgeSourceId) {
  return withTenant(t.ctx, (tx) =>
    tx
      .select({
        type: ledgerEntries.type,
        summary: ledgerEntries.summary,
        actor: ledgerEntries.actor,
        payload: ledgerEntries.payload,
      })
      .from(ledgerEntries)
      .where(
        and(
          eq(ledgerEntries.workspaceId, t.ws),
          sql`${ledgerEntries.subject}->>'id' = ${sourceId}`,
        ),
      ),
  );
}

describe('knowledge.ingest worker', () => {
  it('indexes with the chosen embedding model and writes knowledge.indexed as the Indexer', async () => {
    const t = await makeTenant();
    await withTenant(t.ctx, async (tx) => {
      await tx.insert(providerCredentials).values({
        id: newId('pcr'),
        orgId: t.orgId,
        provider: 'mistral',
        status: 'connected',
        encryptedKey: 'cv1.sealed',
        keyHint: 'mist…1234',
        routing: 'eu',
      });
      await tx
        .insert(orgSettings)
        .values({ orgId: t.orgId, embeddingProvider: 'mistral', embeddingModel: 'mistral-embed' });
    });
    const used: string[] = [];
    const { boss, handler } = capturingBoss();
    await registerKnowledgeWorker(boss, {
      readDocument,
      keys: keys({ mistral: 'mistral-key' }),
      adapters: (provider, options) => {
        used.push(`${provider}:${options.apiKey}`);
        return fakeModelAdapter(provider, { embeddingDimensions: 1024 });
      },
      fakeProviders: false,
      clock: { now: () => new Date('2026-12-05T10:00:00.000Z') },
    });
    const { sourceId, documentId } = await addSource(
      t,
      '# House rules\n\n## House rules §1\nQuiet hours are 22:00 to 08:00.\n\n## House rules §3\nSmoking is not permitted.',
    );
    await handler()([job({ sourceId, documentId, generation: 1 })]);

    expect(used).toEqual(['mistral:mistral-key']);
    const chunks = await withTenant(t.ctx, (tx) =>
      tx
        .select({ title: knowledgeChunks.title, model: knowledgeChunks.embeddingModel })
        .from(knowledgeChunks)
        .where(eq(knowledgeChunks.sourceId, sourceId)),
    );
    expect(chunks.map((c) => c.title).sort()).toEqual(['House rules §1', 'House rules §3']);
    expect(new Set(chunks.map((c) => c.model))).toEqual(new Set(['mistral/mistral-embed']));
    const ledger = await entries(t, sourceId);
    expect(ledger).toHaveLength(1);
    expect(ledger[0]).toMatchObject({
      type: 'knowledge.indexed',
      summary: 'House rules indexed: 2 chunks',
      actor: { kind: 'system', id: 'indexer', label: 'Indexer' },
      payload: { documents: 1, indexed: 1, chunks: 2, embeddingModel: 'mistral/mistral-embed' },
    });
    const verified = await verify(t.ctx, t.ws);
    expect(verified.ok).toBe(true);
  });

  it('indexes for keywords without a usable provider, and with vectors from fakes when allowed', async () => {
    const t = await makeTenant();
    const live = capturingBoss();
    await registerKnowledgeWorker(live.boss, {
      readDocument,
      keys: keys({}),
      adapters: (provider) => fakeModelAdapter(provider),
      fakeProviders: false,
      clock: { now: () => new Date('2026-12-05T10:00:00.000Z') },
    });
    const first = await addSource(t, 'Quiet hours are 22:00 to 08:00.');
    await live.handler()([job({ ...first, generation: 1 })]);
    // D-207: keyword search only, no vectors.
    const [keywordOnly] = await entries(t, first.sourceId);
    expect(keywordOnly).toMatchObject({
      type: 'knowledge.indexed',
      payload: { documents: 1, indexed: 1, embeddingModel: null, embeddingTokens: 0 },
    });

    const fake = capturingBoss();
    await registerKnowledgeWorker(fake.boss, {
      readDocument,
      keys: keys({}),
      adapters: (provider) => fakeModelAdapter(provider),
      fakeProviders: true,
      clock: { now: () => new Date('2026-12-05T10:00:00.000Z') },
    });
    await withTenant(t.ctx, (tx) =>
      tx
        .update(knowledgeSources)
        .set({ name: 'Old rules' })
        .where(eq(knowledgeSources.id, first.sourceId)),
    );
    const second = await addSource(t, 'Smoking is not permitted.');
    await fake.handler()([job({ ...second, generation: 1 })]);
    const [indexed] = await entries(t, second.sourceId);
    expect(indexed).toMatchObject({
      type: 'knowledge.indexed',
      payload: { embeddingModel: 'openai/text-embedding-3-small' },
    });
  });

  it('drops a malformed payload', async () => {
    const { boss, handler } = capturingBoss();
    await registerKnowledgeWorker(boss, {
      readDocument,
      keys: keys({}),
      adapters: (provider) => fakeModelAdapter(provider),
      fakeProviders: true,
      clock: { now: () => new Date() },
    });
    await expect(handler()([job({ sourceId: 'nope' })])).resolves.toBeUndefined();
  });
});
