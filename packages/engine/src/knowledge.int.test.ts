// The knowledge step in a run against the real migrations (BUILD_PLAN T3.7, SPEC §6.3 knowledge,
// FR-52, D-122): a published flow's knowledge step, registered by createHandlerRegistry, retrieves
// the check-in clause from an indexed NQG fixture with the rendered event query; its output is the
// checkpoint later steps read; a step pointing at another workspace's source retrieves nothing.

import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import {
  closeDatabase,
  configureDatabase,
  type KnowledgeSourceId,
  knowledgeDocuments,
  knowledgeSources,
  newId,
  runMigrations,
  withTenant,
} from '@weir/db';
import { adapterEmbedder, ingestDocument, readDocument } from '@weir/knowledge';
import { fakeModelAdapter } from '@weir/providers';
import { createFakeClock, startPostgres, type TestPostgres } from '@weir/testing';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createHandlerRegistry } from './handlers';
import { createKnowledgeRetriever } from './knowledge-retrieval';
import type { ProviderKeyResolver } from './provider-keys';
import {
  drain,
  FakeQueue,
  linearFlow,
  makeTenant,
  type NodeSpec,
  publishFlow,
  runOf,
  stepsOf,
  type Tenant,
  trigger,
} from './test/harness';
import type { EngineDeps } from './types';

const FIXTURE = join(
  import.meta.dirname,
  '..',
  '..',
  'knowledge',
  'fixtures',
  'nqg',
  'Check-in policy.md',
);
const clock = createFakeClock('2026-12-05T10:00:00.000Z');
let pg: TestPostgres;

beforeAll(async () => {
  pg = await startPostgres({ migrate: runMigrations });
  await configureDatabase({ appUrl: pg.appUrl, ownerUrl: pg.ownerUrl });
});

afterAll(async () => {
  await closeDatabase();
  await pg?.stop();
});

/** The check-in policy indexed with the fake OpenAI embedder (no stored key, D-121). */
async function indexedCheckIn(t: Tenant): Promise<KnowledgeSourceId> {
  const bytes = new Uint8Array(readFileSync(FIXTURE));
  const sourceId = newId('ks');
  const documentId = newId('kdoc');
  await withTenant(t.ctx, async (tx) => {
    await tx.insert(knowledgeSources).values({
      id: sourceId,
      orgId: t.orgId,
      workspaceId: t.ws,
      name: 'Check-in policy',
      docCount: 1,
    });
    await tx.insert(knowledgeDocuments).values({
      id: documentId,
      orgId: t.orgId,
      workspaceId: t.ws,
      sourceId,
      externalId: 'Check-in policy.md',
      title: 'Check-in policy',
      checksum: createHash('sha256').update(bytes).digest('hex'),
      mediaType: 'text/markdown',
      sizeBytes: bytes.byteLength,
      content: bytes,
    });
  });
  const embedder = adapterEmbedder(fakeModelAdapter('openai'), {
    provider: 'openai',
    model: 'text-embedding-3-small',
    dimensions: 1536,
    automatic: true,
  });
  const outcome = await ingestDocument(
    { sourceId, documentId, generation: 1 },
    { readDocument, embedderFor: async () => embedder, now: () => clock.now().toISOString() },
    { lastAttempt: false, signal: new AbortController().signal },
  );
  expect(outcome.kind).toBe('indexed');
  return sourceId;
}

const noKeys: ProviderKeyResolver = { resolve: async () => null };

function deps(queue: FakeQueue): EngineDeps {
  const handlers = createHandlerRegistry(
    {},
    {
      http: {
        connections: { resolve: async () => null },
        transport: { send: async () => ({ status: 200, headers: {}, body: '' }) },
      },
      knowledge: {
        retrieve: createKnowledgeRetriever({
          keys: noKeys,
          adapters: (provider) => fakeModelAdapter(provider),
          fakeProviders: true,
        }),
      },
    },
  );
  return { clock, random: () => 0.5, handlers, queue };
}

const knowledgeStep = (sourceIds: string[]): NodeSpec => ({
  id: 'n2',
  name: 'Look up check-in policy',
  type: 'knowledge' as NonNullable<NodeSpec['type']>,
  cfg: { sourceIds, query: 'Can I check in early at {{ event.data.arrival }}?', topK: 3 },
});

describe('knowledge step in a run (T3.7)', () => {
  it('retrieves the expected clause and checkpoints the chunks', async () => {
    const t = await makeTenant();
    const sourceId = await indexedCheckIn(t);
    await publishFlow(t, linearFlow([knowledgeStep([sourceId])]));
    const queue = new FakeQueue(clock);
    const [runId] = await trigger(t, clock, queue, { arrival: '12:00' });
    await drain(queue, clock, deps(queue), { untilIdle: true });

    const run = await runOf(t, runId as never);
    expect(run.status).toBe('completed');
    const [step] = (await stepsOf(t, runId as never)).filter((s) => s.nodeId === 'n2');
    expect(step?.status).toBe('completed');
    expect(step?.input).toEqual({
      sourceIds: [sourceId],
      query: 'Can I check in early at 12:00?',
      topK: 3,
    });
    const output = step?.output as {
      chunks: { id: string; title: string; score: number; sourceId: string }[];
      mode: string;
    };
    expect(output.mode).toBe('hybrid');
    expect(output.chunks).toHaveLength(3);
    expect(output.chunks.map((c) => c.title)).toContain('Check-in policy §2.1');
    for (const chunk of output.chunks) {
      expect(chunk.id).toMatch(/^chk_/);
      expect(chunk.sourceId).toBe(sourceId);
    }
    // The log line holds counts only.
    expect(JSON.stringify(step?.logs)).not.toContain('12:00');
  });

  it("never reads another workspace's source", async () => {
    const theirs = await makeTenant();
    const theirSource = await indexedCheckIn(theirs);
    const t = await makeTenant();
    await publishFlow(t, linearFlow([knowledgeStep([theirSource])]));
    const queue = new FakeQueue(clock);
    const [runId] = await trigger(t, clock, queue, { arrival: '12:00' });
    await drain(queue, clock, deps(queue), { untilIdle: true });
    const [step] = (await stepsOf(t, runId as never)).filter((s) => s.nodeId === 'n2');
    expect(step?.status).toBe('completed');
    expect(step?.output).toEqual({ chunks: [], mode: 'none', sourceIds: [] });
  });
});
