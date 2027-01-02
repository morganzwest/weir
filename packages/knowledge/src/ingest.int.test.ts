// Ingesting the NQG fixtures (BUILD_PLAN T3.6, SPEC FR-51, D-121) against the real migrations and
// roles with the deterministic fake embedder: every format is extracted, chunked on headings and
// stored with padded vectors and the full-text vector; progress moves and notifies; the pass
// settles the source once; failures are fixed codes; stale and repeated jobs do nothing.

import { createHash } from 'node:crypto';
import { readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import {
  closeDatabase,
  configureDatabase,
  createNotificationListener,
  type KnowledgeDocumentId,
  type KnowledgeSourceId,
  knowledgeChunks,
  knowledgeDocuments,
  knowledgeSources,
  newId,
  type OrgId,
  organisations,
  runMigrations,
  type TenantCtx,
  type WorkspaceId,
  withTenant,
  workspaces,
} from '@weir/db';
import { fakeModelAdapter, ModelProviderError } from '@weir/providers';
import {
  detectUploadType,
  documentTitle,
  EMBEDDING_MODELS,
  type KnowledgeIngestJob,
  workspaceChannel,
} from '@weir/schemas';
import { startPostgres, type TestPostgres } from '@weir/testing';
import { asc, eq, sql } from 'drizzle-orm';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { adapterEmbedder, type Embedder } from './embed';
import { ExtractionError } from './extract';
import { type IngestDeps, ingestDocument, type SourceSettled } from './ingest';
import { readDocument } from './read';

const FIXTURES = join(import.meta.dirname, '..', 'fixtures', 'nqg');
const NOW = '2026-12-05T10:00:00.000Z';
const actor = { kind: 'system', id: 'test', label: 'Ingest test' };

const openai = (dimensions = 1536) =>
  adapterEmbedder(fakeModelAdapter('openai'), {
    provider: 'openai',
    model: EMBEDDING_MODELS.openai[0]?.model ?? 'text-embedding-3-small',
    dimensions,
    automatic: true,
  });
const mistral = () =>
  adapterEmbedder(fakeModelAdapter('mistral', { embeddingDimensions: 1024 }), {
    provider: 'mistral',
    model: 'mistral-embed',
    dimensions: 1024,
    automatic: false,
  });

interface Tenant {
  orgId: OrgId;
  workspaceId: WorkspaceId;
  ctx: TenantCtx;
}

async function makeTenant(name: string): Promise<Tenant> {
  const orgId = newId('org');
  const workspaceId = newId('ws');
  const ctx = { orgId, workspaceIds: [workspaceId], actor };
  await withTenant(ctx, async (tx) => {
    await tx.insert(organisations).values({ id: orgId, name, slug: `${name}-${orgId}` });
    await tx.insert(workspaces).values({ id: workspaceId, orgId, name: 'Production' });
  });
  return { orgId, workspaceId, ctx };
}

/** A source with files, as the knowledge service stores an upload (T3.6 core service). */
async function addSource(
  tenant: Tenant,
  name: string,
  files: { fileName: string; bytes: Uint8Array }[],
): Promise<{ sourceId: KnowledgeSourceId; jobs: KnowledgeIngestJob[] }> {
  const sourceId = newId('ks');
  const jobs: KnowledgeIngestJob[] = [];
  await withTenant(tenant.ctx, async (tx) => {
    await tx.insert(knowledgeSources).values({
      id: sourceId,
      orgId: tenant.orgId,
      workspaceId: tenant.workspaceId,
      name,
      docCount: files.length,
    });
    for (const file of files) {
      const detected = detectUploadType(file.fileName, file.bytes);
      if (!detected.ok) throw new Error(`fixture ${file.fileName}: ${detected.reason}`);
      const id = newId('kdoc');
      await tx.insert(knowledgeDocuments).values({
        id,
        orgId: tenant.orgId,
        workspaceId: tenant.workspaceId,
        sourceId,
        externalId: file.fileName,
        title: documentTitle(file.fileName),
        checksum: createHash('sha256').update(file.bytes).digest('hex'),
        mediaType: detected.mediaType,
        sizeBytes: file.bytes.byteLength,
        content: file.bytes,
      });
      jobs.push({ sourceId, documentId: id, generation: 1 });
    }
  });
  return { sourceId, jobs };
}

const fixtureFiles = () =>
  readdirSync(FIXTURES)
    .sort()
    .map((fileName) => ({
      fileName,
      bytes: new Uint8Array(readFileSync(join(FIXTURES, fileName))),
    }));

function deps(embedder: Embedder | null, settled: SourceSettled[] = []): IngestDeps {
  return {
    readDocument,
    embedderFor: async () => embedder,
    onSettled: async (_tx, tenant, result) => {
      expect(tenant.actor).toEqual({ kind: 'system', id: 'indexer', label: 'Indexer' });
      settled.push(result);
    },
    now: () => NOW,
  };
}

const attempt = (lastAttempt = false) => ({ lastAttempt, signal: new AbortController().signal });

describe('ingestDocument with the NQG fixtures', () => {
  let pg: TestPostgres;
  let tenant: Tenant;

  beforeAll(async () => {
    pg = await startPostgres({ migrate: runMigrations });
    await configureDatabase({ appUrl: pg.appUrl, ownerUrl: pg.ownerUrl });
    tenant = await makeTenant('arvel');
  });

  afterAll(async () => {
    await closeDatabase();
    await pg?.stop();
  });

  it('indexes every fixture format, chunked on headings, and settles the source once', async () => {
    const files = fixtureFiles();
    expect(files.map((f) => f.fileName.split('.').pop()).sort()).toEqual(
      ['docx', 'html', 'md', 'md', 'md', 'pdf', 'txt'].sort(),
    );
    const { sourceId, jobs } = await addSource(tenant, 'NQG policies', files);
    const settled: SourceSettled[] = [];

    const wakeUps: string[] = [];
    const listener = createNotificationListener({
      url: pg.appUrl,
      onNotification: (_channel, payload) => wakeUps.push(payload),
    });
    await listener.listen(workspaceChannel(tenant.workspaceId));

    for (const job of jobs) {
      const outcome = await ingestDocument(job, deps(openai(), settled), attempt());
      expect(outcome.kind).toBe('indexed');
    }
    // Notifications arrive after their commits; give the last one a moment.
    for (let i = 0; i < 50 && !wakeUps.length; i++) await new Promise((r) => setTimeout(r, 20));
    await new Promise((r) => setTimeout(r, 100));
    await listener.close();

    expect(settled).toHaveLength(1);
    expect(settled[0]).toMatchObject({
      sourceId,
      name: 'NQG policies',
      status: 'indexed',
      documents: 7,
      indexed: 7,
      failed: [],
      embeddingModel: 'openai/text-embedding-3-small',
    });
    const chunks = await withTenant(tenant.ctx, (tx) =>
      tx
        .select({
          title: knowledgeChunks.title,
          text: knowledgeChunks.text,
          dims: knowledgeChunks.embeddingDimensions,
          documentId: knowledgeChunks.documentId,
        })
        .from(knowledgeChunks)
        .where(eq(knowledgeChunks.sourceId, sourceId))
        .orderBy(asc(knowledgeChunks.title)),
    );
    expect(settled[0]?.chunks).toBe(chunks.length);
    const titles = chunks.map((c) => c.title);
    // One chunk per clause, titled by the clause heading, from every format.
    for (const title of [
      'Check-in policy §2.1', // md
      'Check-out policy §3.1', // md
      'Wi-Fi §4', // md
      'Getting around §2 Airports', // html
      'Maintenance SLA §1', // txt
      'House rules §3', // pdf
      'Refund policy §4', // docx
    ]) {
      expect(titles).toContain(title);
    }
    const clause = chunks.find((c) => c.title === 'Check-in policy §2.2');
    expect(clause?.text).toBe(
      'Check-in between 08:00 and 12:00 carries a £25 fee and is subject to housekeeping confirming the apartment is ready.',
    );
    expect(chunks.find((c) => c.title === 'House rules §3')?.text).toContain('£150 cleaning fee');
    expect(chunks.every((c) => c.dims === 1536)).toBe(true);
    expect(chunks.some((c) => c.text.includes('never be indexed'))).toBe(false);

    const [source] = await withTenant(tenant.ctx, (tx) =>
      tx.select().from(knowledgeSources).where(eq(knowledgeSources.id, sourceId)),
    );
    expect(source).toMatchObject({
      status: 'indexed',
      progress: 100,
      docCount: 7,
      chunkCount: chunks.length,
      embeddingModel: 'openai/text-embedding-3-small',
      embeddingDimensions: 1536,
      lastSyncedAt: NOW,
    });
    const docs = await withTenant(tenant.ctx, (tx) =>
      tx
        .select({
          status: knowledgeDocuments.status,
          chunkCount: knowledgeDocuments.chunkCount,
          tokens: knowledgeDocuments.embeddingTokens,
        })
        .from(knowledgeDocuments)
        .where(eq(knowledgeDocuments.sourceId, sourceId)),
    );
    expect(docs.every((d) => d.status === 'indexed' && d.chunkCount > 0 && d.tokens > 0)).toBe(
      true,
    );

    // Full-text search finds the clause (T3.7 builds retrieval on this).
    const hits = await withTenant(tenant.ctx, (tx) =>
      tx
        .select({ title: knowledgeChunks.title })
        .from(knowledgeChunks)
        .where(
          sql`${knowledgeChunks.tsv} @@ plainto_tsquery('english', 'check-in fee')
              and ${knowledgeChunks.sourceId} = ${sourceId}`,
        ),
    );
    expect(hits.map((h) => h.title)).toContain('Check-in policy §2.2');

    // Live progress reached the workspace channel as source IDs only.
    expect(wakeUps.length).toBeGreaterThan(jobs.length);
    expect(new Set(wakeUps)).toEqual(new Set([JSON.stringify({ t: 'knowledge', id: sourceId })]));
  });

  it('ignores a repeated or stale job and a removed source', async () => {
    const { sourceId, jobs } = await addSource(tenant, 'Repeat', [
      { fileName: 'a.md', bytes: new TextEncoder().encode('# A\n\nAlpha.') },
    ]);
    const [job] = jobs;
    if (!job) throw new Error('no job');
    const settled: SourceSettled[] = [];
    expect((await ingestDocument(job, deps(openai(), settled), attempt())).kind).toBe('indexed');
    expect((await ingestDocument(job, deps(openai(), settled), attempt())).kind).toBe('stale');
    expect(
      (await ingestDocument({ ...job, generation: 2 }, deps(openai(), settled), attempt())).kind,
    ).toBe('stale');
    expect(
      (await ingestDocument({ ...job, sourceId: newId('ks') }, deps(openai(), settled), attempt()))
        .kind,
    ).toBe('stale');
    expect(settled).toHaveLength(1);

    // Re-index: the generation moves on and the old chunks stay until the new ones replace them.
    await withTenant(tenant.ctx, async (tx) => {
      await tx
        .update(knowledgeSources)
        .set({ indexGeneration: 2, status: 'indexing', progress: 0 })
        .where(eq(knowledgeSources.id, sourceId));
      await tx
        .update(knowledgeDocuments)
        .set({ generation: 2, status: 'queued', progress: 0 })
        .where(eq(knowledgeDocuments.sourceId, sourceId));
    });
    const before = await withTenant(tenant.ctx, (tx) =>
      tx
        .select({ id: knowledgeChunks.id })
        .from(knowledgeChunks)
        .where(eq(knowledgeChunks.sourceId, sourceId)),
    );
    expect(before).toHaveLength(1);
    expect((await ingestDocument(job, deps(mistral(), settled), attempt())).kind).toBe('stale');
    const second = await ingestDocument(
      { ...job, generation: 2 },
      deps(mistral(), settled),
      attempt(),
    );
    expect(second.kind).toBe('indexed');
    const after = await withTenant(tenant.ctx, (tx) =>
      tx
        .select({
          id: knowledgeChunks.id,
          model: knowledgeChunks.embeddingModel,
          dims: knowledgeChunks.embeddingDimensions,
        })
        .from(knowledgeChunks)
        .where(eq(knowledgeChunks.sourceId, sourceId)),
    );
    expect(after).toHaveLength(1);
    expect(after[0]).toMatchObject({ model: 'mistral/mistral-embed', dims: 1024 });
    expect(after[0]?.id).not.toBe(before[0]?.id);

    // Removed (D-12): documents deleted, source soft-deleted; a late job does nothing.
    await withTenant(tenant.ctx, async (tx) => {
      await tx.delete(knowledgeDocuments).where(eq(knowledgeDocuments.sourceId, sourceId));
      await tx
        .update(knowledgeSources)
        .set({ deletedAt: NOW })
        .where(eq(knowledgeSources.id, sourceId));
    });
    expect((await ingestDocument({ ...job, generation: 2 }, deps(openai()), attempt())).kind).toBe(
      'stale',
    );
  });

  it('leaves a synced file whose content a sync replaced meanwhile to the newer job (D-250)', async () => {
    const sourceId = newId('ks');
    const documentId = newId('kdoc');
    const first = new TextEncoder().encode('# Towels\n\nFresh towels every three days.');
    const second = new TextEncoder().encode('# Towels\n\nFresh towels every day.');
    const sha = (bytes: Uint8Array) => createHash('sha256').update(bytes).digest('hex');
    await withTenant(tenant.ctx, async (tx) => {
      await tx.insert(knowledgeSources).values({
        id: sourceId,
        orgId: tenant.orgId,
        workspaceId: tenant.workspaceId,
        name: 'SharePoint policies',
        kind: 'plugin',
        plugin: 'SharePoint',
        docCount: 1,
      });
      await tx.insert(knowledgeDocuments).values({
        id: documentId,
        orgId: tenant.orgId,
        workspaceId: tenant.workspaceId,
        sourceId,
        externalId: 'b!lib/TOWELS',
        title: 'Towels',
        checksum: sha(first),
        mediaType: 'text/markdown',
        sizeBytes: first.byteLength,
        content: first,
        synced: true,
        externalVersion: 'v1',
      });
    });
    const job = { sourceId, documentId, generation: 1 };
    // The sync stores new bytes while the first job is embedding the old ones.
    const racing: IngestDeps = {
      ...deps(null),
      embedderFor: async () => {
        await withTenant(tenant.ctx, (tx) =>
          tx
            .update(knowledgeDocuments)
            .set({
              content: second,
              checksum: sha(second),
              sizeBytes: second.byteLength,
              externalVersion: 'v2',
              status: 'queued',
              progress: 0,
            })
            .where(eq(knowledgeDocuments.id, documentId)),
        );
        return null;
      },
    };
    expect((await ingestDocument(job, racing, attempt(true))).kind).toBe('stale');
    expect((await ingestDocument(job, deps(null), attempt(true))).kind).toBe('indexed');
    const chunks = await withTenant(tenant.ctx, (tx) =>
      tx
        .select({ text: knowledgeChunks.text })
        .from(knowledgeChunks)
        .where(eq(knowledgeChunks.documentId, documentId)),
    );
    expect(chunks.map((c) => c.text).join(' ')).toContain('every day');
    expect(chunks.map((c) => c.text).join(' ')).not.toContain('three days');
  });

  it('fails unreadable files and missing providers with fixed codes and settles the source', async () => {
    const settled: SourceSettled[] = [];
    const { sourceId, jobs } = await addSource(tenant, 'Broken', [
      { fileName: 'scan.pdf', bytes: new TextEncoder().encode('%PDF-1.4 no text layer here') },
      { fileName: 'blank.md', bytes: new TextEncoder().encode('\n\n') },
      { fileName: 'ok.md', bytes: new TextEncoder().encode('# Fine\n\nReadable.') },
    ]);
    const outcomes = [];
    for (const job of jobs)
      outcomes.push(await ingestDocument(job, deps(openai(), settled), attempt()));
    expect(outcomes.map((o) => (o.kind === 'failed' ? o.error : o.kind))).toEqual([
      'unreadable',
      'empty',
      'indexed',
    ]);
    expect(settled).toHaveLength(1);
    expect(settled[0]).toMatchObject({ sourceId, status: 'indexed', indexed: 1 });
    expect(settled[0]?.failed.map((f) => f.error).sort()).toEqual(['empty', 'unreadable']);

    const none = await addSource(tenant, 'No provider', [
      { fileName: 'x.md', bytes: new TextEncoder().encode('Text.') },
    ]);
    const noneSettled: SourceSettled[] = [];
    const [noneJob] = none.jobs;
    if (!noneJob) throw new Error('no job');
    // D-207: with no provider with embeddings the document is indexed for keyword search only.
    const outcome = await ingestDocument(noneJob, deps(null, noneSettled), attempt());
    expect(outcome).toMatchObject({ kind: 'indexed', chunks: 1 });
    expect(noneSettled[0]).toMatchObject({
      status: 'indexed',
      indexed: 1,
      embeddingModel: null,
      tokens: 0,
      costMicroPence: 0,
    });
    const [source] = await withTenant(tenant.ctx, (tx) =>
      tx
        .select({ status: knowledgeSources.status, model: knowledgeSources.embeddingModel })
        .from(knowledgeSources)
        .where(eq(knowledgeSources.id, none.sourceId)),
    );
    expect(source).toEqual({ status: 'indexed', model: null });
    const chunks = await withTenant(tenant.ctx, (tx) =>
      tx
        .select({
          embedding: knowledgeChunks.embedding,
          model: knowledgeChunks.embeddingModel,
          dimensions: knowledgeChunks.embeddingDimensions,
        })
        .from(knowledgeChunks)
        .where(eq(knowledgeChunks.sourceId, none.sourceId)),
    );
    expect(chunks).toEqual([{ embedding: null, model: null, dimensions: null }]);
  });

  it('retries provider errors and fails the document on the last attempt', async () => {
    const { jobs } = await addSource(tenant, 'Outage', [
      { fileName: 'x.md', bytes: new TextEncoder().encode('# X\n\nText.') },
    ]);
    const [job] = jobs;
    if (!job) throw new Error('no job');
    const down: Embedder = {
      modelKey: 'openai/text-embedding-3-small',
      dimensions: 1536,
      embed: async () => {
        throw new ModelProviderError('openai', 'overloaded', { status: 503, operation: 'embed' });
      },
    };
    await expect(ingestDocument(job, deps(down), attempt(false))).rejects.toBeInstanceOf(
      ModelProviderError,
    );
    const [doc] = await withTenant(tenant.ctx, (tx) =>
      tx
        .select({ status: knowledgeDocuments.status })
        .from(knowledgeDocuments)
        .where(eq(knowledgeDocuments.id, job.documentId as KnowledgeDocumentId)),
    );
    expect(doc?.status).toBe('indexing');
    const last = await ingestDocument(job, deps(down), attempt(true));
    expect(last).toMatchObject({ kind: 'failed', error: 'embedding_failed' });

    // A wrong answer shape is not retried.
    const { jobs: shapeJobs } = await addSource(tenant, 'Shape', [
      { fileName: 'y.md', bytes: new TextEncoder().encode('Text.') },
    ]);
    const wrong: Embedder = {
      modelKey: 'openai/text-embedding-3-small',
      dimensions: 1536,
      embed: async (inputs) => ({
        vectors: inputs.map(() => [1, 2]),
        tokens: 1,
        costMicroPence: 0,
      }),
    };
    const [shapeJob] = shapeJobs;
    if (!shapeJob) throw new Error('no job');
    expect(await ingestDocument(shapeJob, deps(wrong), attempt(false))).toMatchObject({
      kind: 'failed',
      error: 'embedding_failed',
    });
  });

  it('fails the document when the embedding provider cannot be opened on the last attempt', async () => {
    const vaultDown = Object.assign(new Error('vault unreachable'), { retryable: true });
    const keyUnreadable = Object.assign(new Error('key unreadable'), { retryable: false });
    const failing = (error: Error, settled: SourceSettled[]): IngestDeps => ({
      ...deps(null, settled),
      embedderFor: async () => {
        throw error;
      },
    });
    const sourceStatus = async (sourceId: KnowledgeSourceId) => {
      const [row] = await withTenant(tenant.ctx, (tx) =>
        tx
          .select({ status: knowledgeSources.status })
          .from(knowledgeSources)
          .where(eq(knowledgeSources.id, sourceId)),
      );
      return row?.status;
    };

    // Retryable: thrown while retries remain, the document fails on the last attempt.
    const retry = await addSource(tenant, 'Vault down', [
      { fileName: 'x.md', bytes: new TextEncoder().encode('# X\n\nText.') },
    ]);
    const [retryJob] = retry.jobs;
    if (!retryJob) throw new Error('no job');
    const settled: SourceSettled[] = [];
    await expect(
      ingestDocument(retryJob, failing(vaultDown, settled), attempt(false)),
    ).rejects.toBe(vaultDown);
    expect(await sourceStatus(retry.sourceId)).toBe('indexing');
    expect(
      await ingestDocument(retryJob, failing(vaultDown, settled), attempt(true)),
    ).toMatchObject({ kind: 'failed', error: 'embedding_failed' });
    expect(settled).toHaveLength(1);
    expect(settled[0]).toMatchObject({ status: 'failed', indexed: 0 });
    expect(await sourceStatus(retry.sourceId)).toBe('failed');

    // Not retryable: the document fails at once.
    const refused = await addSource(tenant, 'Key unreadable', [
      { fileName: 'y.md', bytes: new TextEncoder().encode('# Y\n\nText.') },
    ]);
    const [refusedJob] = refused.jobs;
    if (!refusedJob) throw new Error('no job');
    const refusedSettled: SourceSettled[] = [];
    expect(
      await ingestDocument(refusedJob, failing(keyUnreadable, refusedSettled), attempt(false)),
    ).toMatchObject({ kind: 'failed', error: 'embedding_failed' });
    expect(refusedSettled[0]).toMatchObject({ status: 'failed' });
    expect(await sourceStatus(refused.sourceId)).toBe('failed');

    // A provider error that says it is not retryable (a refused request) fails at once too.
    const badRequest = await addSource(tenant, 'Bad request', [
      { fileName: 'w.md', bytes: new TextEncoder().encode('# W\n\nText.') },
    ]);
    const [badJob] = badRequest.jobs;
    if (!badJob) throw new Error('no job');
    const refusing: Embedder = {
      modelKey: 'openai/text-embedding-3-small',
      dimensions: 1536,
      embed: async () => {
        throw new ModelProviderError('openai', 'invalid_request', {
          status: 400,
          operation: 'embed',
        });
      },
    };
    expect(await ingestDocument(badJob, deps(refusing), attempt(false))).toMatchObject({
      kind: 'failed',
      error: 'embedding_failed',
    });
  });

  it('records a refused key and an exhausted quota so the console can say what to fix (R5)', async () => {
    const failingWith = (error: ModelProviderError): Embedder => ({
      modelKey: 'openai/text-embedding-3-small',
      dimensions: 1536,
      embed: async () => {
        throw error;
      },
    });
    const cases = [
      [
        new ModelProviderError('openai', 'auth', { status: 401, operation: 'embed' }),
        'embedding_key_refused',
      ],
      [
        new ModelProviderError('openai', 'rate_limit', {
          status: 429,
          operation: 'embed',
          retryable: false,
        }),
        'embedding_over_limit',
      ],
    ] as const;
    for (const [i, [error, code]] of cases.entries()) {
      const { jobs } = await addSource(tenant, `Refused ${i}`, [
        { fileName: 'r.md', bytes: new TextEncoder().encode('# R\n\nText.') },
      ]);
      const [job] = jobs;
      if (!job) throw new Error('no job');
      // Neither is retried: the document fails on the first attempt with its own code.
      expect(await ingestDocument(job, deps(failingWith(error)), attempt(false))).toMatchObject({
        kind: 'failed',
        error: code,
      });
      const [doc] = await withTenant(tenant.ctx, (tx) =>
        tx
          .select({ error: knowledgeDocuments.error })
          .from(knowledgeDocuments)
          .where(eq(knowledgeDocuments.id, job.documentId as KnowledgeDocumentId)),
      );
      expect(doc?.error).toBe(code);
    }
  });

  it('fails the document when the extractor crashes on the last attempt', async () => {
    const crash = new TypeError('parser bug');
    const { sourceId, jobs } = await addSource(tenant, 'Parser crash', [
      { fileName: 'z.md', bytes: new TextEncoder().encode('# Z\n\nText.') },
    ]);
    const [job] = jobs;
    if (!job) throw new Error('no job');
    const settled: SourceSettled[] = [];
    const crashing: IngestDeps = {
      ...deps(openai(), settled),
      readDocument: async () => {
        throw crash;
      },
    };
    await expect(ingestDocument(job, crashing, attempt(false))).rejects.toBe(crash);
    expect(await ingestDocument(job, crashing, attempt(true))).toMatchObject({
      kind: 'failed',
      error: 'unreadable',
    });
    expect(settled).toHaveLength(1);
    const [source] = await withTenant(tenant.ctx, (tx) =>
      tx
        .select({ status: knowledgeSources.status })
        .from(knowledgeSources)
        .where(eq(knowledgeSources.id, sourceId)),
    );
    expect(source?.status).toBe('failed');
  });

  it('fails a document that is too complex to read at once, without a retry', async () => {
    const { jobs } = await addSource(tenant, 'Too complex', [
      { fileName: 'c.md', bytes: new TextEncoder().encode('# C\n\nText.') },
    ]);
    const [job] = jobs;
    if (!job) throw new Error('no job');
    const settled: SourceSettled[] = [];
    const overLimit: IngestDeps = {
      ...deps(openai(), settled),
      readDocument: async () => {
        throw new ExtractionError('too_complex');
      },
    };
    expect(await ingestDocument(job, overLimit, attempt(false))).toMatchObject({
      kind: 'failed',
      error: 'too_complex',
    });
    expect(settled[0]).toMatchObject({ status: 'failed', failed: [{ error: 'too_complex' }] });
    expect((await ingestDocument(job, overLimit, attempt(false))).kind).toBe('stale');
  });

  it("records the model of most of the source's chunks when the setting changed mid-pass", async () => {
    const { sourceId, jobs } = await addSource(tenant, 'Mixed pass', [
      {
        fileName: 'big.md',
        bytes: new TextEncoder().encode(
          [1, 2, 3, 4]
            .map((n) => `# Section ${n}\n\n${`Words of section ${n}. `.repeat(200)}`)
            .join('\n\n'),
        ),
      },
      { fileName: 'small.md', bytes: new TextEncoder().encode('# Small\n\nText.') },
    ]);
    const [big, small] = jobs;
    if (!big || !small) throw new Error('no job');
    const settled: SourceSettled[] = [];
    const first = await ingestDocument(big, deps(openai(), settled), attempt());
    expect(first).toMatchObject({ kind: 'indexed' });
    expect(first.kind === 'indexed' && first.chunks).toBeGreaterThan(1);
    // The organisation switched to Mistral before the last document ran.
    await ingestDocument(small, deps(mistral(), settled), attempt());
    expect(settled[0]?.embeddingModel).toBe('openai/text-embedding-3-small');
    const [source] = await withTenant(tenant.ctx, (tx) =>
      tx
        .select({
          model: knowledgeSources.embeddingModel,
          dimensions: knowledgeSources.embeddingDimensions,
        })
        .from(knowledgeSources)
        .where(eq(knowledgeSources.id, sourceId)),
    );
    expect(source).toEqual({ model: 'openai/text-embedding-3-small', dimensions: 1536 });
  });

  it('never shows one tenant the chunks of another', async () => {
    const other = await makeTenant('bravo');
    const seen = await withTenant(other.ctx, (tx) =>
      tx.select({ id: knowledgeChunks.id }).from(knowledgeChunks),
    );
    expect(seen).toEqual([]);
  });
});
