// knowledge_sharepoint and synced knowledge_documents (D-250, D-251, SPEC FR-50, FR-55, SEC-01,
// SEC-03): tenant isolation, grants, check constraints, knowledge_sync_targets(), and the guard
// that lets a sync replace a synced file's content while an upload's stays fixed. Runs against the
// real infra/postgres image, roles and migrations.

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
import { knowledgeSyncTargets } from './knowledge-sync-targets';
import { runMigrations } from './migrate';
import {
  knowledgeDocuments,
  knowledgeSharepoint,
  knowledgeSources,
  organisations,
  workspaces,
} from './schema';
import { type TenantCtx, withTenant } from './tenant';

const actor = { kind: 'system', id: 'test', label: 'SharePoint tables test' };
const SEALED = 'cv1.eyJwIjoibG9jYWwtZmlsZSJ9';
const DIRECTORY = '0d3f5c1e-1111-4222-8333-944455556666';
const CLIENT = '7a1b2c3d-4e5f-4061-8728-394a5b6c7d8e';
const PAST = '2026-12-08T09:00:00.000Z';
const FUTURE = '2999-01-01T00:00:00.000Z';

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
    for (const [i, id] of tenant.workspaceIds.entries()) {
      await tx.insert(workspaces).values({ id, orgId: tenant.orgId, name: `Workspace ${i + 1}` });
    }
  });
}

const connection = (
  tenant: Tenant,
  workspaceId: WorkspaceId,
  sourceId: KnowledgeSourceId,
  patch: Partial<typeof knowledgeSharepoint.$inferInsert> = {},
) => ({
  sourceId,
  orgId: tenant.orgId,
  workspaceId,
  directoryId: DIRECTORY,
  clientId: CLIENT,
  secretEnc: SEALED,
  siteId:
    'contoso.sharepoint.com,11111111-2222-3333-4444-555555555555,66666666-7777-8888-9999-000000000000',
  siteName: 'Guest policies',
  siteUrl: 'https://contoso.sharepoint.com/sites/policies',
  siteHost: 'contoso.sharepoint.com',
  targets: [{ libraryId: 'b!lib1', libraryName: 'Documents', folderId: null, folderPath: null }],
  nextSyncAt: PAST,
  ...patch,
});

/** A SharePoint source with its connection. */
async function sharepointSource(
  tenant: Tenant,
  workspaceId: WorkspaceId,
  name: string,
  patch: Partial<typeof knowledgeSharepoint.$inferInsert> = {},
): Promise<KnowledgeSourceId> {
  const sourceId = newId('ks');
  await withTenant(tenant.ctx, async (tx) => {
    await tx.insert(knowledgeSources).values({
      id: sourceId,
      orgId: tenant.orgId,
      workspaceId,
      name,
      kind: 'plugin',
      plugin: 'SharePoint',
    });
    await tx.insert(knowledgeSharepoint).values(connection(tenant, workspaceId, sourceId, patch));
  });
  return sourceId;
}

const bytes = (text: string) => new TextEncoder().encode(text);
const sha = (content: Uint8Array) => createHash('sha256').update(content).digest('hex');

describe('SharePoint knowledge tables', () => {
  let pg: TestPostgres;
  const a = makeTenant();
  const b = makeTenant();
  const a1Only = (): TenantCtx => ({ ...a.ctx, workspaceIds: [a.workspaceIds[0]] });
  let aSource: KnowledgeSourceId;
  let a2Source: KnowledgeSourceId;
  let bSource: KnowledgeSourceId;

  beforeAll(async () => {
    pg = await startPostgres({ migrate: runMigrations });
    await configureDatabase({ appUrl: pg.appUrl, ownerUrl: pg.ownerUrl });
    await seed(a, 'acme');
    await seed(b, 'bravo');
    aSource = await sharepointSource(a, a.workspaceIds[0], 'Policies');
    a2Source = await sharepointSource(a, a.workspaceIds[1], 'Policies', { nextSyncAt: FUTURE });
    bSource = await sharepointSource(b, b.workspaceIds[0], 'House rules');
  });

  afterAll(async () => {
    await closeDatabase();
    await pg?.stop();
  });

  it('shows a tenant only the connections of its own workspaces', async () => {
    const ids = (ctx: TenantCtx) =>
      withTenant(ctx, (tx) =>
        tx.select({ id: knowledgeSharepoint.sourceId }).from(knowledgeSharepoint),
      ).then((rows) => rows.map((r) => r.id).sort());
    expect(await ids(b.ctx)).toEqual([bSource]);
    expect(await ids(a1Only())).toEqual([aSource]);
    expect(await ids(a.ctx)).toEqual([aSource, a2Source].sort());
  });

  it('refuses rows in another tenant or workspace and cannot change or delete them', async () => {
    const intruder = newId('ks');
    expect(
      await failure(
        withTenant(b.ctx, (tx) =>
          tx.insert(knowledgeSharepoint).values(connection(a, a.workspaceIds[0], intruder)),
        ),
      ),
    ).toBe(INSUFFICIENT_PRIVILEGE);
    expect(
      await failure(
        withTenant(a1Only(), (tx) =>
          tx.insert(knowledgeSharepoint).values(connection(a, a.workspaceIds[1], intruder)),
        ),
      ),
    ).toBe(INSUFFICIENT_PRIVILEGE);
    const changed = await withTenant(b.ctx, (tx) =>
      tx
        .update(knowledgeSharepoint)
        .set({ syncStatus: 'failed', syncError: 'forbidden' })
        .where(eq(knowledgeSharepoint.sourceId, aSource))
        .returning({ id: knowledgeSharepoint.sourceId }),
    );
    expect(changed).toEqual([]);
    const deleted = await withTenant(b.ctx, (tx) =>
      tx
        .delete(knowledgeSharepoint)
        .where(eq(knowledgeSharepoint.sourceId, aSource))
        .returning({ id: knowledgeSharepoint.sourceId }),
    );
    expect(deleted).toEqual([]);
  });

  it('lets the application change the secret, targets and sync state, never the app, site or tenant', async () => {
    await withTenant(a.ctx, (tx) =>
      tx
        .update(knowledgeSharepoint)
        .set({
          secretEnc: 'cv2.bmV3LXNlY3JldA',
          cursors: { 'b!lib1': { nextLink: null } as never },
          syncStatus: 'syncing',
          syncStartedAt: PAST,
          stats: { added: 1 },
        })
        .where(eq(knowledgeSharepoint.sourceId, aSource)),
    );
    for (const patch of [
      { directoryId: '00000000-0000-4000-8000-000000000000' },
      { clientId: '00000000-0000-4000-8000-000000000000' },
      { siteId: 'evil.sharepoint.com,1,2' },
      { siteHost: 'evil.sharepoint.com' },
      { siteUrl: 'https://evil.sharepoint.com/sites/x' },
      { workspaceId: a.workspaceIds[1] },
      { createdBy: null },
    ] satisfies Partial<typeof knowledgeSharepoint.$inferInsert>[]) {
      expect(
        await failure(
          withTenant(a.ctx, (tx) =>
            tx
              .update(knowledgeSharepoint)
              .set(patch)
              .where(eq(knowledgeSharepoint.sourceId, aSource)),
          ),
        ),
        JSON.stringify(patch),
      ).toBe(INSUFFICIENT_PRIVILEGE);
    }
  });

  it('stores only sealed secrets, GUIDs, SharePoint hosts and known states', async () => {
    const insert = (patch: Partial<typeof knowledgeSharepoint.$inferInsert>) =>
      withTenant(a.ctx, async (tx) => {
        const id = newId('ks');
        await tx.insert(knowledgeSources).values({
          id,
          orgId: a.orgId,
          workspaceId: a.workspaceIds[0],
          name: `Probe ${id}`,
          kind: 'plugin',
          plugin: 'SharePoint',
        });
        await tx.insert(knowledgeSharepoint).values(connection(a, a.workspaceIds[0], id, patch));
      });
    for (const patch of [
      { secretEnc: 'plain-text-secret' },
      { directoryId: 'contoso.onmicrosoft.com' },
      { clientId: 'NOT-A-GUID' },
      { siteHost: 'evil.example' },
      { siteUrl: 'http://contoso.sharepoint.com/sites/policies' },
      { targets: [] },
      { targets: Array.from({ length: 11 }, () => ({ libraryId: 'b!x' })) },
      { cursors: [] as never },
      { syncStatus: 'paused' as never },
      { syncError: 'Microsoft said no' },
    ] satisfies Partial<typeof knowledgeSharepoint.$inferInsert>[]) {
      expect(await failure(insert(patch)), JSON.stringify(patch)).toBe(CHECK_VIOLATION);
    }
  });

  it('lists the due SharePoint sources of every tenant for the sync cron, as IDs only', async () => {
    const targets = await knowledgeSyncTargets();
    const ids = targets.map((t) => t.sourceId);
    expect(ids).toContain(aSource);
    expect(ids).toContain(bSource);
    // Not due yet.
    expect(ids).not.toContain(a2Source);
    expect(targets.find((t) => t.sourceId === aSource)).toEqual({
      orgId: a.orgId,
      workspaceId: a.workspaceIds[0],
      sourceId: aSource,
    });
    // Stopped after a failure that needs a person (next_sync_at null): not listed.
    await withTenant(b.ctx, (tx) =>
      tx
        .update(knowledgeSharepoint)
        .set({ nextSyncAt: null })
        .where(eq(knowledgeSharepoint.sourceId, bSource)),
    );
    expect((await knowledgeSyncTargets()).map((t) => t.sourceId)).not.toContain(bSource);
    // The function's flag does not leak: afterwards a tenant still sees only its own rows.
    const seen = await withTenant(b.ctx, (tx) =>
      tx.select({ id: knowledgeSharepoint.sourceId }).from(knowledgeSharepoint),
    );
    expect(seen.map((r) => r.id)).toEqual([bSource]);
    // Without a tenant, the app role sees no connection at all.
    expect(await pg.psql('select count(*) from knowledge_sharepoint', 'weir_app')).toBe('0');
  });

  describe('synced documents', () => {
    const document = (
      sourceId: KnowledgeSourceId,
      patch: Partial<typeof knowledgeDocuments.$inferInsert> = {},
    ) => {
      const content = bytes('Guests may check in from noon.');
      return {
        id: newId('kdoc'),
        orgId: a.orgId,
        workspaceId: a.workspaceIds[0],
        sourceId,
        externalId: `b!lib1/${newId('kdoc')}`,
        title: 'Check-in',
        checksum: sha(content),
        mediaType: 'text/plain',
        sizeBytes: content.byteLength,
        content,
        synced: true,
        externalVersion: '"c:{1},1"',
        path: 'Documents/Check-in.txt',
        seenAt: PAST,
        ...patch,
      } satisfies typeof knowledgeDocuments.$inferInsert;
    };
    const insert = (row: typeof knowledgeDocuments.$inferInsert) =>
      withTenant(a.ctx, (tx) => tx.insert(knowledgeDocuments).values(row));

    it('keeps a file the connection could not read without content, and an upload never', async () => {
      await insert(
        document(aSource, {
          checksum: null,
          content: null,
          sizeBytes: 20 * 1024 * 1024,
          status: 'failed',
          error: 'too_large',
          acl: { readable: true },
        }),
      );
      await insert(
        document(aSource, {
          checksum: null,
          content: null,
          sizeBytes: 12,
          status: 'failed',
          error: 'no_access',
          acl: { readable: false },
        }),
      );
      // Content and checksum go together.
      expect(await failure(insert(document(aSource, { checksum: null })))).toBe(CHECK_VIOLATION);
      // An upload always has its bytes and never the sync fields.
      expect(
        await failure(
          insert(
            document(aSource, {
              synced: false,
              externalVersion: null,
              path: null,
              seenAt: null,
              checksum: null,
              content: null,
            }),
          ),
        ),
      ).toBe(CHECK_VIOLATION);
      expect(await failure(insert(document(aSource, { synced: false })))).toBe(CHECK_VIOLATION);
    });

    it('keeps one row per SharePoint file, while the same bytes may come from two files', async () => {
      const row = document(aSource);
      await insert(row);
      await insert(document(aSource));
      expect(await failure(insert(document(aSource, { externalId: row.externalId })))).toBe(
        UNIQUE_VIOLATION,
      );
    });

    it('lets a sync replace a synced file in place, but never an upload’s content', async () => {
      const synced = document(aSource);
      await insert(synced);
      const next = bytes('Guests may check in from 2pm.');
      await withTenant(a.ctx, (tx) =>
        tx
          .update(knowledgeDocuments)
          .set({
            content: next,
            checksum: sha(next),
            sizeBytes: next.byteLength,
            externalVersion: '"c:{1},2"',
            title: 'Check-in times',
            acl: { readable: true, permissions: [] },
          })
          .where(eq(knowledgeDocuments.id, synced.id as KnowledgeDocumentId)),
      );
      const uploadId = newId('kdoc');
      const content = bytes('House rules: no parties.');
      await insert({
        id: uploadId,
        orgId: a.orgId,
        workspaceId: a.workspaceIds[0],
        sourceId: aSource,
        externalId: 'House rules.txt',
        title: 'House rules',
        checksum: sha(content),
        mediaType: 'text/plain',
        sizeBytes: content.byteLength,
        content,
      });
      for (const patch of [
        { content: bytes('x'), checksum: sha(bytes('x')), sizeBytes: 1 },
        { title: 'Renamed' },
        { acl: { readable: false } },
        { mediaType: 'text/markdown' },
      ] satisfies Partial<typeof knowledgeDocuments.$inferInsert>[]) {
        expect(
          await failure(
            withTenant(a.ctx, (tx) =>
              tx.update(knowledgeDocuments).set(patch).where(eq(knowledgeDocuments.id, uploadId)),
            ),
          ),
          JSON.stringify(Object.keys(patch)),
        ).toBe(INSUFFICIENT_PRIVILEGE);
      }
      // Status and progress of an upload still change (indexing).
      await withTenant(a.ctx, (tx) =>
        tx
          .update(knowledgeDocuments)
          .set({ status: 'indexing', progress: 10 })
          .where(eq(knowledgeDocuments.id, uploadId)),
      );
      // A document never changes sides, tenant or file.
      for (const patch of [
        { synced: true },
        { externalId: 'b!lib1/OTHER' },
        { sourceId: bSource },
      ] satisfies Partial<typeof knowledgeDocuments.$inferInsert>[]) {
        expect(
          await failure(
            withTenant(a.ctx, (tx) =>
              tx
                .update(knowledgeDocuments)
                .set(patch)
                .where(eq(knowledgeDocuments.id, synced.id as KnowledgeDocumentId)),
            ),
          ),
        ).toBe(INSUFFICIENT_PRIVILEGE);
      }
      const [stored] = await withTenant(a.ctx, (tx) =>
        tx
          .select({ title: knowledgeDocuments.title, size: knowledgeDocuments.sizeBytes })
          .from(knowledgeDocuments)
          .where(eq(knowledgeDocuments.id, synced.id as KnowledgeDocumentId)),
      );
      expect(stored).toEqual({ title: 'Check-in times', size: next.byteLength });
    });

    it('deletes the connection when the source row goes (owner clean-up)', async () => {
      const id = await sharepointSource(a, a.workspaceIds[0], 'Short lived');
      await pg.psql(`delete from knowledge_sources where id = '${id}'`);
      const left = await withTenant(a.ctx, (tx) =>
        tx
          .select({ n: sql<number>`count(*)::int` })
          .from(knowledgeSharepoint)
          .where(eq(knowledgeSharepoint.sourceId, id)),
      );
      expect(left[0]?.n).toBe(0);
    });
  });
});
