// A fake Microsoft Entra and Microsoft Graph for SharePoint knowledge source tests (D-250): a
// `fetch` that answers the token endpoint, one site, its document libraries, folders by path,
// delta pages (full reads in pages, then changes since a delta link, deleted items and sharing
// changes), item permissions and file content through the pre-authenticated download redirect.
// Tests change the library (add, change, delete, share) and script throttling, expired delta links
// and refused files. Any other host throws, so a test also proves where the code calls.

export interface FakeGraphOptions {
  tenantId: string;
  clientId: string;
  clientSecret: string;
  /** `contoso.sharepoint.com`. */
  siteHost: string;
  /** `/sites/policies`. */
  sitePath: string;
  siteName?: string;
  libraries: { id: string; name: string }[];
  /** Items per delta page (default 200). */
  pageSize?: number;
}

export interface FakeGraphCall {
  method: string;
  url: string;
  /** A bearer token was sent. */
  auth: boolean;
}

interface FakeItem {
  id: string;
  name: string;
  kind: 'file' | 'folder';
  parentId: string;
  content: Uint8Array | null;
  cTag: string;
  createdAt: string;
  /** The app may list it but not read it (403 on content). */
  forbidden: boolean;
  deleted: boolean;
  /** Change counter of the last change; `sharing` when only the permissions changed. */
  changedAt: number;
  sharing: boolean;
  permissions: unknown[];
}

interface FakeLibrary {
  id: string;
  name: string;
  rootId: string;
  items: Map<string, FakeItem>;
}

export interface FakeGraph {
  fetch: (input: string, init: RequestInit) => Promise<Response>;
  calls: FakeGraphCall[];
  siteId: string;
  /** Adds a folder; returns its ID. `parentId` null puts it at the library root. */
  addFolder(
    libraryId: string,
    input: { id: string; name: string; parentId?: string | null },
  ): string;
  /** Adds or replaces a file's content; returns its ID. */
  putFile(
    libraryId: string,
    input: {
      id: string;
      name: string;
      content: string | Uint8Array;
      parentId?: string | null;
      forbidden?: boolean;
    },
  ): string;
  /** Moves an item to another folder (null: the root). */
  move(libraryId: string, id: string, parentId: string | null): void;
  deleteItem(libraryId: string, id: string): void;
  /** Changes an item's permissions (a sharing change in delta). */
  share(libraryId: string, id: string, permissions: unknown[]): void;
  /** The next `count` Graph calls answer 429 with Retry-After. */
  throttle(count: number, retryAfterSeconds: number): void;
  /** Delta links issued so far answer 410 (resync required). */
  expireDeltaLinks(): void;
  /** The token endpoint refuses the secret from now on. */
  refuseSecret(): void;
  /** The site answers 403 from now on. */
  forbidSite(): void;
}

const GRAPH = 'https://graph.microsoft.com/v1.0';
const json = (body: unknown, status = 200, headers: Record<string, string> = {}) =>
  new Response(JSON.stringify(body), {
    status,
    headers: { 'content-type': 'application/json', ...headers },
  });

export function createFakeGraph(options: FakeGraphOptions): FakeGraph {
  const siteGuid = '11111111-2222-3333-4444-555555555555';
  const webGuid = '66666666-7777-8888-9999-000000000000';
  const siteId = `${options.siteHost},${siteGuid},${webGuid}`;
  const pageSize = options.pageSize ?? 200;
  const calls: FakeGraphCall[] = [];
  const libraries = new Map<string, FakeLibrary>();
  for (const library of options.libraries) {
    libraries.set(library.id, {
      ...library,
      rootId: `ROOT${library.id.replace(/[^A-Za-z0-9]/g, '').slice(-8)}`,
      items: new Map(),
    });
  }
  let clock = 0;
  let version = 0;
  let throttled = 0;
  let throttleSeconds = 1;
  let deltaFloor = 0;
  let secretRefused = false;
  let siteForbidden = false;
  const nowIso = () => new Date(Date.UTC(2026, 11, 1, 0, 0, clock)).toISOString();

  const lib = (id: string): FakeLibrary => {
    const found = libraries.get(id);
    if (!found) throw new Error(`No fake library ${id}`);
    return found;
  };
  const touch = (item: FakeItem, sharing = false) => {
    clock += 1;
    item.changedAt = clock;
    item.sharing = sharing;
  };

  const depth = (library: FakeLibrary, item: FakeItem): number => {
    let d = 0;
    let parent = library.items.get(item.parentId);
    while (parent && d < 50) {
      d += 1;
      parent = library.items.get(parent.parentId);
    }
    return d;
  };

  const wire = (library: FakeLibrary, item: FakeItem): Record<string, unknown> => {
    const base: Record<string, unknown> = {
      id: item.id,
      parentReference: { driveId: library.id, id: item.parentId },
    };
    if (item.deleted) {
      return {
        ...base,
        deleted: { state: 'deleted' },
        ...(item.kind === 'file' ? { file: {} } : { folder: {} }),
      };
    }
    return {
      ...base,
      name: item.name,
      cTag: item.cTag,
      createdDateTime: item.createdAt,
      ...(item.kind === 'file'
        ? { file: { mimeType: 'application/octet-stream' }, size: item.content?.byteLength ?? 0 }
        : { folder: { childCount: 0 } }),
      ...(item.sharing ? { '@microsoft.graph.sharedChanged': {} } : {}),
    };
  };

  /** Delta answers: `token` is the change counter the link was issued at (`full` for a full read). */
  const delta = (library: FakeLibrary, url: URL): Response => {
    const token = url.searchParams.get('token');
    const skip = Number(url.searchParams.get('skip') ?? '0');
    let rows: Record<string, unknown>[];
    if (token === null || token === 'full') {
      const live = [...library.items.values()]
        .filter((i) => !i.deleted)
        .sort((a, b) => depth(library, a) - depth(library, b) || a.changedAt - b.changedAt);
      rows = [
        { id: library.rootId, root: {}, folder: {}, name: 'root' },
        ...live.map((i) => wire(library, i)),
      ];
    } else {
      const since = Number(token);
      if (!Number.isFinite(since) || since < deltaFloor) {
        return json({ error: { code: 'resyncRequired' } }, 410);
      }
      rows = [...library.items.values()]
        .filter((i) => i.changedAt > since)
        .sort((a, b) => a.changedAt - b.changedAt)
        .map((i) => wire(library, i));
    }
    const page = rows.slice(skip, skip + pageSize);
    const body: Record<string, unknown> = { value: page };
    const base = `${GRAPH}/drives/${library.id}/root/delta`;
    if (skip + pageSize < rows.length) {
      body['@odata.nextLink'] = `${base}?token=${token ?? 'full'}&skip=${skip + pageSize}`;
    } else {
      body['@odata.deltaLink'] = `${base}?token=${clock}`;
    }
    return json(body);
  };

  const byPath = (library: FakeLibrary, path: string): FakeItem | null => {
    let parent = library.rootId;
    let found: FakeItem | null = null;
    for (const segment of path.split('/').filter(Boolean).map(decodeURIComponent)) {
      found =
        [...library.items.values()].find(
          (i) =>
            !i.deleted && i.parentId === parent && i.name.toLowerCase() === segment.toLowerCase(),
        ) ?? null;
      if (!found) return null;
      parent = found.id;
    }
    return found;
  };

  const graph = (url: URL, method: string): Response => {
    const path = url.pathname.replace(/^\/v1\.0/, '');
    if (throttled > 0) {
      throttled -= 1;
      return json({ error: { code: 'TooManyRequests' } }, 429, {
        'retry-after': String(throttleSeconds),
      });
    }
    if (method !== 'GET') return json({ error: { code: 'invalidRequest' } }, 405);
    const sitePath = `/sites/${options.siteHost}:${options.sitePath}`;
    if (decodeURIComponent(path) === sitePath || path === `/sites/${siteId}`) {
      if (siteForbidden) return json({ error: { code: 'accessDenied' } }, 403);
      return json({
        id: siteId,
        displayName: options.siteName ?? 'Policies',
        name: 'policies',
        webUrl: `https://${options.siteHost}${options.sitePath}`,
      });
    }
    if (path === `/sites/${siteId}/drives`) {
      if (siteForbidden) return json({ error: { code: 'accessDenied' } }, 403);
      return json({
        value: [...libraries.values()].map((l) => ({
          id: l.id,
          name: l.name,
          driveType: 'documentLibrary',
        })),
      });
    }
    const drive = /^\/drives\/([^/]+)\/(.*)$/.exec(path);
    const library = drive?.[1] ? libraries.get(drive[1]) : undefined;
    if (!drive || !library) return json({ error: { code: 'itemNotFound' } }, 404);
    if (siteForbidden) return json({ error: { code: 'accessDenied' } }, 403);
    const rest = drive[2] ?? '';
    if (rest === 'root/delta') return delta(library, url);
    if (rest.startsWith('root:/')) {
      const item = byPath(library, rest.slice('root:/'.length));
      if (!item) return json({ error: { code: 'itemNotFound' } }, 404);
      return json({
        id: item.id,
        name: item.name,
        ...(item.kind === 'folder' ? { folder: {} } : { file: {} }),
      });
    }
    const itemMatch = /^items\/([^/]+)\/(permissions|content)$/.exec(rest);
    const item = itemMatch?.[1] ? library.items.get(itemMatch[1]) : undefined;
    if (!itemMatch || !item || item.deleted) return json({ error: { code: 'itemNotFound' } }, 404);
    if (itemMatch[2] === 'permissions') return json({ value: item.permissions });
    if (item.forbidden) return json({ error: { code: 'accessDenied' } }, 403);
    return new Response(null, {
      status: 302,
      headers: {
        location: `https://${options.siteHost}/_layouts/15/download.aspx?UniqueId=${item.id}&tempauth=fake`,
      },
    });
  };

  const fetch = async (input: string, init: RequestInit): Promise<Response> => {
    const url = new URL(input);
    const method = (init.method ?? 'GET').toUpperCase();
    const headers = new Headers(init.headers);
    calls.push({ method, url: input, auth: headers.has('authorization') });
    if (url.origin === 'https://login.microsoftonline.com') {
      const form = new URLSearchParams(String(init.body ?? ''));
      if (!url.pathname.startsWith(`/${options.tenantId}/`)) {
        return json({ error: 'invalid_request', error_codes: [90002] }, 400);
      }
      if (
        secretRefused ||
        form.get('client_id') !== options.clientId ||
        form.get('client_secret') !== options.clientSecret
      ) {
        return json({ error: 'invalid_client', error_codes: [7000215] }, 401);
      }
      version += 1;
      return json({
        token_type: 'Bearer',
        expires_in: 3599,
        access_token: `fake-token-${version}`,
      });
    }
    if (url.origin === 'https://graph.microsoft.com') {
      if (headers.get('authorization')?.startsWith('Bearer fake-token-') !== true) {
        return json({ error: { code: 'InvalidAuthenticationToken' } }, 401);
      }
      return graph(url, method);
    }
    if (url.hostname === options.siteHost && url.pathname === '/_layouts/15/download.aspx') {
      if (headers.has('authorization')) throw new Error('The download URL got a bearer token.');
      const id = url.searchParams.get('UniqueId') ?? '';
      for (const library of libraries.values()) {
        const item = library.items.get(id);
        if (item?.content) return new Response(item.content.slice(), { status: 200 });
      }
      return new Response(null, { status: 404 });
    }
    throw new Error(`The fake Graph refuses a call to ${url.origin}.`);
  };

  return {
    fetch,
    calls,
    siteId,
    addFolder(libraryId, input) {
      const library = lib(libraryId);
      const item: FakeItem = {
        id: input.id,
        name: input.name,
        kind: 'folder',
        parentId: input.parentId ?? library.rootId,
        content: null,
        cTag: `"c:{${input.id}},1"`,
        createdAt: '',
        forbidden: false,
        deleted: false,
        changedAt: 0,
        sharing: false,
        permissions: [],
      };
      touch(item);
      item.createdAt = nowIso();
      library.items.set(item.id, item);
      return item.id;
    },
    putFile(libraryId, input) {
      const library = lib(libraryId);
      const existing = library.items.get(input.id);
      const content =
        typeof input.content === 'string' ? new TextEncoder().encode(input.content) : input.content;
      const revision = existing ? Number(/,(\d+)"$/.exec(existing.cTag)?.[1] ?? '1') + 1 : 1;
      const item: FakeItem = {
        id: input.id,
        name: input.name,
        kind: 'file',
        parentId: input.parentId ?? existing?.parentId ?? library.rootId,
        content,
        cTag: `"c:{${input.id}},${revision}"`,
        createdAt: existing?.createdAt ?? '',
        forbidden: input.forbidden ?? false,
        deleted: false,
        changedAt: 0,
        sharing: false,
        permissions: existing?.permissions ?? [
          {
            id: 'p1',
            roles: ['read'],
            grantedToV2: { siteGroup: { id: '5', displayName: 'Policies Visitors' } },
            inheritedFrom: { id: library.rootId },
          },
        ],
      };
      touch(item);
      if (!item.createdAt) item.createdAt = nowIso();
      library.items.set(item.id, item);
      return item.id;
    },
    move(libraryId, id, parentId) {
      const library = lib(libraryId);
      const item = library.items.get(id);
      if (!item) throw new Error(`No fake item ${id}`);
      item.parentId = parentId ?? library.rootId;
      touch(item);
    },
    deleteItem(libraryId, id) {
      const library = lib(libraryId);
      const item = library.items.get(id);
      if (!item) throw new Error(`No fake item ${id}`);
      // Like SharePoint, delta reports a deleted folder but not the items that went with it.
      const below = (candidate: FakeItem): boolean => {
        let parent = library.items.get(candidate.parentId);
        for (let d = 0; parent && d < 50; d += 1) {
          if (parent.id === id) return true;
          parent = library.items.get(parent.parentId);
        }
        return false;
      };
      for (const other of library.items.values()) if (below(other)) other.deleted = true;
      item.deleted = true;
      touch(item);
    },
    share(libraryId, id, permissions) {
      const item = lib(libraryId).items.get(id);
      if (!item) throw new Error(`No fake item ${id}`);
      item.permissions = permissions;
      touch(item, true);
    },
    throttle(count, retryAfterSeconds) {
      throttled = count;
      throttleSeconds = retryAfterSeconds;
    },
    expireDeltaLinks() {
      clock += 1;
      deltaFloor = clock;
    },
    refuseSecret() {
      secretRefused = true;
    },
    forbidSite() {
      siteForbidden = true;
    },
  };
}
