// SharePoint knowledge sources against the real migrations and roles, with a fake Microsoft Graph
// (SPEC FR-50, FR-51, FR-54, FR-55; D-250, D-251): finding a site with an Entra app, connecting a
// library and a folder with the secret sealed, the first full sync in pages, change syncs with
// delta links (changed, added, deleted and re-shared files), throttling with Retry-After, an
// expired delta link, a deleted folder swept by the next full round, files the app may not read
// kept without content and never retrieved, failures that stop the schedule until "Sync now",
// re-index, removal with the connection, roles and tenants kept apart.

import { randomBytes } from 'node:crypto';
import {
  closeDatabase,
  configureDatabase,
  type JobQueue,
  knowledgeChunks,
  knowledgeDocuments,
  knowledgeSharepoint,
  knowledgeSources,
  orgDataKeyStore,
  runMigrations,
  schema,
  type Tx,
  withTenant,
} from '@weir/db';
import { ingestDocument, readDocument, retrieve } from '@weir/knowledge';
import { verify } from '@weir/ledger';
import {
  Forbidden,
  KNOWLEDGE_COPY,
  type KnowledgeIngestJob,
  NotFound,
  SHAREPOINT_COPY,
  signUpSchema,
  ValidationFailed,
} from '@weir/schemas';
import { createFakeGraph, type FakeGraph, startPostgres, type TestPostgres } from '@weir/testing';
import { createVault, localKekProvider } from '@weir/vault';
import { and, asc, eq, sql } from 'drizzle-orm';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { type SignUpCreated, signUpOwner } from '../identity/sign-up';
import type { KnowledgeActor } from './access';
import { reindexKnowledgeSource, removeKnowledgeSource } from './manage';
import { listKnowledgeSources } from './query';
import {
  connectSharepointSource,
  inspectSharepointSite,
  syncKnowledgeSourceNow,
} from './sharepoint';
import {
  knowledgeSyncTargets,
  type SharepointSyncOutcome,
  syncSharepointSource,
} from './sharepoint-sync';

const { ledgerEntries } = schema;
const vault = createVault(localKekProvider(Uint8Array.from(randomBytes(32))), {
  keys: orgDataKeyStore(),
});
const hashPassword = async (password: string) => `test-hash:${password.length}`;

const TENANT_ID = '0d3f5c1e-1111-4222-8333-944455556666';
const CLIENT_ID = '7a1b2c3d-4e5f-4061-8728-394a5b6c7d8e';
const SECRET = 'Q~fake.client-secret_value-0001';
const HOST = 'contoso.sharepoint.com';
const SITE_URL = `https://${HOST}/sites/policies/Shared%20Documents/Forms/AllItems.aspx`;
const DOCS = 'b!lib1';
const POLICIES = 'b!lib2';

let counter = 0;
async function signUp(organisationName: string): Promise<SignUpCreated> {
  counter += 1;
  const result = await signUpOwner(
    signUpSchema.parse({
      name: 'Morgan West',
      email: `owner${counter}@sharepoint.example`,
      password: 'correct horse battery staple',
      organisationName,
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
  singletonKey?: string;
}

function recordingQueue(): { queue: JobQueue; sent: Sent[] } {
  const sent: Sent[] = [];
  const queue: JobQueue = {
    send: async (tx: Tx, name, data, options) => {
      await tx.execute(sql`select 1`);
      sent.push({
        queue: name,
        data,
        ...(options?.singletonKey ? { singletonKey: options.singletonKey } : {}),
      });
      return `job-${sent.length}`;
    },
    schedule: async () => {
      throw new Error('not used');
    },
    cancelQueued: async () => 0,
  };
  return { queue, sent };
}

function graphFor(): FakeGraph {
  return createFakeGraph({
    tenantId: TENANT_ID,
    clientId: CLIENT_ID,
    clientSecret: SECRET,
    siteHost: HOST,
    sitePath: '/sites/policies',
    siteName: 'Guest policies',
    libraries: [
      { id: DOCS, name: 'Documents' },
      { id: POLICIES, name: 'Policies' },
    ],
    // Small pages, so a round spans several pages and jobs.
    pageSize: 2,
  });
}

const credentials = { tenantId: TENANT_ID, clientId: CLIENT_ID, clientSecret: SECRET };

describe('SharePoint knowledge sources', () => {
  let pg: TestPostgres;
  let acme: SignUpCreated;
  let bravo: SignUpCreated;
  let graph: FakeGraph;
  let sourceId: string;
  const { queue, sent } = recordingQueue();
  let now = new Date('2026-12-08T09:00:00Z');
  const clock = { now: () => now };
  const advance = (minutes: number) => {
    now = new Date(now.getTime() + minutes * 60_000);
  };

  const deps = () => ({ vault, queue, fetch: graph.fetch, now: clock.now });
  const syncDeps = () => ({ vault, queue, fetch: graph.fetch, clock });

  /** Runs jobs until the round ends (as the engine's chain does). */
  async function syncUntilSettled(): Promise<SharepointSyncOutcome> {
    const target = { orgId: acme.orgId, workspaceId: acme.workspaceId, sourceId } as const;
    for (let job = 0; job < 20; job += 1) {
      const outcome = await syncSharepointSource(target as never, syncDeps());
      if (outcome.status !== 'more') return outcome;
    }
    throw new Error('the sync did not settle');
  }

  /** Runs the ingest jobs sent so far that have not run yet (keyword only, D-207). */
  let ingested = 0;
  async function runIngest(): Promise<void> {
    const jobs = sent.filter((s) => s.queue === 'knowledge.ingest');
    for (const job of jobs.slice(ingested)) {
      await ingestDocument(
        job.data as unknown as KnowledgeIngestJob,
        { readDocument, embedderFor: async () => null, now: () => clock.now().toISOString() },
        { lastAttempt: true, signal: new AbortController().signal },
      );
    }
    ingested = jobs.length;
  }

  const documents = () =>
    withTenant(actorOf(acme).tenant, (tx) =>
      tx
        .select({
          id: knowledgeDocuments.id,
          externalId: knowledgeDocuments.externalId,
          title: knowledgeDocuments.title,
          path: knowledgeDocuments.path,
          status: knowledgeDocuments.status,
          error: knowledgeDocuments.error,
          acl: knowledgeDocuments.acl,
          hasContent: sql<boolean>`${knowledgeDocuments.content} is not null`,
          synced: knowledgeDocuments.synced,
          externalVersion: knowledgeDocuments.externalVersion,
        })
        .from(knowledgeDocuments)
        .where(eq(knowledgeDocuments.sourceId, sourceId as never))
        .orderBy(asc(knowledgeDocuments.title)),
    );

  const connection = () =>
    withTenant(actorOf(acme).tenant, async (tx) => {
      const [row] = await tx
        .select()
        .from(knowledgeSharepoint)
        .where(eq(knowledgeSharepoint.sourceId, sourceId as never));
      return row;
    });

  const ledgerOf = (id: string) =>
    withTenant(actorOf(acme).tenant, (tx) =>
      tx
        .select({ type: ledgerEntries.type, payload: ledgerEntries.payload })
        .from(ledgerEntries)
        .where(
          and(
            eq(ledgerEntries.workspaceId, acme.workspaceId),
            sql`${ledgerEntries.subject}->>'id' = ${id}`,
          ),
        )
        .orderBy(ledgerEntries.seq),
    );

  const search = async (query: string) => {
    const result = await retrieve(
      actorOf(acme).tenant,
      { workspaceId: acme.workspaceId, sourceIds: [sourceId], query, topK: 5 },
      { embed: async () => null },
      { signal: new AbortController().signal },
    );
    return result.chunks.map((c) => c.documentTitle);
  };

  beforeAll(async () => {
    pg = await startPostgres({ migrate: runMigrations });
    await configureDatabase({ appUrl: pg.appUrl, ownerUrl: pg.ownerUrl });
    acme = await signUp('Arvel Apartments');
    bravo = await signUp('Bravo Stays');
    graph = graphFor();
    graph.putFile(DOCS, {
      id: 'CHECKIN',
      name: 'Check-in.md',
      content: '# Check-in\n\nGuests may check in from noon on the day of arrival.',
    });
    graph.putFile(DOCS, {
      id: 'HR',
      name: 'Salaries.md',
      content: '# Salaries\n\nConfidential pay bands.',
      forbidden: true,
    });
    graph.putFile(DOCS, {
      id: 'BIG',
      name: 'Archive.txt',
      content: new Uint8Array(11 * 1024 * 1024).fill(65),
    });
    graph.putFile(DOCS, { id: 'SHEET', name: 'Rates.xlsx', content: 'not read' });
    graph.addFolder(POLICIES, { id: 'GUESTS', name: 'Guests' });
    graph.addFolder(POLICIES, { id: 'STAFF', name: 'Staff' });
    graph.addFolder(POLICIES, { id: 'OLD', name: 'Old', parentId: 'GUESTS' });
    graph.putFile(POLICIES, {
      id: 'WIFI',
      name: 'Wifi.txt',
      content: 'The wifi password is on the fridge door.',
      parentId: 'GUESTS',
    });
    graph.putFile(POLICIES, {
      id: 'PARKING',
      name: 'Parking.txt',
      content: 'Parking is free on Sundays only.',
      parentId: 'OLD',
    });
    graph.putFile(POLICIES, {
      id: 'ROTA',
      name: 'Rota.txt',
      content: 'Staff rota for December.',
      parentId: 'STAFF',
    });
  });

  afterAll(async () => {
    await closeDatabase();
    await pg?.stop();
  });

  it('finds the site and its libraries with the app, and says why when it cannot', async () => {
    const found = await inspectSharepointSite(
      actorOf(acme),
      acme.workspaceId,
      { ...credentials, siteUrl: SITE_URL },
      deps(),
    );
    expect(found).toEqual({
      siteName: 'Guest policies',
      siteUrl: `https://${HOST}/sites/policies`,
      libraries: [
        { id: DOCS, name: 'Documents' },
        { id: POLICIES, name: 'Policies' },
      ],
    });
    await expect(
      inspectSharepointSite(
        actorOf(acme),
        acme.workspaceId,
        { ...credentials, clientSecret: 'Q~a-wrong-secret-value-0002', siteUrl: SITE_URL },
        deps(),
      ),
    ).rejects.toMatchObject({ issues: [{ message: SHAREPOINT_COPY.credentialsRefused }] });
    await expect(
      inspectSharepointSite(
        actorOf(acme),
        acme.workspaceId,
        { ...credentials, siteUrl: 'https://evil.example/sites/policies' },
        deps(),
      ),
    ).rejects.toBeInstanceOf(ValidationFailed);
    await expect(
      inspectSharepointSite(
        actorOf(acme, 'viewer'),
        acme.workspaceId,
        { ...credentials, siteUrl: SITE_URL },
        deps(),
      ),
    ).rejects.toBeInstanceOf(Forbidden);
    // Only Microsoft's hosts were called.
    expect(new Set(graph.calls.map((c) => new URL(c.url).hostname))).toEqual(
      new Set(['login.microsoftonline.com', 'graph.microsoft.com']),
    );
  });

  it('connects a library and a folder, seals the secret and queues the first sync', async () => {
    await expect(
      connectSharepointSource(
        actorOf(acme),
        acme.workspaceId,
        {
          name: 'Policies',
          ...credentials,
          siteUrl: SITE_URL,
          targets: [{ libraryId: POLICIES, folder: 'Nowhere' }],
        },
        deps(),
      ),
    ).rejects.toMatchObject({
      issues: [{ path: 'targets.0.folder', message: SHAREPOINT_COPY.folderNotFound('Nowhere') }],
    });

    const { id } = await connectSharepointSource(
      actorOf(acme),
      acme.workspaceId,
      {
        name: 'Policies',
        ...credentials,
        siteUrl: SITE_URL,
        targets: [
          { libraryId: DOCS, folder: null },
          { libraryId: POLICIES, folder: '/Guests/' },
        ],
      },
      deps(),
    );
    sourceId = id;
    const row = await connection();
    expect(row).toMatchObject({
      directoryId: TENANT_ID,
      clientId: CLIENT_ID,
      siteHost: HOST,
      syncStatus: 'idle',
      targets: [
        { libraryId: DOCS, libraryName: 'Documents', folderId: null, folderPath: null },
        { libraryId: POLICIES, libraryName: 'Policies', folderId: 'GUESTS', folderPath: 'Guests' },
      ],
    });
    expect(row?.secretEnc).toMatch(/^cv\d+\./);
    expect(row?.secretEnc).not.toContain(SECRET);
    expect(sent.at(-1)).toMatchObject({
      queue: 'knowledge.sync_source',
      data: { sourceId: id },
      singletonKey: id,
    });
    const [listed] = await listKnowledgeSources(actorOf(acme), acme.workspaceId);
    expect(listed).toMatchObject({
      kind: 'plugin',
      plugin: 'SharePoint',
      status: 'indexing',
      sync: { status: 'idle', siteName: 'Guest policies', lastSyncedAt: null },
    });
    expect(JSON.stringify(listed)).not.toContain(SECRET);
    expect(JSON.stringify(listed)).not.toContain('secret');
    expect((await ledgerOf(id)).map((e) => e.type)).toEqual(['knowledge.added']);
  });

  it('reads every file in scope on the first sync, in pages, and mirrors permissions', async () => {
    const outcome = await syncUntilSettled();
    expect(outcome).toEqual({ status: 'done', changed: true });
    const docs = await documents();
    expect(docs.map((d) => [d.title, d.status, d.error, d.hasContent])).toEqual([
      ['Archive', 'failed', 'too_large', false],
      ['Check-in', 'queued', null, true],
      ['Parking', 'queued', null, true],
      ['Salaries', 'failed', 'no_access', false],
      ['Wifi', 'queued', null, true],
    ]);
    const salaries = docs.find((d) => d.title === 'Salaries');
    expect(salaries?.acl).toMatchObject({ readable: false, source: 'sharepoint' });
    const checkin = docs.find((d) => d.title === 'Check-in');
    expect(checkin?.acl).toMatchObject({
      readable: true,
      permissions: [{ roles: ['read'], kind: 'site_group', id: '5', inherited: true }],
    });
    expect(JSON.stringify(checkin?.acl)).not.toContain('Visitors');
    expect(checkin?.path).toBe('Documents/Check-in.md');
    expect(checkin?.externalId).toBe(`${DOCS}/CHECKIN`);

    const row = await connection();
    expect(row).toMatchObject({
      syncStatus: 'idle',
      syncError: null,
      lastSyncedAt: now.toISOString(),
      nextSyncAt: new Date(now.getTime() + 60 * 60_000).toISOString(),
      stats: { added: 3, updated: 0, removed: 0, noAccess: 1, skipped: 1 },
    });
    // The 11 MB file was never downloaded, and downloads carried no bearer token.
    const downloads = graph.calls.filter((c) => c.url.includes('download.aspx'));
    expect(downloads.map((c) => new URL(c.url).searchParams.get('UniqueId')).sort()).toEqual([
      'CHECKIN',
      'PARKING',
      'WIFI',
    ]);
    expect(downloads.every((c) => !c.auth)).toBe(true);
    expect(new Set(graph.calls.map((c) => new URL(c.url).hostname))).toEqual(
      new Set(['login.microsoftonline.com', 'graph.microsoft.com', HOST]),
    );

    await runIngest();
    const [listed] = await listKnowledgeSources(actorOf(acme), acme.workspaceId);
    expect(listed).toMatchObject({ status: 'indexed', docCount: 5, failedCount: 2 });
    expect(listed?.sync).toMatchObject({ status: 'idle', stats: { added: 3 } });
    expect(listed?.documents.map((d) => d.fileName)).toContain('Documents/Check-in.md');
    expect(await search('noon arrival')).toEqual(['Check-in']);
    expect(await search('confidential pay')).toEqual([]);
    expect((await ledgerOf(sourceId)).map((e) => e.type)).toEqual([
      'knowledge.added',
      'knowledge.synced',
    ]);
  });

  it('syncs only what changed: changed, added, deleted, moved out and re-shared files', async () => {
    advance(61);
    const before = graph.calls.filter((c) => c.url.includes('download.aspx')).length;
    graph.putFile(DOCS, {
      id: 'CHECKIN',
      name: 'Check-in.md',
      content: '# Check-in\n\nGuests may check in from 2pm on the day of arrival.',
    });
    graph.putFile(DOCS, {
      id: 'LATE',
      name: 'Late checkout.md',
      content: 'Late checkout costs 20 pounds.',
    });
    graph.deleteItem(POLICIES, 'WIFI');
    graph.move(POLICIES, 'PARKING', 'STAFF');
    graph.share(DOCS, 'HR', [
      { roles: ['write'], grantedToV2: { user: { id: 'aad-1', displayName: 'A Person' } } },
    ]);

    expect(await syncUntilSettled()).toEqual({ status: 'done', changed: true });
    const downloads = graph.calls.filter((c) => c.url.includes('download.aspx')).slice(before);
    expect(downloads.map((c) => new URL(c.url).searchParams.get('UniqueId')).sort()).toEqual([
      'CHECKIN',
      'LATE',
    ]);
    const docs = await documents();
    expect(docs.map((d) => [d.title, d.status])).toEqual([
      ['Archive', 'failed'],
      ['Check-in', 'queued'],
      ['Late checkout', 'queued'],
      ['Salaries', 'failed'],
    ]);
    expect(docs.find((d) => d.title === 'Salaries')?.acl).toMatchObject({
      readable: false,
      permissions: [{ roles: ['write'], kind: 'user', id: 'aad-1' }],
    });
    expect((await connection())?.stats).toEqual({
      added: 1,
      updated: 1,
      removed: 2,
      noAccess: 0,
      skipped: 0,
    });
    await runIngest();
    expect(await search('2pm arrival')).toEqual(['Check-in']);
    expect(await search('noon')).toEqual([]);
  });

  it('waits when Microsoft throttles, then goes on where it stopped', async () => {
    advance(61);
    graph.putFile(DOCS, {
      id: 'TOWELS',
      name: 'Towels.md',
      content: 'Fresh towels every three days.',
    });
    graph.throttle(1, 7);
    const target = { orgId: acme.orgId, workspaceId: acme.workspaceId, sourceId };
    expect(await syncSharepointSource(target as never, syncDeps())).toEqual({
      status: 'throttled',
      retryAfterSeconds: 7,
    });
    expect((await connection())?.syncStatus).toBe('syncing');
    expect(await syncUntilSettled()).toEqual({ status: 'done', changed: true });
    expect((await documents()).map((d) => d.title)).toContain('Towels');
  });

  it('reads a library in full again when its delta link expired, without losing files', async () => {
    advance(61);
    graph.expireDeltaLinks();
    expect(await syncUntilSettled()).toEqual({ status: 'done', changed: false });
    expect((await documents()).map((d) => d.title)).toEqual([
      'Archive',
      'Check-in',
      'Late checkout',
      'Salaries',
      'Towels',
    ]);
  });

  it('removes the files of a deleted folder (reported alone) with a full round', async () => {
    advance(61);
    graph.addFolder(POLICIES, { id: 'FAQ', name: 'FAQ', parentId: 'GUESTS' });
    graph.putFile(POLICIES, {
      id: 'PETS',
      name: 'Pets.md',
      content: 'Pets are welcome.',
      parentId: 'FAQ',
    });
    expect(await syncUntilSettled()).toMatchObject({ status: 'done' });
    expect((await documents()).map((d) => d.title)).toContain('Pets');
    advance(61);
    graph.deleteItem(POLICIES, 'FAQ');
    expect(await syncUntilSettled()).toEqual({ status: 'done', changed: true });
    expect((await documents()).map((d) => d.title)).not.toContain('Pets');
  });

  it('stops the schedule when the secret is refused, until Sync now', async () => {
    advance(61);
    graph.refuseSecret();
    expect(await syncUntilSettled()).toEqual({ status: 'failed', error: 'auth_failed' });
    const row = await connection();
    expect(row).toMatchObject({ syncStatus: 'failed', syncError: 'auth_failed', nextSyncAt: null });
    expect((await knowledgeSyncTargets()).map((t) => t.sourceId)).not.toContain(sourceId);
    const [listed] = await listKnowledgeSources(actorOf(acme), acme.workspaceId);
    expect(listed?.sync).toMatchObject({
      status: 'failed',
      error: 'auth_failed',
      nextSyncAt: null,
    });
    // A second failure with the same code is not written again.
    expect(await syncUntilSettled()).toEqual({ status: 'failed', error: 'auth_failed' });
    const failures = (await ledgerOf(sourceId)).filter(
      (e) =>
        e.type === 'knowledge.synced' && (e.payload as { status?: string }).status === 'failed',
    );
    expect(failures).toHaveLength(1);

    const queued = await syncKnowledgeSourceNow(actorOf(acme), acme.workspaceId, sourceId, {
      queue,
      now: clock.now,
    });
    expect(queued).toEqual({ id: sourceId, queued: true });
    expect((await connection())?.nextSyncAt).toBe(now.toISOString());
    expect((await knowledgeSyncTargets()).map((t) => t.sourceId)).toContain(sourceId);
    expect((await ledgerOf(sourceId)).at(-1)?.type).toBe('knowledge.sync_requested');
  });

  it('keeps tenants and roles apart', async () => {
    await expect(
      syncKnowledgeSourceNow(actorOf(bravo), bravo.workspaceId, sourceId, { queue }),
    ).rejects.toBeInstanceOf(NotFound);
    await expect(
      syncKnowledgeSourceNow(actorOf(acme, 'viewer'), acme.workspaceId, sourceId, { queue }),
    ).rejects.toBeInstanceOf(Forbidden);
    expect(await listKnowledgeSources(actorOf(bravo), bravo.workspaceId)).toEqual([]);
    // The worker refuses a target whose IDs do not match a source in that tenant.
    expect(
      await syncSharepointSource(
        { orgId: bravo.orgId, workspaceId: bravo.workspaceId, sourceId } as never,
        syncDeps(),
      ),
    ).toEqual({ status: 'skipped' });
  });

  it('re-indexes only the files it stored, and removes the connection with the source', async () => {
    const jobsBefore = sent.filter((s) => s.queue === 'knowledge.ingest').length;
    await reindexKnowledgeSource(actorOf(acme), acme.workspaceId, sourceId, { queue });
    const requeued = sent.filter((s) => s.queue === 'knowledge.ingest').slice(jobsBefore);
    const docs = await documents();
    const stored = docs
      .filter((d) => d.hasContent)
      .map((d) => d.id)
      .sort();
    expect(requeued.map((j) => j.data.documentId).sort()).toEqual(stored);
    expect(docs.find((d) => d.title === 'Salaries')).toMatchObject({
      status: 'failed',
      error: 'no_access',
    });

    await removeKnowledgeSource(actorOf(acme), acme.workspaceId, sourceId, 'Policies');
    expect(await connection()).toBeUndefined();
    const left = await withTenant(actorOf(acme).tenant, async (tx) => ({
      documents: await tx
        .select()
        .from(knowledgeDocuments)
        .where(eq(knowledgeDocuments.sourceId, sourceId as never)),
      chunks: await tx
        .select()
        .from(knowledgeChunks)
        .where(eq(knowledgeChunks.sourceId, sourceId as never)),
      source: await tx
        .select({ deletedAt: knowledgeSources.deletedAt })
        .from(knowledgeSources)
        .where(eq(knowledgeSources.id, sourceId as never)),
    }));
    expect(left.documents).toEqual([]);
    expect(left.chunks).toEqual([]);
    expect(left.source[0]?.deletedAt).not.toBeNull();
    const target = { orgId: acme.orgId, workspaceId: acme.workspaceId, sourceId };
    expect(await syncSharepointSource(target as never, syncDeps())).toEqual({ status: 'skipped' });
    await expect(
      syncKnowledgeSourceNow(actorOf(acme), acme.workspaceId, sourceId, { queue }),
    ).rejects.toMatchObject({ message: KNOWLEDGE_COPY.notFound });
    const removed = (await ledgerOf(sourceId)).at(-1);
    expect(removed).toMatchObject({
      type: 'knowledge.removed',
      payload: { connectionDeleted: true },
    });
    expect((await verify(actorOf(acme).tenant, acme.workspaceId)).ok).toBe(true);
  });
});
