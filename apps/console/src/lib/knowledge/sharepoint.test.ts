import {
  emptySyncStats,
  KNOWLEDGE_LIMITS,
  type KnowledgeSyncView,
  SHAREPOINT_COPY,
} from '@weir/schemas';
import { describe, expect, it } from 'vitest';
import {
  connectTargets,
  defaultSourceName,
  folderErrors,
  roundSummary,
  syncBadge,
  syncSummary,
  targetLabel,
} from './sharepoint';

const view = (over: Partial<KnowledgeSyncView> = {}): KnowledgeSyncView => ({
  plugin: 'SharePoint',
  status: 'idle',
  error: null,
  siteName: 'Guest policies',
  siteUrl: 'https://contoso.sharepoint.com/sites/policies',
  targets: [{ libraryName: 'Documents', folderPath: null }],
  lastSyncedAt: '2026-12-08T09:00:00.000Z',
  nextSyncAt: '2026-12-08T10:00:00.000Z',
  stats: emptySyncStats(),
  ...over,
});

describe('SharePoint sources on the Knowledge page (D-250)', () => {
  it('shows a badge only while syncing or after a failed sync, as icon and word', () => {
    expect(syncBadge(null)).toBeNull();
    expect(syncBadge(view())).toBeNull();
    expect(syncBadge(view({ status: 'syncing' }))).toEqual({
      status: 'running',
      label: SHAREPOINT_COPY.syncing,
    });
    expect(syncBadge(view({ status: 'failed', error: 'auth_failed' }))).toEqual({
      status: 'failed',
      label: SHAREPOINT_COPY.syncFailed,
    });
  });

  it('names what a source reads: a whole library, or a folder in it', () => {
    expect(targetLabel({ libraryName: 'Documents', folderPath: null })).toBe('Documents');
    expect(targetLabel({ libraryName: 'Policies', folderPath: 'Guests/FAQ' })).toBe(
      'Policies/Guests/FAQ',
    );
    expect(
      syncSummary(
        view({
          targets: [
            { libraryName: 'Documents', folderPath: null },
            { libraryName: 'Policies', folderPath: 'Guests' },
          ],
        }),
      ),
    ).toBe('Guest policies · Documents, Policies/Guests');
  });

  it('sums up the last round in words, leaving out what did not happen', () => {
    expect(roundSummary(emptySyncStats())).toBe('No files changed');
    expect(roundSummary({ added: 3, updated: 1, removed: 2, noAccess: 0, skipped: 0 })).toBe(
      '3 added, 1 updated, 2 removed',
    );
    expect(roundSummary({ added: 1, updated: 0, removed: 0, noAccess: 1, skipped: 0 })).toBe(
      '1 added, 1 file the app cannot read',
    );
    expect(roundSummary({ added: 0, updated: 0, removed: 0, noAccess: 2, skipped: 0 })).toBe(
      '2 files the app cannot read',
    );
  });

  it('names a new source after the site, within the name limit', () => {
    expect(defaultSourceName('Guest policies')).toBe('SharePoint: Guest policies');
    expect(defaultSourceName('x'.repeat(300))).toHaveLength(KNOWLEDGE_LIMITS.nameMax);
  });

  it('turns ticked libraries into targets in the site order, with folders when typed', () => {
    const libraries = [
      { id: 'b!a', name: 'Documents' },
      { id: 'b!b', name: 'Policies' },
      { id: 'b!c', name: 'Archive' },
    ];
    expect(
      connectTargets(
        libraries,
        new Map([
          ['b!b', '  Guests/FAQ '],
          ['b!a', ''],
        ]),
      ),
    ).toEqual([
      { libraryId: 'b!a', folder: null },
      { libraryId: 'b!b', folder: 'Guests/FAQ' },
    ]);
    expect(connectTargets(libraries, new Map())).toEqual([]);
  });

  it("puts a folder's error next to its library, and anything else on the list", () => {
    const targets = [
      { libraryId: 'b!a', folder: null },
      { libraryId: 'b!b', folder: 'Nowhere' },
    ];
    expect(
      folderErrors({ 'targets.1.folder': SHAREPOINT_COPY.folderPath, name: 'x' }, targets),
    ).toEqual({ byLibrary: { 'b!b': SHAREPOINT_COPY.folderPath }, list: undefined });
    expect(folderErrors({ targets: SHAREPOINT_COPY.chooseLibrary }, targets)).toEqual({
      byLibrary: {},
      list: SHAREPOINT_COPY.chooseLibrary,
    });
    expect(folderErrors(undefined, targets)).toEqual({ byLibrary: {}, list: undefined });
  });
});
