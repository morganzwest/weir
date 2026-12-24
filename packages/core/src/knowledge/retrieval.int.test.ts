// Test retrieval for the Knowledge page against the real migrations (BUILD_PLAN T3.7, SPEC FR-52,
// FR-53, D-122): the query is embedded with the chunks' own provider through the key the vault
// opens (never returned), over one source or all; every member may test; an unknown or removed
// source and an empty question are refused; without the provider's key the chunks are matched
// by words only, unless fake providers stand in; provider failures surface as ProviderError.

import { randomBytes } from 'node:crypto';
import {
  closeDatabase,
  configureDatabase,
  type KnowledgeSourceId,
  knowledgeChunks,
  knowledgeDocuments,
  knowledgeSources,
  newId,
  orgDataKeyStore,
  runMigrations,
  withTenant,
} from '@weir/db';
import { NotFound, ProviderError, signUpSchema, ValidationFailed } from '@weir/schemas';
import { scriptedProviders, startPostgres, type TestPostgres } from '@weir/testing';
import { createVault, localKekProvider } from '@weir/vault';
import { eq } from 'drizzle-orm';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { type SignUpCreated, signUpOwner } from '../identity/sign-up';
import { connectProvider } from '../providers/manage';
import type { KnowledgeActor } from './access';
import { type KnowledgeRetrievalDeps, testKnowledgeRetrieval } from './retrieval';

const vault = createVault(localKekProvider(Uint8Array.from(randomBytes(32))), {
  keys: orgDataKeyStore(),
});
const providers = scriptedProviders();
const hashPassword = async (password: string) => `test-hash:${password.length}`;
const OPENAI_KEY = 'test-key-openai-0123456789abcdef';

let counter = 0;
async function signUp(organisationName: string): Promise<SignUpCreated> {
  counter += 1;
  const result = await signUpOwner(
    signUpSchema.parse({
      name: 'Morgan West',
      email: `owner${counter}@retrieval.example`,
      password: 'correct horse battery staple',
      organisationName,
      terms: true,
    }),
    { hashPassword },
  );
  if (result.kind !== 'created') throw new Error('sign-up failed');
  return result;
}

function actorOf(created: SignUpCreated, role = 'owner'): KnowledgeActor {
  return {
    tenant: {
      orgId: created.orgId,
      workspaceIds: [created.workspaceId],
      userId: created.userId,
      actor: { kind: 'human', id: created.userId, label: 'Morgan West' },
    },
    role,
  };
}

/** Deps over the fake adapters, recording which keys reached them. */
function depsWith(options: { fakeProviders?: boolean; fail?: boolean } = {}) {
  const keys: string[] = [];
  const deps: KnowledgeRetrievalDeps = {
    vault,
    fakeProviders: options.fakeProviders ?? false,
    adapters: (provider, { apiKey }) => {
      keys.push(apiKey);
      if (options.fail) {
        return {
          embed: async () => {
            throw new ProviderError('OpenAI is unavailable right now. Try again in a moment.');
          },
        };
      }
      return providers.adapters[provider];
    },
  };
  return { deps, keys };
}

const CLAUSES = [
  ['Check-in policy §2.1', 'Standard check-in is from 15:00. Early check-in from 12:00 is free.'],
  ['Check-in policy §2.2', 'Check-in between 08:00 and 12:00 carries a £25 fee.'],
  ['Parking §6', 'There is no on-site parking. The nearest car park is Finsbury Square.'],
  ['Refund policy §1', 'Cancellations more than 14 days before arrival receive a full refund.'],
  ['Wi-Fi §4', 'The network name and password are on the card inside the kitchen cupboard.'],
] as const;

/** A source with one document whose chunks are embedded by the fake OpenAI adapter. */
async function seedSource(
  created: SignUpCreated,
  name: string,
  clauses: readonly (readonly [string, string])[],
): Promise<KnowledgeSourceId> {
  const embed = providers.adapters.openai.embed;
  if (!embed) throw new Error('no embeddings');
  const { vectors } = await embed({
    model: 'text-embedding-3-small',
    input: clauses.map(([title, text]) => `${title}\n\n${text}`),
    dimensions: 1536,
    signal: new AbortController().signal,
  });
  const sourceId = newId('ks');
  const documentId = newId('kdoc');
  const bytes = new TextEncoder().encode(name);
  await withTenant(actorOf(created).tenant, async (tx) => {
    await tx.insert(knowledgeSources).values({
      id: sourceId,
      orgId: created.orgId,
      workspaceId: created.workspaceId,
      name,
      status: 'indexed',
      docCount: 1,
    });
    await tx.insert(knowledgeDocuments).values({
      id: documentId,
      orgId: created.orgId,
      workspaceId: created.workspaceId,
      sourceId,
      externalId: `${name}.md`,
      title: name,
      checksum: 'a'.repeat(64),
      mediaType: 'text/markdown',
      sizeBytes: bytes.byteLength,
      content: bytes,
    });
    await tx.insert(knowledgeChunks).values(
      clauses.map(([title, text], ordinal) => ({
        id: newId('chk'),
        orgId: created.orgId,
        workspaceId: created.workspaceId,
        sourceId,
        documentId,
        ordinal,
        title,
        text,
        tokens: Math.ceil(text.length / 4),
        embedding: vectors[ordinal] ?? [],
        embeddingModel: 'openai/text-embedding-3-small',
        embeddingDimensions: 1536,
      })),
    );
  });
  return sourceId;
}

describe('testKnowledgeRetrieval', () => {
  let pg: TestPostgres;
  let arvel: SignUpCreated;
  let policies: KnowledgeSourceId;
  let handbook: KnowledgeSourceId;

  beforeAll(async () => {
    pg = await startPostgres({ migrate: runMigrations });
    await configureDatabase({ appUrl: pg.appUrl, ownerUrl: pg.ownerUrl });
    arvel = await signUp('Arvel Apartments');
    policies = await seedSource(arvel, 'Policies', CLAUSES.slice(0, 2).concat([CLAUSES[3]]));
    handbook = await seedSource(arvel, 'Guest handbook', [CLAUSES[2], CLAUSES[4]]);
  }, 600_000);

  afterAll(async () => {
    await closeDatabase();
    await pg?.stop();
  });

  it('embeds with the stored key and returns the top chunks of every source', async () => {
    await connectProvider(
      actorOf(arvel),
      { provider: 'openai', apiKey: OPENAI_KEY, routing: 'eu' },
      { vault, keyTesters: providers.adapters },
    );
    const { deps, keys } = depsWith();
    // Any member may test: a viewer reads what the Knowledge page shows.
    const result = await testKnowledgeRetrieval(
      actorOf(arvel, 'viewer'),
      arvel.workspaceId,
      { query: 'Can I check in early?', sourceId: null },
      deps,
    );
    expect(keys).toEqual([OPENAI_KEY]);
    expect(result.mode).toBe('hybrid');
    expect(result.sourceIds.sort()).toEqual([policies, handbook].sort());
    expect(result.chunks).toHaveLength(4);
    expect(result.chunks[0]?.title).toBe('Check-in policy §2.1');
    expect(JSON.stringify(result)).not.toContain(OPENAI_KEY);
  });

  it('searches one source when asked', async () => {
    const { deps } = depsWith();
    const result = await testKnowledgeRetrieval(
      actorOf(arvel),
      arvel.workspaceId,
      { query: 'Where can I park?', sourceId: handbook },
      deps,
    );
    expect(result.sourceIds).toEqual([handbook]);
    expect(result.chunks.map((c) => c.title)).toEqual(['Parking §6', 'Wi-Fi §4']);
  });

  it('refuses an empty question, another workspace and a removed source', async () => {
    const { deps } = depsWith();
    await expect(
      testKnowledgeRetrieval(
        actorOf(arvel),
        arvel.workspaceId,
        { query: '  ', sourceId: null },
        deps,
      ),
    ).rejects.toThrow(ValidationFailed);
    const other = await signUp('Other');
    await expect(
      testKnowledgeRetrieval(
        actorOf(other),
        arvel.workspaceId,
        { query: 'x', sourceId: null },
        deps,
      ),
    ).rejects.toThrow(NotFound);
    await expect(
      testKnowledgeRetrieval(
        actorOf(other),
        other.workspaceId,
        { query: 'parking', sourceId: handbook },
        deps,
      ),
    ).rejects.toThrow(NotFound);
    const old = await seedSource(arvel, 'Old notes', [CLAUSES[2]]);
    await withTenant(actorOf(arvel).tenant, (tx) =>
      tx
        .update(knowledgeSources)
        .set({ deletedAt: '2026-12-05T10:00:00.000Z' })
        .where(eq(knowledgeSources.id, old)),
    );
    await expect(
      testKnowledgeRetrieval(
        actorOf(arvel),
        arvel.workspaceId,
        { query: 'park', sourceId: old },
        deps,
      ),
    ).rejects.toThrow(NotFound);
  });

  it('matches by words only without the key, or uses the fake embedder when fakes are on', async () => {
    const bare = await signUp('No providers');
    const source = await seedSource(bare, 'Policies', CLAUSES);
    const { deps, keys } = depsWith();
    const words = await testKnowledgeRetrieval(
      actorOf(bare),
      bare.workspaceId,
      { query: 'parking', sourceId: source },
      deps,
    );
    expect(keys).toEqual([]);
    expect(words).toMatchObject({
      mode: 'keyword',
      keywordOnlyModels: ['openai/text-embedding-3-small'],
    });
    expect(words.chunks[0]?.title).toBe('Parking §6');

    const fake = depsWith({ fakeProviders: true });
    const hybrid = await testKnowledgeRetrieval(
      actorOf(bare),
      bare.workspaceId,
      { query: 'parking', sourceId: source },
      fake.deps,
    );
    expect(fake.keys).toEqual(['fake']);
    expect(hybrid.mode).toBe('hybrid');
  });

  it('surfaces provider failures as ProviderError', async () => {
    const { deps } = depsWith({ fail: true });
    await expect(
      testKnowledgeRetrieval(
        actorOf(arvel),
        arvel.workspaceId,
        { query: 'wifi', sourceId: null },
        deps,
      ),
    ).rejects.toThrow(ProviderError);
  });
});
