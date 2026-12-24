// Knowledge sources service against the real migrations and roles (BUILD_PLAN T3.6; SPEC FR-50,
// FR-51, FR-54, SEC-01; D-12, D-95, D-121): adding an upload stores checked files and queues one
// job per document in the same transaction; limits and types are refused before storage;
// re-index moves the generation on; remove needs the typed name, takes the source from agents
// and keeps the row; the embedding model needs a connected provider and providers:manage; roles
// and tenants are kept apart.

import { randomBytes } from 'node:crypto';
import {
  closeDatabase,
  configureDatabase,
  type JobQueue,
  knowledgeChunks,
  knowledgeDocuments,
  knowledgeSources,
  newId,
  orgDataKeyStore,
  runMigrations,
  schema,
  type Tx,
  withTenant,
} from '@weir/db';
import { verify } from '@weir/ledger';
import {
  Conflict,
  Forbidden,
  KNOWLEDGE_COPY,
  NotFound,
  signUpSchema,
  ValidationFailed,
} from '@weir/schemas';
import { scriptedProviders, startPostgres, type TestPostgres } from '@weir/testing';
import { createVault, localKekProvider } from '@weir/vault';
import { and, eq, sql } from 'drizzle-orm';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { workspaceKnowledgeSources } from '../agents/knowledge';
import { createAgent, setAgentAccess } from '../agents/manage';
import { type SignUpCreated, signUpOwner } from '../identity/sign-up';
import { connectProvider } from '../providers/manage';
import type { KnowledgeActor } from './access';
import { testLiveKnowledgeSource } from './live';
import {
  addKnowledgeSource,
  reindexKnowledgeSource,
  removeKnowledgeSource,
  setEmbeddingModel,
} from './manage';
import { knowledgeEmbeddingView, listKnowledgeSources } from './query';

const { ledgerEntries } = schema;
const vault = createVault(localKekProvider(Uint8Array.from(randomBytes(32))), {
  keys: orgDataKeyStore(),
});
const providers = scriptedProviders();
const hashPassword = async (password: string) => `test-hash:${password.length}`;
const text = (s: string) => new TextEncoder().encode(s);

let counter = 0;
async function signUp(organisationName: string): Promise<SignUpCreated> {
  counter += 1;
  const result = await signUpOwner(
    signUpSchema.parse({
      name: 'Morgan West',
      email: `owner${counter}@knowledge.example`,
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

interface Sent {
  queue: string;
  data: Record<string, unknown>;
}

/** Records jobs on the caller's transaction, so a rolled back add leaves none (NFR-04). */
function recordingQueue(): { queue: JobQueue; sent: Sent[] } {
  const sent: Sent[] = [];
  const queue: JobQueue = {
    send: async (tx: Tx, name, data) => {
      await tx.execute(sql`select 1`);
      sent.push({ queue: name, data });
      return `job-${sent.length}`;
    },
    schedule: async () => {
      throw new Error('not used');
    },
    cancelQueued: async () => 0,
  };
  return { queue, sent };
}

async function ledgerOf(created: SignUpCreated, id: string) {
  return withTenant(actorOf(created).tenant, (tx) =>
    tx
      .select({
        type: ledgerEntries.type,
        summary: ledgerEntries.summary,
        payload: ledgerEntries.payload,
      })
      .from(ledgerEntries)
      .where(
        and(
          eq(ledgerEntries.workspaceId, created.workspaceId),
          sql`${ledgerEntries.subject}->>'id' = ${id}`,
        ),
      )
      .orderBy(ledgerEntries.seq),
  );
}

describe('knowledge sources service', () => {
  let pg: TestPostgres;
  let acme: SignUpCreated;
  let bravo: SignUpCreated;

  beforeAll(async () => {
    pg = await startPostgres({ migrate: runMigrations });
    await configureDatabase({ appUrl: pg.appUrl, ownerUrl: pg.ownerUrl });
    acme = await signUp('Arvel Apartments');
    bravo = await signUp('Bravo Stays');
  });

  afterAll(async () => {
    await closeDatabase();
    await pg?.stop();
  });

  it('adds an upload, stores each distinct file once and queues one job per document', async () => {
    const { queue, sent } = recordingQueue();
    const owner = actorOf(acme);
    const { id } = await addKnowledgeSource(
      owner,
      acme.workspaceId,
      {
        name: '  Check-in and check-out policy ',
        files: [
          { name: 'Check-in policy.md', bytes: text('# Check-in\n\nFrom 15:00.') },
          { name: 'Check-out policy.md', bytes: text('# Check-out\n\nBy 11:00.') },
          { name: 'copy.md', bytes: text('# Check-in\n\nFrom 15:00.') },
        ],
      },
      { queue },
    );
    expect(sent).toHaveLength(2);
    expect(sent.every((s) => s.queue === 'knowledge.ingest')).toBe(true);
    expect(sent.map((s) => s.data)).toEqual([
      { sourceId: id, documentId: expect.stringMatching(/^kdoc_/), generation: 1 },
      { sourceId: id, documentId: expect.stringMatching(/^kdoc_/), generation: 1 },
    ]);
    const [row] = await listKnowledgeSources(owner, acme.workspaceId);
    expect(row).toMatchObject({
      id,
      name: 'Check-in and check-out policy',
      kind: 'upload',
      status: 'indexing',
      docCount: 2,
      chunkCount: 0,
      failedCount: 0,
      usedBy: [],
    });
    expect(row?.documents.map((d) => [d.title, d.fileName, d.mediaType, d.status])).toEqual([
      ['Check-in policy', 'Check-in policy.md', 'text/markdown', 'queued'],
      ['Check-out policy', 'Check-out policy.md', 'text/markdown', 'queued'],
    ]);
    const ledger = await ledgerOf(acme, id);
    expect(ledger).toHaveLength(1);
    expect(ledger[0]).toMatchObject({
      type: 'knowledge.added',
      summary: 'Check-in and check-out policy added: 2 files',
    });
    expect(JSON.stringify(ledger[0]?.payload)).not.toContain('15:00');

    await expect(
      addKnowledgeSource(
        owner,
        acme.workspaceId,
        { name: 'check-in AND check-out policy', files: [{ name: 'a.txt', bytes: text('a') }] },
        { queue },
      ),
    ).rejects.toThrow(new Conflict(KNOWLEDGE_COPY.nameTaken));
    expect(sent).toHaveLength(2);
  });

  it('refuses bad uploads before storing anything', async () => {
    const { queue, sent } = recordingQueue();
    const owner = actorOf(acme);
    const add = (name: string, files: { name: string; bytes: Uint8Array }[]) =>
      addKnowledgeSource(owner, acme.workspaceId, { name, files }, { queue });
    const message = async (promise: Promise<unknown>) => {
      try {
        await promise;
      } catch (error) {
        if (error instanceof ValidationFailed) return error.issues[0]?.message;
        throw error;
      }
      throw new Error('expected a validation failure');
    };
    expect(await message(add('Empty', []))).toBe(KNOWLEDGE_COPY.noFiles);
    expect(await message(add('', [{ name: 'a.md', bytes: text('a') }]))).toBe(
      KNOWLEDGE_COPY.nameRequired,
    );
    expect(await message(add('Exe', [{ name: 'run.exe', bytes: text('MZ') }]))).toBe(
      'run.exe is not a supported file type. Use txt, md, html, pdf or docx.',
    );
    expect(await message(add('Fake', [{ name: 'fake.pdf', bytes: text('hello') }]))).toBe(
      'fake.pdf does not match its file type.',
    );
    const many = Array.from({ length: 11 }, (_, i) => ({ name: `${i}.md`, bytes: text(`${i}`) }));
    expect(await message(add('Many', many))).toBe(KNOWLEDGE_COPY.tooManyFiles);
    const big = Array.from({ length: 3 }, (_, i) => ({
      name: `${i}.txt`,
      bytes: new Uint8Array(8 * 1024 * 1024).fill(97 + i),
    }));
    expect(await message(add('Big', big))).toBe(KNOWLEDGE_COPY.uploadTooLarge);
    expect(sent).toHaveLength(0);
    const names = (await listKnowledgeSources(owner, acme.workspaceId)).map((s) => s.name);
    expect(names).not.toContain('Fake');
  });

  it('re-indexes an upload with a new generation', async () => {
    const { queue, sent } = recordingQueue();
    const owner = actorOf(acme);
    const { id } = await addKnowledgeSource(
      owner,
      acme.workspaceId,
      { name: 'House rules', files: [{ name: 'House rules.md', bytes: text('Quiet.') }] },
      { queue },
    );
    await withTenant(owner.tenant, (tx) =>
      tx
        .update(knowledgeDocuments)
        .set({ status: 'failed', error: 'embedding_failed', progress: 100 })
        .where(eq(knowledgeDocuments.sourceId, id)),
    );
    await reindexKnowledgeSource(owner, acme.workspaceId, id, { queue });
    expect(sent.map((s) => s.data.generation)).toEqual([1, 2]);
    const [doc] = await withTenant(owner.tenant, (tx) =>
      tx
        .select({
          status: knowledgeDocuments.status,
          error: knowledgeDocuments.error,
          generation: knowledgeDocuments.generation,
        })
        .from(knowledgeDocuments)
        .where(eq(knowledgeDocuments.sourceId, id)),
    );
    expect(doc).toEqual({ status: 'queued', error: null, generation: 2 });
    expect((await ledgerOf(acme, id)).map((e) => [e.type, e.summary])).toEqual([
      ['knowledge.added', 'House rules added: 1 file'],
      ['knowledge.reindexed', 'House rules re-index requested'],
    ]);
    await expect(
      reindexKnowledgeSource(owner, acme.workspaceId, 'ks_nope', { queue }),
    ).rejects.toBeInstanceOf(NotFound);
  });

  it('removes a source with the typed name, taking it from agents and keeping the row', async () => {
    const { queue } = recordingQueue();
    const owner = actorOf(acme);
    await connectProvider(
      owner,
      { provider: 'anthropic', apiKey: 'test-key-anthropic-0123456789abcdef', routing: 'eu' },
      { vault, keyTesters: providers.adapters },
    );
    const { id } = await addKnowledgeSource(
      owner,
      acme.workspaceId,
      {
        name: 'Cancellation and refund policy',
        files: [{ name: 'Refunds.md', bytes: text('Refunds.') }],
      },
      { queue },
    );
    const agent = await createAgent(owner, acme.workspaceId, {
      name: 'Revenue and Billing',
      purpose: 'Assesses refunds.',
      provider: 'anthropic',
      model: 'claude-haiku-5-5',
    });
    await setAgentAccess(owner, acme.workspaceId, agent.id, {
      expectedUpdatedAt: agent.updatedAt,
      contractIds: [],
      knowledgeSourceIds: [id],
      subscribes: [],
    });
    const before = (await listKnowledgeSources(owner, acme.workspaceId)).find((s) => s.id === id);
    expect(before?.usedBy).toEqual([{ id: agent.id, name: 'Revenue and Billing' }]);

    await expect(
      removeKnowledgeSource(owner, acme.workspaceId, id, 'Cancellation policy'),
    ).rejects.toBeInstanceOf(ValidationFailed);
    await expect(
      removeKnowledgeSource(actorOf(acme, 'viewer'), acme.workspaceId, id, 'x'),
    ).rejects.toBeInstanceOf(Forbidden);
    const removed = await removeKnowledgeSource(
      owner,
      acme.workspaceId,
      id,
      'Cancellation and refund policy',
    );
    expect(removed.agents).toEqual(['Revenue and Billing']);
    const rows = await listKnowledgeSources(owner, acme.workspaceId);
    expect(rows.map((s) => s.id)).not.toContain(id);
    const catalog = await withTenant(owner.tenant, (tx) =>
      workspaceKnowledgeSources.list(tx, acme.workspaceId),
    );
    expect(catalog.map((s) => s.id)).not.toContain(id);
    const [kept] = await withTenant(owner.tenant, (tx) =>
      tx
        .select({ name: knowledgeSources.name, deletedAt: knowledgeSources.deletedAt })
        .from(knowledgeSources)
        .where(eq(knowledgeSources.id, id)),
    );
    expect(kept?.name).toBe('Cancellation and refund policy');
    expect(kept?.deletedAt).not.toBeNull();
    const docs = await withTenant(owner.tenant, (tx) =>
      tx
        .select({ id: knowledgeDocuments.id })
        .from(knowledgeDocuments)
        .where(eq(knowledgeDocuments.sourceId, id)),
    );
    expect(docs).toEqual([]);
    const last = (await ledgerOf(acme, id)).at(-1);
    expect(last).toMatchObject({
      type: 'knowledge.removed',
      summary: 'Cancellation and refund policy removed',
      payload: { agents: [agent.id], documents: 1 },
    });
    await expect(
      removeKnowledgeSource(owner, acme.workspaceId, id, 'Cancellation and refund policy'),
    ).rejects.toBeInstanceOf(NotFound);

    // The name is free again once removed.
    await addKnowledgeSource(
      owner,
      acme.workspaceId,
      {
        name: 'Cancellation and refund policy',
        files: [{ name: 'Refunds.md', bytes: text('Refunds.') }],
      },
      { queue },
    );
    expect((await verify(owner.tenant, acme.workspaceId)).ok).toBe(true);
  });

  it('chooses the embedding model among connected providers, for providers:manage only', async () => {
    const owner = actorOf(bravo);
    expect(await knowledgeEmbeddingView(owner, bravo.workspaceId)).toEqual({
      setting: null,
      effective: null,
      available: [],
    });
    await expect(
      setEmbeddingModel(owner, bravo.workspaceId, {
        provider: 'openai',
        model: 'text-embedding-3-small',
      }),
    ).rejects.toThrow(ValidationFailed);
    await connectProvider(
      owner,
      { provider: 'openai', apiKey: 'test-key-openai-0123456789abcdef', routing: 'eu' },
      { vault, keyTesters: providers.adapters },
    );
    expect((await knowledgeEmbeddingView(owner, bravo.workspaceId)).effective).toMatchObject({
      provider: 'openai',
      model: 'text-embedding-3-small',
      automatic: true,
    });
    await expect(
      setEmbeddingModel(actorOf(bravo, 'builder'), bravo.workspaceId, {
        provider: 'openai',
        model: 'text-embedding-3-small',
      }),
    ).rejects.toBeInstanceOf(Forbidden);
    await expect(
      setEmbeddingModel(owner, bravo.workspaceId, { provider: 'openai', model: 'ada' }),
    ).rejects.toBeInstanceOf(ValidationFailed);
    await setEmbeddingModel(owner, bravo.workspaceId, {
      provider: 'openai',
      model: 'text-embedding-3-small',
    });
    const view = await knowledgeEmbeddingView(owner, bravo.workspaceId);
    expect(view).toMatchObject({
      setting: { provider: 'openai', model: 'text-embedding-3-small' },
      effective: { provider: 'openai', automatic: false },
      available: ['openai'],
    });
    const changes = await withTenant(owner.tenant, (tx) =>
      tx
        .select({ summary: ledgerEntries.summary, payload: ledgerEntries.payload })
        .from(ledgerEntries)
        .where(eq(ledgerEntries.type, 'org.updated')),
    );
    expect(changes.at(-1)).toMatchObject({
      summary: 'Embedding model changed',
      payload: { after: { embeddingProvider: 'openai', embeddingModel: 'text-embedding-3-small' } },
    });
    await setEmbeddingModel(owner, bravo.workspaceId, { provider: null, model: null });
    expect((await knowledgeEmbeddingView(owner, bravo.workspaceId)).setting).toBeNull();
  });

  it('flags sources whose chunks are mixed or not from the current embedding model', async () => {
    const cobalt = await signUp('Cobalt Lets');
    const owner = actorOf(cobalt);
    const { queue } = recordingQueue();
    await connectProvider(
      owner,
      { provider: 'openai', apiKey: 'test-key-openai-0123456789abcdef', routing: 'eu' },
      { vault, keyTesters: providers.adapters },
    );
    const OPENAI = 'openai/text-embedding-3-small';
    const MISTRAL = 'mistral/mistral-embed';
    /** An upload indexed with one model per file, as the ingest worker leaves it. */
    /** `null` is a keyword-only chunk, indexed with no embedding provider (D-207). */
    const indexed = async (name: string, models: (string | null)[]) => {
      const { id } = await addKnowledgeSource(
        owner,
        cobalt.workspaceId,
        { name, files: models.map((_, i) => ({ name: `${i}.md`, bytes: text(`# ${name} ${i}`) })) },
        { queue },
      );
      await withTenant(owner.tenant, async (tx) => {
        const docs = await tx
          .select({ id: knowledgeDocuments.id })
          .from(knowledgeDocuments)
          .where(eq(knowledgeDocuments.sourceId, id))
          .orderBy(knowledgeDocuments.externalId);
        for (const [i, doc] of docs.entries()) {
          const model = models[i] === undefined ? OPENAI : models[i];
          const dimensions = model === null ? null : model === MISTRAL ? 1024 : 1536;
          await tx.insert(knowledgeChunks).values({
            id: newId('chk'),
            orgId: cobalt.orgId,
            workspaceId: cobalt.workspaceId,
            sourceId: id,
            documentId: doc.id,
            ordinal: 0,
            title: name,
            text: 'Text.',
            tokens: 1,
            embedding:
              model === null ? null : Array.from({ length: 1536 }, (_, j) => (j === 0 ? 1 : 0)),
            embeddingModel: model,
            embeddingDimensions: dimensions,
          });
        }
        await tx
          .update(knowledgeDocuments)
          .set({ status: 'indexed', progress: 100, chunkCount: 1 })
          .where(eq(knowledgeDocuments.sourceId, id));
        const first = models[0] === undefined ? OPENAI : models[0];
        await tx
          .update(knowledgeSources)
          .set({
            status: 'indexed',
            progress: 100,
            chunkCount: models.length,
            embeddingModel: first,
            embeddingDimensions: first === null ? null : first === MISTRAL ? 1024 : 1536,
          })
          .where(eq(knowledgeSources.id, id));
      });
      return id;
    };
    const current = await indexed('Current', [OPENAI]);
    const old = await indexed('Old model', [MISTRAL]);
    const mixed = await indexed('Mixed', [OPENAI, MISTRAL]);
    const keyword = await indexed('Keyword only', [null]);
    const fresh = await addKnowledgeSource(
      owner,
      cobalt.workspaceId,
      { name: 'Not indexed yet', files: [{ name: 'n.md', bytes: text('# N') }] },
      { queue },
    );
    const flags = async () =>
      Object.fromEntries(
        (await listKnowledgeSources(owner, cobalt.workspaceId)).map((r) => [r.id, r.needsReindex]),
      );
    expect(await flags()).toEqual({
      [current]: false,
      [old]: true,
      [mixed]: true,
      [keyword]: true,
      [fresh.id]: false,
    });
    // D-207: a keyword-only source says so, and needs a re-index now that OpenAI can embed.
    expect(
      Object.fromEntries(
        (await listKnowledgeSources(owner, cobalt.workspaceId)).map((r) => [r.id, r.keywordOnly]),
      ),
    ).toEqual({
      [current]: false,
      [old]: false,
      [mixed]: false,
      [keyword]: true,
      [fresh.id]: false,
    });

    // While a pass runs the flag waits for its result.
    await withTenant(owner.tenant, (tx) =>
      tx.update(knowledgeSources).set({ status: 'indexing' }).where(eq(knowledgeSources.id, old)),
    );
    expect((await flags())[old]).toBe(false);
  });

  it('keeps roles and tenants apart', async () => {
    const { queue } = recordingQueue();
    await expect(
      addKnowledgeSource(
        actorOf(acme, 'viewer'),
        acme.workspaceId,
        { name: 'X', files: [{ name: 'x.md', bytes: text('x') }] },
        { queue },
      ),
    ).rejects.toBeInstanceOf(Forbidden);
    await expect(listKnowledgeSources(actorOf(bravo), acme.workspaceId)).rejects.toBeInstanceOf(
      NotFound,
    );
    const theirs = await listKnowledgeSources(actorOf(bravo), bravo.workspaceId);
    expect(theirs).toEqual([]);
    const [mine] = await listKnowledgeSources(actorOf(acme), acme.workspaceId);
    if (!mine) throw new Error('no source');
    await expect(
      reindexKnowledgeSource(actorOf(bravo), bravo.workspaceId, mine.id, { queue }),
    ).rejects.toBeInstanceOf(NotFound);
  });

  it('tests a live source connection without reading a record (D-22, D-190)', async () => {
    const owner = actorOf(acme);
    const live = newId('ks');
    await withTenant(owner.tenant, (tx) =>
      tx.insert(knowledgeSources).values({
        id: live,
        orgId: acme.orgId,
        workspaceId: acme.workspaceId,
        name: 'Reservations (live lookup)',
        kind: 'live',
        plugin: 'PMS connector',
        config: { connector: 'pms', object: 'reservation', key: '{{ event.data.reservationId }}' },
        status: 'connected',
        progress: 100,
        createdBy: acme.userId,
      }),
    );
    expect(await testLiveKnowledgeSource(owner, acme.workspaceId, live)).toEqual({
      healthy: true,
      plugin: 'PMS connector',
      connector: 'pms',
      object: 'reservation',
    });

    // The app role cannot change a source's config, so a second, misconfigured source.
    const broken = newId('ks');
    await withTenant(owner.tenant, (tx) =>
      tx.insert(knowledgeSources).values({
        id: broken,
        orgId: acme.orgId,
        workspaceId: acme.workspaceId,
        name: 'Contacts (live lookup)',
        kind: 'live',
        plugin: 'CRM connector',
        config: { connector: 'crm', object: 'contact', key: '{{ event.data.contactId }}' },
        status: 'connected',
        progress: 100,
        createdBy: acme.userId,
      }),
    );
    expect(await testLiveKnowledgeSource(owner, acme.workspaceId, broken)).toEqual({
      healthy: false,
      plugin: 'CRM connector',
      reason: KNOWLEDGE_COPY.liveUnknownConnector,
    });

    const upload = (await listKnowledgeSources(owner, acme.workspaceId)).find(
      (source) => source.kind === 'upload',
    );
    if (!upload) throw new Error('no upload source');
    await expect(
      testLiveKnowledgeSource(owner, acme.workspaceId, upload.id),
    ).rejects.toBeInstanceOf(Conflict);
    await expect(
      testLiveKnowledgeSource(actorOf(acme, 'viewer'), acme.workspaceId, live),
    ).rejects.toBeInstanceOf(Forbidden);
    await expect(
      testLiveKnowledgeSource(actorOf(bravo), bravo.workspaceId, live),
    ).rejects.toBeInstanceOf(NotFound);
  });
});
