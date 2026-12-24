import { describe, expect, it } from 'vitest';
import {
  downloadLibraryItem,
  type GraphDriveItem,
  GraphFileTooLargeError,
  getGraphToken,
  getSharepointSite,
  initialDeltaUrl,
  isGraphUrl,
  listItemPermissions,
  planDeltaPage,
  readDeltaPage,
} from './graph';
import type { FetchLike } from './http';

const TENANT = '0d3f5c1e-1111-4222-8333-944455556666';
const CLIENT = '7a1b2c3d-4e5f-4061-8728-394a5b6c7d8e';
const LIBRARY = 'b!AbCdEf_-123';
const GRAPH = 'https://graph.microsoft.com/v1.0';

const json = (body: unknown, status = 200, headers: Record<string, string> = {}) =>
  new Response(JSON.stringify(body), { status, headers });

function recording(answer: (url: string, init: RequestInit) => Response): {
  fetch: FetchLike;
  seen: { url: string; init: RequestInit }[];
} {
  const seen: { url: string; init: RequestInit }[] = [];
  return {
    seen,
    fetch: async (url, init) => {
      seen.push({ url, init });
      return answer(url, init);
    },
  };
}

const file = (id: string, name: string, parentId: string, patch: Partial<GraphDriveItem> = {}) =>
  ({
    id,
    name,
    kind: 'file',
    deleted: false,
    cTag: `"c:{${id}},1"`,
    size: 10,
    parentId,
    createdAt: '2026-12-01T00:00:00Z',
    sharedChanged: false,
    ...patch,
  }) satisfies GraphDriveItem;
const folder = (id: string, parentId: string, createdAt = '2026-11-01T00:00:00Z') =>
  ({
    id,
    name: id,
    kind: 'folder',
    deleted: false,
    cTag: null,
    size: null,
    parentId,
    createdAt,
    sharedChanged: false,
  }) satisfies GraphDriveItem;
const supported = (name: string) => /\.(txt|md|html?|pdf|docx)$/i.test(name);

describe('Entra app token (D-250)', () => {
  it('asks for a Graph app-only token with the client credentials as a form', async () => {
    const { fetch, seen } = recording(() =>
      json({ token_type: 'Bearer', expires_in: 3599, access_token: 'eyJ.token' }),
    );
    const token = await getGraphToken(
      { tenantId: TENANT, clientId: CLIENT, clientSecret: 'secret~value-1234' },
      { fetch },
    );
    expect(token).toEqual({ accessToken: 'eyJ.token', expiresIn: 3599 });
    expect(seen[0]?.url).toBe(`https://login.microsoftonline.com/${TENANT}/oauth2/v2.0/token`);
    expect(seen[0]?.init).toMatchObject({ method: 'POST', redirect: 'manual' });
    const form = new URLSearchParams(String(seen[0]?.init.body));
    expect(Object.fromEntries(form)).toEqual({
      client_id: CLIENT,
      client_secret: 'secret~value-1234',
      scope: 'https://graph.microsoft.com/.default',
      grant_type: 'client_credentials',
    });
  });

  it('maps a refused secret and an unknown directory to fixed codes without the body', async () => {
    const answer = (status: number, body: unknown) => recording(() => json(body, status)).fetch;
    const app = { tenantId: TENANT, clientId: CLIENT, clientSecret: 'secret~value-1234' };
    await expect(
      getGraphToken(app, {
        fetch: answer(401, { error: 'invalid_client', error_description: 'AADSTS7000215 secret' }),
      }),
    ).rejects.toMatchObject({
      code: 'unauthorized',
      message: expect.not.stringContaining('AADSTS'),
    });
    await expect(
      getGraphToken(app, {
        fetch: answer(400, { error: 'invalid_request', error_codes: [90002] }),
      }),
    ).rejects.toMatchObject({ code: 'not_found' });
    await expect(
      getGraphToken({ ...app, tenantId: 'contoso.example/../x' }, { fetch: answer(200, {}) }),
    ).rejects.toMatchObject({ code: 'rejected' });
  });
});

describe('Graph site and links (D-250)', () => {
  it('reads the site by host and path and checks its address', async () => {
    const { fetch, seen } = recording(() =>
      json({
        id: 'contoso.sharepoint.com,11111111-2222-3333-4444-555555555555,66666666-7777-8888-9999-000000000000',
        displayName: 'Guest policies',
        webUrl: 'https://contoso.sharepoint.com/sites/policies',
      }),
    );
    const site = await getSharepointSite(
      'tok',
      { host: 'contoso.sharepoint.com', path: '/sites/Guest Policies' },
      { fetch },
    );
    expect(seen[0]?.url).toBe(`${GRAPH}/sites/contoso.sharepoint.com:/sites/Guest%20Policies`);
    expect(seen[0]?.init.headers).toMatchObject({ authorization: 'Bearer tok' });
    expect(site).toMatchObject({ name: 'Guest policies', host: 'contoso.sharepoint.com' });
  });

  it('follows paging and delta links only on Graph', () => {
    expect(isGraphUrl(`${GRAPH}/drives/x/root/delta?token=1`)).toBe(true);
    expect(isGraphUrl('https://graph.microsoft.com.evil.example/v1.0/x')).toBe(false);
    expect(isGraphUrl('https://evil.example/v1.0/drives')).toBe(false);
    expect(isGraphUrl('http://graph.microsoft.com/v1.0/drives')).toBe(false);
  });
});

describe('delta pages (fixtures)', () => {
  const page1 = {
    value: [
      { id: 'ROOT', root: {}, folder: {} },
      {
        id: 'F1',
        name: 'Check-in.md',
        cTag: '"c:{F1},3"',
        size: 120,
        file: {},
        parentReference: { id: 'ROOT' },
        createdDateTime: '2026-12-01T09:00:00Z',
      },
    ],
    '@odata.nextLink': `${GRAPH}/drives/${LIBRARY}/root/delta?token=abc&skip=1`,
  };
  const page2 = {
    value: [
      { id: 'F2', deleted: { state: 'deleted' }, file: {}, parentReference: { id: 'ROOT' } },
      {
        id: 'F3',
        name: 'Refunds.pdf',
        cTag: '"c:{F3},1"',
        file: {},
        parentReference: { id: 'ROOT' },
        '@microsoft.graph.sharedChanged': {},
      },
    ],
    '@odata.deltaLink': `${GRAPH}/drives/${LIBRARY}/root/delta?token=xyz`,
  };

  it('reads a page with its next link, then the last page with its delta link', async () => {
    const pages = [page1, page2];
    const { fetch, seen } = recording(() => json(pages.shift()));
    const first = await readDeltaPage('tok', initialDeltaUrl(LIBRARY), { fetch });
    expect(first.nextLink).toContain('skip=1');
    expect(first.deltaLink).toBeNull();
    expect(first.items.map((i) => [i.id, i.kind])).toEqual([
      ['ROOT', 'root'],
      ['F1', 'file'],
    ]);
    expect(new Headers(seen[0]?.init.headers).get('prefer')).toContain('deltashowsharingchanges');
    const second = await readDeltaPage('tok', first.nextLink ?? '', { fetch });
    expect(second.deltaLink).toContain('token=xyz');
    expect(second.items).toMatchObject([
      { id: 'F2', deleted: true },
      { id: 'F3', sharedChanged: true },
    ]);
  });

  it('surfaces throttling with Retry-After and an expired delta link as 410', async () => {
    const throttled = recording(() => json({}, 429, { 'retry-after': '7' })).fetch;
    await expect(
      readDeltaPage('tok', initialDeltaUrl(LIBRARY), { fetch: throttled }),
    ).rejects.toMatchObject({
      code: 'rate_limited',
      retryAfterSeconds: 7,
      retryable: true,
    });
    const gone = recording(() => json({ error: { code: 'resyncRequired' } }, 410)).fetch;
    await expect(
      readDeltaPage('tok', initialDeltaUrl(LIBRARY), { fetch: gone }),
    ).rejects.toMatchObject({
      status: 410,
    });
  });

  it('refuses a page whose links leave Graph', async () => {
    const { fetch } = recording(() =>
      json({ value: [], '@odata.nextLink': 'https://evil.example/next' }),
    );
    await expect(readDeltaPage('tok', initialDeltaUrl(LIBRARY), { fetch })).rejects.toMatchObject({
      code: 'rejected',
    });
    await expect(
      readDeltaPage('tok', 'https://evil.example/delta', { fetch }),
    ).rejects.toMatchObject({
      code: 'rejected',
    });
  });
});

describe('planDeltaPage (D-250)', () => {
  const options = { since: null, isSupported: supported, maxFolders: 5 };

  it('reads every supported file of a whole library and drops deleted and unsupported ones', () => {
    const plan = planDeltaPage(
      [
        { ...folder('ROOT', ''), kind: 'root' },
        file('F1', 'a.md', 'ROOT'),
        file('F2', 'b.xlsx', 'ROOT'),
        { ...file('F3', 'c.pdf', 'ROOT'), deleted: true },
        file('F1', 'a.md', 'ROOT', { cTag: '"c:{F1},2"' }),
      ],
      { folders: null, targetFolders: [] },
      options,
    );
    expect(plan.upserts.map((i) => [i.id, i.cTag])).toEqual([['F1', '"c:{F1},2"']]);
    expect(plan.removes.sort()).toEqual(['F2', 'F3']);
    expect(plan).toMatchObject({ folders: null, needsFullRound: false, tooManyFolders: false });
  });

  it('keeps a folder target to the folders under it', () => {
    const plan = planDeltaPage(
      [
        folder('T', 'ROOT'),
        folder('SUB', 'T'),
        folder('ELSE', 'ROOT'),
        file('IN', 'in.md', 'SUB'),
        file('OUT', 'out.md', 'ELSE'),
      ],
      { folders: ['T'], targetFolders: ['T'] },
      options,
    );
    expect(plan.upserts.map((i) => i.id)).toEqual(['IN']);
    expect(plan.removes).toEqual(['OUT']);
    expect(plan.folders?.sort()).toEqual(['SUB', 'T']);
    expect(plan.needsFullRound).toBe(false);
  });

  it('asks for a full round when a folder is deleted, moved out or moved in from elsewhere', () => {
    const scope = { folders: ['T', 'SUB'], targetFolders: ['T'] };
    const since = { ...options, since: '2026-12-05T00:00:00Z' };
    expect(
      planDeltaPage([{ ...folder('SUB', 'T'), deleted: true }], scope, since).needsFullRound,
    ).toBe(true);
    expect(planDeltaPage([folder('SUB', 'ROOT')], scope, since)).toMatchObject({
      needsFullRound: true,
      folders: ['T'],
    });
    expect(
      planDeltaPage([folder('OLD', 'T', '2026-01-01T00:00:00Z')], scope, since).needsFullRound,
    ).toBe(true);
    // A folder created since the last round brings its own children: no full round.
    expect(
      planDeltaPage([folder('NEW', 'T', '2026-12-06T00:00:00Z')], scope, since).needsFullRound,
    ).toBe(false);
  });

  it('notices more folders than the limit', () => {
    const items = ['A', 'B', 'C', 'D', 'E', 'F'].map((id) => folder(id, 'T'));
    expect(
      planDeltaPage(items, { folders: ['T'], targetFolders: ['T'] }, options).tooManyFolders,
    ).toBe(true);
  });
});

describe('permissions (FR-55, D-251)', () => {
  it('keeps roles, kinds and IDs, never names or email addresses', async () => {
    const { fetch } = recording(() =>
      json({
        value: [
          {
            roles: ['read'],
            grantedToV2: { siteGroup: { id: '5', displayName: 'Visitors', loginName: 'Visitors' } },
            inheritedFrom: { id: 'ROOT' },
          },
          {
            roles: ['write'],
            grantedToV2: {
              user: { id: 'aad-user-1', displayName: 'Jane Smith', email: 'jane@contoso.com' },
            },
          },
          { roles: ['read'], link: { scope: 'organization', type: 'view' } },
        ],
      }),
    );
    const entries = await listItemPermissions('tok', LIBRARY, 'F1', { fetch });
    expect(entries).toEqual([
      { roles: ['read'], kind: 'site_group', id: '5', scope: null, inherited: true },
      { roles: ['write'], kind: 'user', id: 'aad-user-1', scope: null, inherited: false },
      { roles: ['read'], kind: 'link', id: null, scope: 'organization', inherited: false },
    ]);
    expect(JSON.stringify(entries)).not.toMatch(/Jane|contoso\.com|Visitors/);
  });

  it('returns null when Graph will not list them', async () => {
    const { fetch } = recording(() => json({}, 403));
    expect(await listItemPermissions('tok', LIBRARY, 'F1', { fetch })).toBeNull();
  });
});

describe('downloads (D-250)', () => {
  const input = {
    libraryId: LIBRARY,
    itemId: 'F1',
    maxBytes: 16,
    downloadHost: 'contoso.sharepoint.com',
  };

  it('follows one redirect to the site host without the bearer token', async () => {
    const { fetch, seen } = recording((url) =>
      url.startsWith(GRAPH)
        ? new Response(null, {
            status: 302,
            headers: { location: 'https://contoso.sharepoint.com/_layouts/15/download.aspx?x=1' },
          })
        : new Response('hello', { status: 200 }),
    );
    const bytes = await downloadLibraryItem('tok', input, { fetch });
    expect(new TextDecoder().decode(bytes)).toBe('hello');
    expect(seen.map((s) => new URL(s.url).hostname)).toEqual([
      'graph.microsoft.com',
      'contoso.sharepoint.com',
    ]);
    expect(new Headers(seen[1]?.init.headers).has('authorization')).toBe(false);
    expect(seen.every((s) => s.init.redirect === 'manual')).toBe(true);
  });

  it('refuses a redirect to any other host, and files over the cap', async () => {
    const elsewhere = recording(
      () => new Response(null, { status: 302, headers: { location: 'https://169.254.169.254/x' } }),
    );
    await expect(
      downloadLibraryItem('tok', input, { fetch: elsewhere.fetch }),
    ).rejects.toMatchObject({
      code: 'rejected',
    });
    expect(elsewhere.seen).toHaveLength(1);
    const big = recording(() => new Response('x'.repeat(40), { status: 200 })).fetch;
    await expect(downloadLibraryItem('tok', input, { fetch: big })).rejects.toBeInstanceOf(
      GraphFileTooLargeError,
    );
  });

  it('reports a file the app may not read as forbidden', async () => {
    const { fetch } = recording(() => json({ error: { code: 'accessDenied' } }, 403));
    await expect(downloadLibraryItem('tok', input, { fetch })).rejects.toMatchObject({
      code: 'forbidden',
    });
  });
});
