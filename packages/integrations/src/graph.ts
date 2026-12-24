// Microsoft Graph client for SharePoint knowledge sources (D-250, D-251): an app-only token from
// Microsoft Entra (client credentials), the site behind a URL, its document libraries, a folder by
// path, delta pages of a library, an item's permissions and its content. No database: the core
// service opens the secret and stores what this returns. The planner (`planDeltaPage`) is pure.
//
// Egress (D-250): only `login.microsoftonline.com` and `graph.microsoft.com`. Graph answers a file
// download with a redirect to a pre-authenticated URL on the site's own SharePoint host; exactly
// one such redirect is followed, only to that host over https, and without the bearer token.
// Paging links are followed only when they point back at Graph. Errors carry a code, the status
// and Retry-After, never a response body, a header value or a token.

import {
  ENTRA_LOGIN_ORIGIN,
  GRAPH_API_BASE,
  GRAPH_ID_PATTERN,
  SHAREPOINT_ACL_MAX_ENTRIES,
  type SharepointPermissionEntry,
  type SharepointSiteAddress,
} from '@weir/schemas';
import {
  type CallOptions,
  callJson,
  type FetchLike,
  type HttpErrorCode,
  IntegrationHttpError,
} from './http';

export type GraphOptions = CallOptions;

const LABEL = 'Microsoft Graph';
const GUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
const SITE_ID = /^[a-z0-9.-]{1,100},[0-9a-f-]{36},[0-9a-f-]{36}$/;

const obj = (value: unknown): Record<string, unknown> =>
  value && typeof value === 'object' && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : {};
const str = (value: unknown): string | null =>
  typeof value === 'string' && value.length > 0 ? value : null;
const list = (value: unknown): unknown[] => (Array.isArray(value) ? value : []);
const graphId = (value: unknown): string | null => {
  const id = str(value);
  return id && GRAPH_ID_PATTERN.test(id) ? id : null;
};

function codeOf(status: number): HttpErrorCode {
  if (status === 401) return 'unauthorized';
  if (status === 403) return 'forbidden';
  if (status === 404) return 'not_found';
  if (status === 429) return 'rate_limited';
  if (status >= 500) return 'unavailable';
  return 'rejected';
}

function retryAfterOf(response: Response): number | null {
  const value = Number(response.headers.get('retry-after'));
  return Number.isFinite(value) && value > 0 ? Math.min(value, 3600) : null;
}

/** A link Graph gave (paging, delta) that may be followed: https on Graph's own API. */
export function isGraphUrl(value: string): boolean {
  if (!value.startsWith(`${GRAPH_API_BASE}/`)) return false;
  try {
    const url = new URL(value);
    return url.origin === new URL(GRAPH_API_BASE).origin && !url.username && !url.password;
  } catch {
    return false;
  }
}

function assertGraphUrl(url: string): void {
  if (!isGraphUrl(url)) {
    throw new IntegrationHttpError('rejected', `${LABEL} gave a link outside Microsoft Graph.`);
  }
}

const doFetchOf = (options: CallOptions): FetchLike =>
  options.fetch ?? (globalThis.fetch as FetchLike);

function signalOf(options: CallOptions): AbortSignal {
  const timeout = AbortSignal.timeout(options.timeoutMs ?? 30_000);
  return options.signal ? AbortSignal.any([options.signal, timeout]) : timeout;
}

// ---------------------------------------------------------------------------------------------
// Token

export interface EntraApp {
  tenantId: string;
  clientId: string;
  clientSecret: string;
}

export interface GraphToken {
  accessToken: string;
  /** Seconds the token is valid for, as Entra said. */
  expiresIn: number;
}

/**
 * An app-only Graph token (client credentials). A refused secret or unknown app is
 * `unauthorized`; an unknown directory is `not_found`.
 */
export async function getGraphToken(
  app: EntraApp,
  options: GraphOptions = {},
): Promise<GraphToken> {
  if (!GUID.test(app.tenantId) || !GUID.test(app.clientId)) {
    throw new IntegrationHttpError('rejected', 'The tenant and client IDs must be GUIDs.');
  }
  const body = new URLSearchParams({
    client_id: app.clientId,
    client_secret: app.clientSecret,
    scope: 'https://graph.microsoft.com/.default',
    grant_type: 'client_credentials',
  });
  let response: Response;
  try {
    response = await doFetchOf(options)(`${ENTRA_LOGIN_ORIGIN}/${app.tenantId}/oauth2/v2.0/token`, {
      method: 'POST',
      headers: {
        accept: 'application/json',
        'content-type': 'application/x-www-form-urlencoded',
      },
      body: body.toString(),
      redirect: 'manual',
      signal: signalOf(options),
    });
  } catch (error) {
    if (options.signal?.aborted) throw error;
    throw new IntegrationHttpError('unavailable', 'Microsoft Entra could not be reached.', {
      cause: error,
    });
  }
  const text = (await response.text().catch(() => '')).slice(0, 64 * 1024);
  let json: Record<string, unknown> = {};
  try {
    json = obj(text ? JSON.parse(text) : null);
  } catch {
    json = {};
  }
  if (response.status >= 300) {
    const codes = list(json.error_codes).filter((c): c is number => typeof c === 'number');
    const error = str(json.error);
    // AADSTS90002 / 900023: the tenant does not exist or is not a valid one.
    const code: HttpErrorCode =
      codes.includes(90002) || codes.includes(900023)
        ? 'not_found'
        : response.status === 401 ||
            error === 'invalid_client' ||
            error === 'unauthorized_client' ||
            codes.includes(700016) ||
            codes.includes(7000215) ||
            codes.includes(7000222)
          ? 'unauthorized'
          : response.status >= 500 || response.status === 429
            ? codeOf(response.status)
            : 'rejected';
    throw new IntegrationHttpError(code, `Microsoft Entra answered HTTP ${response.status}.`, {
      status: response.status,
      retryAfterSeconds: retryAfterOf(response),
    });
  }
  const accessToken = str(json.access_token);
  if (!accessToken || /[^\x21-\x7e]/.test(accessToken)) {
    throw new IntegrationHttpError('rejected', 'Microsoft Entra did not return a token.');
  }
  const expiresIn = typeof json.expires_in === 'number' ? json.expires_in : 3599;
  return { accessToken, expiresIn };
}

function get(token: string, url: string, options: GraphOptions, headers = {}): Promise<unknown> {
  assertGraphUrl(url);
  return callJson(
    { method: 'GET', url, headers: { authorization: `Bearer ${token}`, ...headers } },
    LABEL,
    options,
  );
}

const encodePath = (path: string) =>
  path
    .split('/')
    .filter(Boolean)
    .map((s) => encodeURIComponent(s))
    .join('/');

// ---------------------------------------------------------------------------------------------
// Site, libraries, folders

export interface GraphSite {
  id: string;
  name: string;
  webUrl: string;
  host: string;
}

/** The site at a parsed SharePoint URL. 404 when there is none, 403 when the app may not read it. */
export async function getSharepointSite(
  token: string,
  address: SharepointSiteAddress,
  options: GraphOptions = {},
): Promise<GraphSite> {
  const url = address.path
    ? `${GRAPH_API_BASE}/sites/${address.host}:/${encodePath(address.path)}`
    : `${GRAPH_API_BASE}/sites/${address.host}`;
  const body = obj(await get(token, url, options));
  const id = str(body.id)?.toLowerCase() ?? null;
  const webUrl = str(body.webUrl);
  let host: string | null = null;
  try {
    host = webUrl ? new URL(webUrl).hostname.toLowerCase() : null;
  } catch {
    host = null;
  }
  if (!id || !SITE_ID.test(id) || !webUrl?.startsWith('https://') || host !== address.host) {
    throw new IntegrationHttpError('rejected', `${LABEL} did not describe the site.`);
  }
  const name = (str(body.displayName) ?? str(body.name) ?? address.host).slice(0, 200);
  return { id, name, webUrl: webUrl.slice(0, 400), host };
}

export interface GraphLibrary {
  id: string;
  name: string;
}

/** The site's document libraries, by name. */
export async function listSharepointLibraries(
  token: string,
  siteId: string,
  options: GraphOptions = {},
): Promise<GraphLibrary[]> {
  if (!SITE_ID.test(siteId)) throw new IntegrationHttpError('rejected', 'Not a site ID.');
  const libraries: GraphLibrary[] = [];
  let url: string | null = `${GRAPH_API_BASE}/sites/${siteId}/drives?$select=id,name,driveType`;
  for (let page = 0; url && page < 5; page += 1) {
    const body = obj(await get(token, url, options));
    for (const row of list(body.value)) {
      const drive = obj(row);
      const id = graphId(drive.id);
      if (!id || (drive.driveType !== undefined && drive.driveType !== 'documentLibrary')) continue;
      libraries.push({ id, name: (str(drive.name) ?? 'Documents').slice(0, 200) });
    }
    const next = str(body['@odata.nextLink']);
    url = next && isGraphUrl(next) ? next : null;
  }
  return libraries.sort((a, b) => a.name.localeCompare(b.name));
}

/** The folder at `path` in a library, or null when there is no folder there. */
export async function getLibraryFolder(
  token: string,
  libraryId: string,
  path: string,
  options: GraphOptions = {},
): Promise<{ id: string; name: string } | null> {
  if (!GRAPH_ID_PATTERN.test(libraryId)) return null;
  try {
    const body = obj(
      await get(token, `${GRAPH_API_BASE}/drives/${libraryId}/root:/${encodePath(path)}`, options),
    );
    const id = graphId(body.id);
    if (!id || !body.folder) return null;
    return { id, name: (str(body.name) ?? path).slice(0, 200) };
  } catch (error) {
    if (error instanceof IntegrationHttpError && error.code === 'not_found') return null;
    throw error;
  }
}

// ---------------------------------------------------------------------------------------------
// Delta

/** One item of a delta page, reduced to what the sync needs. */
export interface GraphDriveItem {
  id: string;
  name: string | null;
  kind: 'file' | 'folder' | 'root' | 'unknown';
  deleted: boolean;
  /** Content version: changes only when the bytes change. */
  cTag: string | null;
  size: number | null;
  parentId: string | null;
  createdAt: string | null;
  /** Delta marked the item because its sharing changed (`deltashowsharingchanges`). */
  sharedChanged: boolean;
}

export interface DeltaPage {
  items: GraphDriveItem[];
  nextLink: string | null;
  deltaLink: string | null;
}

const DELTA_SELECT =
  'id,name,cTag,size,file,folder,root,deleted,parentReference,createdDateTime,lastModifiedDateTime';

/** The first delta URL of a library: a full read that ends with a delta link. */
export function initialDeltaUrl(libraryId: string): string {
  if (!GRAPH_ID_PATTERN.test(libraryId)) {
    throw new IntegrationHttpError('rejected', 'Not a library ID.');
  }
  return `${GRAPH_API_BASE}/drives/${libraryId}/root/delta?$select=${DELTA_SELECT}`;
}

function driveItemOf(value: unknown): GraphDriveItem | null {
  const item = obj(value);
  const id = graphId(item.id);
  if (!id) return null;
  const kind = item.root ? 'root' : item.folder ? 'folder' : item.file ? 'file' : 'unknown';
  const size = typeof item.size === 'number' && item.size >= 0 ? item.size : null;
  return {
    id,
    name: str(item.name)?.slice(0, 400) ?? null,
    kind,
    deleted: Boolean(item.deleted),
    cTag: str(item.cTag)?.slice(0, 200) ?? null,
    size,
    parentId: graphId(obj(item.parentReference).id),
    createdAt: str(item.createdDateTime),
    sharedChanged: '@microsoft.graph.sharedChanged' in item,
  };
}

/**
 * One delta page. A 410 means the delta link expired: the caller starts a full read again
 * (`error.status === 410`). Removed items come as deleted (`deltashowremovedasdeleted`), and items
 * whose sharing changed come back too (`deltashowsharingchanges`).
 */
export async function readDeltaPage(
  token: string,
  url: string,
  options: GraphOptions = {},
): Promise<DeltaPage> {
  const body = obj(
    await get(token, url, options, {
      prefer: 'deltashowremovedasdeleted, deltatraversepermissiongaps, deltashowsharingchanges',
    }),
  );
  const items = list(body.value)
    .map(driveItemOf)
    .filter((item): item is GraphDriveItem => item !== null);
  const next = str(body['@odata.nextLink']);
  const delta = str(body['@odata.deltaLink']);
  for (const link of [next, delta]) {
    if (link && !isGraphUrl(link)) {
      throw new IntegrationHttpError('rejected', `${LABEL} gave a link outside Microsoft Graph.`);
    }
  }
  if (!next && !delta) {
    throw new IntegrationHttpError('rejected', `${LABEL} ended a delta page without a link.`);
  }
  return { items, nextLink: next, deltaLink: next ? null : delta };
}

// ---------------------------------------------------------------------------------------------
// Permissions (FR-55, D-251)

function permissionKind(identity: Record<string, unknown>): {
  kind: SharepointPermissionEntry['kind'];
  id: string | null;
} | null {
  const pairs: [string, SharepointPermissionEntry['kind']][] = [
    ['user', 'user'],
    ['group', 'group'],
    ['application', 'application'],
    ['siteGroup', 'site_group'],
    ['siteUser', 'site_user'],
  ];
  for (const [key, kind] of pairs) {
    const who = obj(identity[key]);
    if (Object.keys(who).length > 0) {
      const id = str(who.id);
      return { kind, id: id && id.length <= 100 ? id : null };
    }
  }
  return null;
}

/**
 * The item's permission entries as IDs only (never names or email addresses). Null when Graph
 * will not list them for this app (403 or 404); other errors are thrown.
 */
export async function listItemPermissions(
  token: string,
  libraryId: string,
  itemId: string,
  options: GraphOptions = {},
): Promise<SharepointPermissionEntry[] | null> {
  if (!GRAPH_ID_PATTERN.test(libraryId) || !GRAPH_ID_PATTERN.test(itemId)) return null;
  let body: Record<string, unknown>;
  try {
    body = obj(
      await get(
        token,
        `${GRAPH_API_BASE}/drives/${libraryId}/items/${itemId}/permissions`,
        options,
      ),
    );
  } catch (error) {
    if (
      error instanceof IntegrationHttpError &&
      (error.code === 'forbidden' || error.code === 'not_found')
    ) {
      return null;
    }
    throw error;
  }
  const entries: SharepointPermissionEntry[] = [];
  for (const row of list(body.value)) {
    const permission = obj(row);
    const roles = list(permission.roles)
      .filter((r): r is string => typeof r === 'string' && r.length <= 40)
      .slice(0, 5);
    const link = obj(permission.link);
    const scope = str(link.scope)?.slice(0, 40) ?? null;
    const inherited = Object.keys(obj(permission.inheritedFrom)).length > 0;
    const who = [
      ...(permission.grantedToV2 ? [obj(permission.grantedToV2)] : []),
      ...list(permission.grantedToIdentitiesV2).map(obj),
    ]
      .map(permissionKind)
      .filter((w): w is NonNullable<typeof w> => w !== null);
    if (who.length === 0) {
      entries.push({
        roles,
        kind: Object.keys(link).length > 0 ? 'link' : 'other',
        id: null,
        scope,
        inherited,
      });
    }
    for (const w of who) entries.push({ roles, kind: w.kind, id: w.id, scope, inherited });
    if (entries.length >= SHAREPOINT_ACL_MAX_ENTRIES) break;
  }
  return entries.slice(0, SHAREPOINT_ACL_MAX_ENTRIES);
}

// ---------------------------------------------------------------------------------------------
// Content

/** The file is larger than the sync keeps. */
export class GraphFileTooLargeError extends Error {
  override readonly name = 'GraphFileTooLargeError';
}

async function readCapped(response: Response, maxBytes: number): Promise<Uint8Array> {
  const declared = Number(response.headers.get('content-length'));
  if (Number.isFinite(declared) && declared > maxBytes) {
    await response.body?.cancel().catch(() => undefined);
    throw new GraphFileTooLargeError('The file is too large.');
  }
  if (!response.body) return new Uint8Array(await response.arrayBuffer());
  const reader = response.body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    total += value.byteLength;
    if (total > maxBytes) {
      await reader.cancel().catch(() => undefined);
      throw new GraphFileTooLargeError('The file is too large.');
    }
    chunks.push(value);
  }
  const bytes = new Uint8Array(total);
  let offset = 0;
  for (const chunk of chunks) {
    bytes.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return bytes;
}

function statusError(response: Response, label: string): IntegrationHttpError {
  return new IntegrationHttpError(
    codeOf(response.status),
    `${label} answered HTTP ${response.status}.`,
    {
      status: response.status,
      retryAfterSeconds: retryAfterOf(response),
    },
  );
}

/**
 * The bytes of a file, at most `maxBytes` (GraphFileTooLargeError beyond). Graph's redirect to the
 * pre-authenticated download URL is followed once, only to `downloadHost` over https, without the
 * bearer token (the URL carries its own short-lived authorisation).
 */
export async function downloadLibraryItem(
  token: string,
  input: { libraryId: string; itemId: string; maxBytes: number; downloadHost: string },
  options: GraphOptions = {},
): Promise<Uint8Array> {
  if (!GRAPH_ID_PATTERN.test(input.libraryId) || !GRAPH_ID_PATTERN.test(input.itemId)) {
    throw new IntegrationHttpError('rejected', 'Not a library or item ID.');
  }
  const doFetch = doFetchOf(options);
  const signal = signalOf({ ...options, timeoutMs: options.timeoutMs ?? 120_000 });
  const url = `${GRAPH_API_BASE}/drives/${input.libraryId}/items/${input.itemId}/content`;
  let response: Response;
  try {
    response = await doFetch(url, {
      method: 'GET',
      headers: { authorization: `Bearer ${token}` },
      redirect: 'manual',
      signal,
    });
    if (response.status >= 300 && response.status < 400) {
      const location = response.headers.get('location') ?? '';
      await response.body?.cancel().catch(() => undefined);
      let target: URL;
      try {
        target = new URL(location);
      } catch {
        throw new IntegrationHttpError(
          'rejected',
          `${LABEL} gave a download link Weir cannot use.`,
        );
      }
      if (
        target.protocol !== 'https:' ||
        target.username ||
        target.password ||
        target.port ||
        target.hostname.toLowerCase() !== input.downloadHost
      ) {
        throw new IntegrationHttpError(
          'rejected',
          `${LABEL} gave a download link Weir cannot use.`,
        );
      }
      response = await doFetch(target.toString(), { method: 'GET', redirect: 'manual', signal });
    }
  } catch (error) {
    if (error instanceof IntegrationHttpError || options.signal?.aborted) throw error;
    throw new IntegrationHttpError('unavailable', `${LABEL} could not be reached.`, {
      cause: error,
    });
  }
  if (response.status !== 200) {
    await response.body?.cancel().catch(() => undefined);
    throw statusError(response, 'SharePoint');
  }
  return readCapped(response, input.maxBytes);
}

// ---------------------------------------------------------------------------------------------
// Planning a delta page (pure)

export interface DeltaScope {
  /** Folder IDs in scope, or null for the whole library. */
  folders: string[] | null;
  /** The folders the source reads (their own IDs are always in scope). */
  targetFolders: string[];
}

export interface DeltaPlan {
  /** Files in scope with a supported name, in the order they came (the last copy of each). */
  upserts: GraphDriveItem[];
  /** Item IDs to drop: deleted, moved out of scope, or renamed to a type that is not read. */
  removes: string[];
  /** The folders in scope after this page (null for the whole library). */
  folders: string[] | null;
  /** A folder was deleted, moved in from elsewhere or moved out: read every file again. */
  needsFullRound: boolean;
  /** More folders in scope than `maxFolders`. */
  tooManyFolders: boolean;
}

/**
 * What one delta page means for a source (D-250). Graph returns a folder before its children and
 * the same item may come more than once (the last one wins). SharePoint reports a deleted or moved
 * folder but not its children, and delta items carry no path, so a folder target's scope is the
 * set of folder IDs below it; any folder leaving the scope, or an existing folder moved into it,
 * asks for a full round, which re-reads the library and removes what it no longer sees. A folder
 * created since the last round (`since`) brings its children itself.
 */
export function planDeltaPage(
  items: readonly GraphDriveItem[],
  scope: DeltaScope,
  options: { since: string | null; isSupported: (name: string) => boolean; maxFolders: number },
): DeltaPlan {
  const whole = scope.folders === null;
  const folders = new Set(scope.folders ?? []);
  for (const id of scope.targetFolders) folders.add(id);
  const targets = new Set(scope.targetFolders);
  const actions = new Map<string, { kind: 'upsert'; item: GraphDriveItem } | { kind: 'remove' }>();
  let needsFullRound = false;
  const sinceMs = options.since ? Date.parse(options.since) : Number.NaN;

  for (const item of items) {
    if (item.kind === 'root') continue;
    if (item.deleted) {
      if (item.kind === 'folder' || folders.has(item.id)) {
        needsFullRound = true;
        if (!targets.has(item.id)) folders.delete(item.id);
        actions.delete(item.id);
        continue;
      }
      actions.set(item.id, { kind: 'remove' });
      continue;
    }
    if (item.kind === 'folder') {
      if (whole || targets.has(item.id)) continue;
      const parentInScope = item.parentId !== null && folders.has(item.parentId);
      if (parentInScope && !folders.has(item.id)) {
        folders.add(item.id);
        const created = item.createdAt ? Date.parse(item.createdAt) : Number.NaN;
        const isNew = Number.isFinite(sinceMs) && Number.isFinite(created) && created >= sinceMs;
        if (!isNew && Number.isFinite(sinceMs)) needsFullRound = true;
      } else if (!parentInScope && folders.has(item.id)) {
        folders.delete(item.id);
        needsFullRound = true;
      }
      continue;
    }
    if (item.kind !== 'file') continue;
    const inScope = whole || (item.parentId !== null && folders.has(item.parentId));
    actions.delete(item.id);
    if (inScope && item.name && options.isSupported(item.name)) {
      actions.set(item.id, { kind: 'upsert', item });
    } else {
      actions.set(item.id, { kind: 'remove' });
    }
  }

  const upserts: GraphDriveItem[] = [];
  const removes: string[] = [];
  for (const [id, action] of actions) {
    if (action.kind === 'upsert') upserts.push(action.item);
    else removes.push(id);
  }
  return {
    upserts,
    removes,
    folders: whole ? null : [...folders],
    needsFullRound,
    tooManyFolders: !whole && folders.size > options.maxFolders,
  };
}
