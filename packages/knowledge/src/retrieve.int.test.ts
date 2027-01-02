// Hybrid retrieval over the NQG fixture corpus (BUILD_PLAN T3.7, SPEC FR-52, FR-55, D-122) against
// the real migrations and roles. The fixtures are ingested with the deterministic fake embedder (a
// hashed bag of words, D-122), so vector similarity follows shared words and the test is
// meaningful offline. Accept: every fixture question retrieves its expected policy clause in the
// top 3. Also: scope by sources, the ACL filter, workspace isolation, removed sources, chunks of
// another embedding model, keyword-only fallback and the normalised RRF score.

import { createHash } from 'node:crypto';
import { readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import {
  closeDatabase,
  configureDatabase,
  type KnowledgeSourceId,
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
import { fakeEmbedding, fakeModelAdapter } from '@weir/providers';
import {
  detectUploadType,
  documentTitle,
  type KnowledgeIngestJob,
  type RetrievalResult,
} from '@weir/schemas';
import { startPostgres, type TestPostgres } from '@weir/testing';
import { eq } from 'drizzle-orm';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { adapterEmbedder, type Embedder } from './embed';
import { ingestDocument } from './ingest';
import { readDocument } from './read';
import { type QueryEmbedder, retrieve } from './retrieve';

const FIXTURES = join(import.meta.dirname, '..', 'fixtures', 'nqg');
const NOW = '2026-12-05T10:00:00.000Z';
const actor = { kind: 'system', id: 'test', label: 'Retrieval test' };
const OPENAI = 'openai/text-embedding-3-small';

const openai = (): Embedder =>
  adapterEmbedder(fakeModelAdapter('openai'), {
    provider: 'openai',
    model: 'text-embedding-3-small',
    dimensions: 1536,
    automatic: true,
  });
const mistral = (): Embedder =>
  adapterEmbedder(fakeModelAdapter('mistral', { embeddingDimensions: 1024 }), {
    provider: 'mistral',
    model: 'mistral-embed',
    dimensions: 1024,
    automatic: false,
  });

/** The query embedder the engine and console build, over the fake adapters. */
function fakeQueryEmbedder(usable: ReadonlySet<string> = new Set([OPENAI])): QueryEmbedder & {
  calls: string[];
} {
  const calls: string[] = [];
  return {
    calls,
    async embed({ modelKey, dimensions, text }) {
      calls.push(modelKey);
      return usable.has(modelKey) ? fakeEmbedding(text, dimensions) : null;
    },
  };
}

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

const fixture = (fileName: string) => ({
  fileName,
  bytes: new Uint8Array(readFileSync(join(FIXTURES, fileName))),
});

/** A source with its files ingested by the fake embedder `embedder`. */
async function indexedSource(
  tenant: Tenant,
  name: string,
  files: { fileName: string; bytes: Uint8Array }[],
  options: { embedder?: Embedder | null; acl?: Record<string, unknown> } = {},
): Promise<KnowledgeSourceId> {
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
        acl: options.acl ?? {},
        checksum: createHash('sha256').update(file.bytes).digest('hex'),
        mediaType: detected.mediaType,
        sizeBytes: file.bytes.byteLength,
        content: file.bytes,
      });
      jobs.push({ sourceId, documentId: id, generation: 1 });
    }
  });
  // `embedder: null` indexes for keyword search only (no provider with embeddings, D-207).
  const embedder = options.embedder === undefined ? openai() : options.embedder;
  for (const job of jobs) {
    const outcome = await ingestDocument(
      job,
      { readDocument, embedderFor: async () => embedder, now: () => NOW },
      { lastAttempt: false, signal: new AbortController().signal },
    );
    expect(outcome.kind).toBe('indexed');
  }
  return sourceId;
}

const signal = () => new AbortController().signal;
const titles = (result: RetrievalResult) => result.chunks.map((c) => c.title);

/** Fixture questions and the clause (chunk title) each must retrieve in the top 3. */
const QUESTIONS: readonly [question: string, clause: string][] = [
  ['Can I check in early?', 'Check-in policy §2.1'],
  ['Is there a fee to check in at 9 in the morning?', 'Check-in policy §2.2'],
  ['How much does a late check-out cost?', 'Check-out policy §3.1'],
  ['What happens if I lose my key fob?', 'Check-out policy §3.2'],
  ['Is smoking allowed on the balcony?', 'House rules §3'],
  ['Can I bring my dog?', 'House rules §4'],
  ['What are the quiet hours?', 'House rules §1'],
  ['Do I get a full refund if I cancel more than 14 days before arrival?', 'Refund policy §1'],
  ['Who has to approve a refund over £100?', 'Refund policy §4'],
  ['I am leaving early, are unused nights refunded?', 'Refund policy §2'],
  ['How quickly will a contractor come for a water leak?', 'Maintenance SLA §1'],
  ['Which contractor fixes plumbing?', 'Approved contractors'],
  ['What is the Wi-Fi password?', 'Wi-Fi §4'],
  ['Where can I park my car?', 'Parking §6'],
  ['How do I get to Heathrow airport?', 'Getting around §2 Airports'],
  ['When are the door codes sent?', 'Arriving §1'],
];

describe('retrieve over the NQG fixture corpus', () => {
  let pg: TestPostgres;
  let tenant: Tenant;
  const sources = new Map<string, KnowledgeSourceId>();

  beforeAll(async () => {
    pg = await startPostgres({ migrate: runMigrations });
    await configureDatabase({ appUrl: pg.appUrl, ownerUrl: pg.ownerUrl });
    tenant = await makeTenant('arvel');
    // One source per fixture file, as the seed adds them (D-121): Markdown, HTML, text, PDF, docx.
    for (const fileName of readdirSync(FIXTURES).sort()) {
      sources.set(
        fileName,
        await indexedSource(tenant, documentTitle(fileName), [fixture(fileName)]),
      );
    }
  }, 600_000);

  afterAll(async () => {
    await closeDatabase();
    await pg?.stop();
  });

  it.each(QUESTIONS)('"%s" retrieves %s in the top 3', async (question, clause) => {
    const result = await retrieve(
      tenant.ctx,
      { workspaceId: tenant.workspaceId, sourceIds: 'all', query: question, topK: 3 },
      fakeQueryEmbedder(),
      { signal: signal() },
    );
    expect(result.mode).toBe('hybrid');
    expect(result.chunks).toHaveLength(3);
    expect(titles(result)).toContain(clause);
  });

  it('returns chunk ID, title, text, source and a score from 0 to 1, best first', async () => {
    const result = await retrieve(
      tenant.ctx,
      {
        workspaceId: tenant.workspaceId,
        sourceIds: 'all',
        query: 'Can I check in early?',
        topK: 4,
      },
      fakeQueryEmbedder(),
      { signal: signal() },
    );
    expect(result.chunks).toHaveLength(4);
    const [top] = result.chunks;
    expect(top).toMatchObject({
      id: expect.stringMatching(/^chk_[0-9a-z]{26}$/),
      sourceId: sources.get('Check-in policy.md'),
      sourceName: 'Check-in policy',
      documentId: expect.stringMatching(/^kdoc_/),
      documentTitle: 'Check-in policy',
      text: expect.stringContaining('check-in'),
    });
    const scores = result.chunks.map((c) => c.score);
    expect([...scores].sort((a, b) => b - a)).toEqual(scores);
    for (const score of scores) {
      expect(score).toBeGreaterThan(0);
      expect(score).toBeLessThanOrEqual(1);
    }
    expect(top?.vectorRank).not.toBeNull();
    expect(top?.textRank).not.toBeNull();
    expect(result.sourceIds).toHaveLength(sources.size);
  });

  it('searches only the sources in scope', async () => {
    const rules = sources.get('House rules.pdf');
    const result = await retrieve(
      tenant.ctx,
      {
        workspaceId: tenant.workspaceId,
        sourceIds: [rules ?? ''],
        query: 'Can I check in early?',
        topK: 20,
      },
      fakeQueryEmbedder(),
      { signal: signal() },
    );
    expect(result.sourceIds).toEqual([rules]);
    expect(result.chunks.length).toBeGreaterThan(0);
    expect(new Set(result.chunks.map((c) => c.sourceId))).toEqual(new Set([rules]));

    const none = await retrieve(
      tenant.ctx,
      { workspaceId: tenant.workspaceId, sourceIds: [], query: 'check in', topK: 3 },
      fakeQueryEmbedder(),
      { signal: signal() },
    );
    expect(none).toEqual({ chunks: [], sourceIds: [], mode: 'none', keywordOnlyModels: [] });
  });

  it('never returns chunks of documents the connection could not read (FR-55)', async () => {
    const hidden = await indexedSource(
      tenant,
      'Restricted check-in notes',
      [
        {
          fileName: 'restricted.md',
          bytes: new TextEncoder().encode(
            '# Early check-in secret\n\nEarly check-in early check-in is always free for staff.',
          ),
        },
      ],
      { acl: { readable: false } },
    );
    const result = await retrieve(
      tenant.ctx,
      { workspaceId: tenant.workspaceId, sourceIds: 'all', query: 'early check-in', topK: 20 },
      fakeQueryEmbedder(),
      { signal: signal() },
    );
    expect(result.sourceIds).toContain(hidden);
    expect(result.chunks.some((c) => c.sourceId === hidden)).toBe(false);
  });

  it('never crosses workspaces or organisations, and skips removed sources', async () => {
    const other = await makeTenant('other');
    const theirs = await indexedSource(other, 'Their check-in policy', [
      fixture('Check-in policy.md'),
    ]);
    // Their source asked for by ID from our tenant: not visible.
    const crossed = await retrieve(
      tenant.ctx,
      { workspaceId: tenant.workspaceId, sourceIds: [theirs], query: 'check in early', topK: 5 },
      fakeQueryEmbedder(),
      { signal: signal() },
    );
    expect(crossed.chunks).toEqual([]);
    expect(crossed.sourceIds).toEqual([]);
    // Their workspace asked for with our tenant: refused before any query.
    const wrongWorkspace = await retrieve(
      tenant.ctx,
      { workspaceId: other.workspaceId, sourceIds: 'all', query: 'check in early', topK: 5 },
      fakeQueryEmbedder(),
      { signal: signal() },
    );
    expect(wrongWorkspace.chunks).toEqual([]);
    // Ours never includes theirs.
    const ours = await retrieve(
      tenant.ctx,
      { workspaceId: tenant.workspaceId, sourceIds: 'all', query: 'check in early', topK: 20 },
      fakeQueryEmbedder(),
      { signal: signal() },
    );
    expect(ours.chunks.some((c) => c.sourceId === theirs)).toBe(false);

    // A removed source (D-12: soft delete) is out of scope even when asked for by ID.
    const removed = await indexedSource(tenant, 'Old parking note', [
      {
        fileName: 'parking.md',
        bytes: new TextEncoder().encode('# Parking\n\nPark your car in the car park.'),
      },
    ]);
    await withTenant(tenant.ctx, (tx) =>
      tx.update(knowledgeSources).set({ deletedAt: NOW }).where(eq(knowledgeSources.id, removed)),
    );
    const gone = await retrieve(
      tenant.ctx,
      { workspaceId: tenant.workspaceId, sourceIds: [removed], query: 'park my car', topK: 5 },
      fakeQueryEmbedder(),
      { signal: signal() },
    );
    expect(gone).toMatchObject({ chunks: [], sourceIds: [], mode: 'none' });
  });

  it('compares vectors only within one embedding model, and falls back to words', async () => {
    const danish = await indexedSource(
      tenant,
      'Mistral-indexed check-in',
      [
        {
          fileName: 'mistral.md',
          bytes: new TextEncoder().encode('# Arrival\n\nEarly arrival lounge opens at 07:00.'),
        },
      ],
      { embedder: mistral() },
    );
    const embedder = fakeQueryEmbedder(new Set([OPENAI, 'mistral/mistral-embed']));
    const both = await retrieve(
      tenant.ctx,
      { workspaceId: tenant.workspaceId, sourceIds: 'all', query: 'early arrival', topK: 5 },
      embedder,
      { signal: signal() },
    );
    // The query was embedded once per model in scope.
    expect([...embedder.calls].sort()).toEqual(['mistral/mistral-embed', OPENAI]);
    expect(both.mode).toBe('hybrid');
    expect(both.chunks.some((c) => c.sourceId === danish)).toBe(true);

    // Mistral not connected: its chunks are matched by words only, and the result says so.
    const keywordOnly = await retrieve(
      tenant.ctx,
      { workspaceId: tenant.workspaceId, sourceIds: [danish], query: 'early arrival', topK: 5 },
      fakeQueryEmbedder(new Set([OPENAI])),
      { signal: signal() },
    );
    expect(keywordOnly.mode).toBe('keyword');
    expect(keywordOnly.keywordOnlyModels).toEqual(['mistral/mistral-embed']);
    expect(keywordOnly.chunks.map((c) => c.title)).toEqual(['Arrival']);
    expect(keywordOnly.chunks[0]).toMatchObject({ vectorRank: null, textRank: 1, score: 1 });
  });

  it('matches a keyword-only source by words, with or without a usable model (D-207)', async () => {
    const plain = await indexedSource(
      tenant,
      'Indexed without embeddings',
      [
        {
          fileName: 'keyword.md',
          bytes: new TextEncoder().encode('# Luggage\n\nLuggage storage is free until 18:00.'),
        },
      ],
      { embedder: null },
    );
    const embedder = fakeQueryEmbedder(new Set([OPENAI]));
    const result = await retrieve(
      tenant.ctx,
      { workspaceId: tenant.workspaceId, sourceIds: [plain], query: 'luggage storage', topK: 5 },
      embedder,
      { signal: signal() },
    );
    // No model in scope: the query is never embedded, and no model is reported as missing.
    expect(embedder.calls).toEqual([]);
    expect(result.mode).toBe('keyword');
    expect(result.keywordOnlyModels).toEqual([]);
    expect(result.chunks.map((c) => c.title)).toEqual(['Luggage']);
    expect(result.chunks[0]).toMatchObject({ vectorRank: null, textRank: 1, score: 1 });

    // Beside vector-indexed sources it still answers by words.
    const all = await retrieve(
      tenant.ctx,
      { workspaceId: tenant.workspaceId, sourceIds: 'all', query: 'luggage storage', topK: 5 },
      fakeQueryEmbedder(new Set([OPENAI, 'mistral/mistral-embed'])),
      { signal: signal() },
    );
    expect(all.mode).toBe('hybrid');
    expect(all.chunks.some((c) => c.sourceId === plain)).toBe(true);
  });

  it('caps top K and returns nothing for a question of stop words only by text', async () => {
    const result = await retrieve(
      tenant.ctx,
      { workspaceId: tenant.workspaceId, sourceIds: 'all', query: 'refund', topK: 99 },
      fakeQueryEmbedder(),
      { signal: signal() },
    );
    expect(result.chunks.length).toBeLessThanOrEqual(20);
    const stop = await retrieve(
      tenant.ctx,
      { workspaceId: tenant.workspaceId, sourceIds: 'all', query: 'the and of', topK: 3 },
      fakeQueryEmbedder(),
      { signal: signal() },
    );
    // Words match nothing; vectors still rank (noise vector), so a result list exists.
    expect(stop.chunks.every((c) => c.textRank === null)).toBe(true);
  });
});
