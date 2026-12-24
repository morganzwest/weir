// SharePoint knowledge source (SPEC FR-50, FR-51, FR-54, FR-55; D-23 follow-up, D-250, D-251): the
// inputs, limits, views and copy shared by the core service, the engine's sync worker and the
// console's Add source dialog. A source reads one site's document libraries (or folders in them)
// through a customer's Microsoft Entra app with application permissions (client credentials); the
// client secret is sealed by the vault and never appears in these views. The Microsoft Graph client
// lives in @weir/integrations.

import { z } from 'zod';
import { knowledgeSourceNameSchema } from './knowledge';
import type { SharepointSyncError, SharepointSyncStats } from './knowledge-sync';

export {
  type KnowledgeSyncView,
  SHAREPOINT_PLUGIN,
  SHAREPOINT_SYNC_ERRORS,
  SHAREPOINT_SYNC_STATUSES,
  type SharepointSyncError,
  type SharepointSyncStats,
  type SharepointSyncStatus,
} from './knowledge-sync';

/** The only hosts a SharePoint source calls (D-250), apart from the site's own download redirect. */
export const GRAPH_API_BASE = 'https://graph.microsoft.com/v1.0';
export const ENTRA_LOGIN_ORIGIN = 'https://login.microsoftonline.com';

export const SHAREPOINT_LIMITS = {
  /** Libraries or folders one source reads. */
  maxTargets: 10,
  /** Files one source keeps; newer files beyond it are skipped and counted. */
  maxFiles: 2_000,
  /** Folders tracked per library when the source reads folders in it (D-250). */
  maxFolders: 5_000,
  /** Delta pages one `knowledge.sync_source` job reads before it hands over to the next. */
  pagesPerJob: 10,
  secretMin: 16,
  secretMax: 512,
  siteUrlMax: 400,
  folderPathMax: 400,
  /** Display path of a synced file. */
  pathMax: 400,
} as const;

/** Minutes between two scheduled syncs of one source (D-250). */
export const KNOWLEDGE_SYNC_INTERVAL_MINUTES = 60;

/** Hours after which the next sync re-reads every file instead of the changes only (D-250). */
export const KNOWLEDGE_FULL_SYNC_HOURS = 24;

/** How long a started sync holds the source before the cron may start it again (crash cover). */
export const KNOWLEDGE_SYNC_LEASE_MINUTES = 30;

/** Cron of `knowledge.sync` (D-250): every 5 minutes it queues the sources whose sync is due. */
export const KNOWLEDGE_SYNC_CRON = '*/5 * * * *';

/** Failures that need a person: scheduled syncs stop until "Sync now" (D-250). */
export const SHAREPOINT_STOPPING_ERRORS: readonly SharepointSyncError[] = [
  'auth_failed',
  'forbidden',
  'site_not_found',
  'library_not_found',
  'too_many_folders',
];

/** Vault purpose of a source's client secret (SEC-03). */
export const sharepointSecretPurpose = (sourceId: string): string => `knowledge-source:${sourceId}`;

export const SHAREPOINT_COPY = {
  tab: 'SharePoint',
  uploadTab: 'Upload files',
  pluginTab: 'Connect a plug-in',
  pluginDetail: 'Microsoft 365 document libraries',
  mirrored:
    'Permissions are mirrored: agents only see documents the app could read at the last sync.',
  changeSite: 'Change site',
  nameLabel: 'Source name',
  wholeLibrary: 'Whole library',
  nextSync: 'Next sync',
  syncStopped: 'Scheduled syncs are stopped until you sync again.',
  reads: 'Reads',
  lastRound: 'Last sync',
  intro:
    'Read documents from a SharePoint site with a Microsoft Entra app. Weir syncs them every hour and mirrors who can read each file.',
  setupHint:
    'Register an app in Microsoft Entra with the Sites.Selected application permission (recommended) or Sites.Read.All, give it read access to the site, and create a client secret.',
  tenantIdLabel: 'Directory (tenant) ID',
  clientIdLabel: 'Application (client) ID',
  clientSecretLabel: 'Client secret',
  clientSecretHint: 'The secret value, not its ID. It is stored encrypted and never shown again.',
  siteUrlLabel: 'Site URL',
  siteUrlPlaceholder: 'https://contoso.sharepoint.com/sites/policies',
  findSite: 'Find site',
  librariesLabel: 'Libraries to read',
  folderLabel: (library: string) => `Folder in ${library}`,
  folderHint:
    'Leave empty to read the whole library, or enter a folder path such as Policies/Guests.',
  noLibraries: 'This site has no document libraries the app can read.',
  chooseLibrary: 'Choose at least one library.',
  connect: 'Connect and sync',
  connected: 'SharePoint connected',
  connectedDetail: 'The first sync has started.',
  fileTypes:
    'Text, Markdown, HTML, PDF and Word files up to 10 MB are read. Other files are skipped.',
  tenantId: 'Paste the directory (tenant) ID from the app’s overview in Microsoft Entra.',
  clientId: 'Paste the application (client) ID from the app’s overview in Microsoft Entra.',
  clientSecret: 'Paste the client secret value (not the secret ID).',
  siteUrl:
    'Paste the address of a SharePoint site, such as https://contoso.sharepoint.com/sites/policies.',
  folderPath: 'Use a folder path such as Policies/Guests, without the library name.',
  tooManyTargets: `Choose at most ${SHAREPOINT_LIMITS.maxTargets} libraries or folders.`,
  duplicateTarget: 'Each library or folder can be chosen once.',
  credentialsRefused:
    'Microsoft Entra refused the app’s credentials. Check the tenant ID, client ID and secret (secrets expire).',
  tenantUnknown: 'Microsoft Entra does not know this directory (tenant) ID.',
  siteForbidden:
    'The app cannot read this site. Grant it Sites.Selected access to the site, or Sites.Read.All, with admin consent.',
  siteNotFound: 'No SharePoint site was found at this address.',
  libraryUnknown: 'One of the chosen libraries is no longer on the site. Find the site again.',
  folderNotFound: (path: string) => `No folder ${path} was found in that library.`,
  unreachable: 'Microsoft could not be reached. Try again in a minute.',
  throttled: 'Microsoft asked Weir to slow down. Try again in a minute.',
  notSharepoint: 'Only SharePoint sources can be synced.',
  syncNow: 'Sync now',
  syncQueued: 'Sync started',
  syncAlreadyQueued: 'A sync is already waiting to start.',
  syncing: 'Syncing',
  syncFailed: 'Sync failed',
  lastSynced: 'Last synced',
  neverSynced: 'Not synced yet',
  removeConnection:
    'The connection and its client secret are deleted too. Nothing changes in SharePoint.',
  syncErrors: {
    auth_failed:
      'Microsoft Entra refused the app’s credentials. The client secret may have expired. Connect the site again with a new secret.',
    forbidden:
      'The app can no longer read this site. Check its Sites.Selected grant or Sites.Read.All consent, then sync again.',
    site_not_found: 'The site no longer exists. Remove this source or connect the new site.',
    library_not_found: 'A library this source reads no longer exists. Connect the site again.',
    unavailable: 'Microsoft could not be reached. Weir tries again at the next hourly sync.',
    too_many_folders: `A library has more than ${SHAREPOINT_LIMITS.maxFolders} folders under the chosen folder. Remove this source and connect a smaller folder or the whole library.`,
  } satisfies Record<SharepointSyncError, string>,
  skipped: (n: number) =>
    `${n} ${n === 1 ? 'file was' : 'files were'} not synced: larger than 10 MB, or over the limit of ${SHAREPOINT_LIMITS.maxFiles} files or the workspace’s 500 MB.`,
} as const;

const GUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;

const guidSchema = (message: string) => z.string().trim().toLowerCase().regex(GUID, message);

/** Graph IDs of drives (libraries) and items: `b!…` and base32-ish, URL safe. */
export const GRAPH_ID_PATTERN = /^[A-Za-z0-9!_-]{1,200}$/;

const SHAREPOINT_HOST = /^[a-z0-9][a-z0-9-]{0,62}\.sharepoint\.com$/;

/** A site address split for Graph's `/sites/{host}:/{path}`; null when it is not one. */
export interface SharepointSiteAddress {
  host: string;
  /** `/sites/name` or `/teams/name`, or null for the root site. */
  path: string | null;
}

/**
 * Parses a SharePoint site URL (D-250): https on `<tenant>.sharepoint.com` without credentials or a
 * port; `/sites/<name>` or `/teams/<name>` (anything after the site name, such as a library or a
 * page, is ignored), anything else is the root site. Personal OneDrive sites are not read.
 */
export function parseSharepointSiteUrl(raw: string): SharepointSiteAddress | null {
  let url: URL;
  try {
    url = new URL(raw.trim());
  } catch {
    return null;
  }
  if (url.protocol !== 'https:' || url.username || url.password || url.port) return null;
  const host = url.hostname.toLowerCase();
  if (!SHAREPOINT_HOST.test(host)) return null;
  let segments: string[];
  try {
    segments = url.pathname
      .split('/')
      .filter(Boolean)
      .map((s) => decodeURIComponent(s));
  } catch {
    return null;
  }
  const [first, second] = segments;
  if (first?.toLowerCase() === 'personal') return null;
  if (first && ['sites', 'teams'].includes(first.toLowerCase())) {
    // biome-ignore lint/suspicious/noControlCharactersInRegex: refusing control characters is the point.
    if (!second || /[\u0000-\u001f\u007f]/.test(second) || second.length > 200) return null;
    return { host, path: `/${first.toLowerCase()}/${second}` };
  }
  return { host, path: null };
}

/**
 * A folder path inside a library: trimmed, slashes collapsed, no leading or trailing slash, no `.`
 * or `..` segments and no control characters. Empty means the whole library (null).
 */
export function normaliseFolderPath(raw: string): string | null | undefined {
  const segments = raw
    .replaceAll('\\', '/')
    .split('/')
    .map((s) => s.trim())
    .filter(Boolean);
  if (segments.length === 0) return null;
  // biome-ignore lint/suspicious/noControlCharactersInRegex: refusing control characters is the point.
  if (segments.some((s) => s === '.' || s === '..' || /[\u0000-\u001f\u007f]/.test(s))) {
    return undefined;
  }
  const path = segments.join('/');
  return path.length > SHAREPOINT_LIMITS.folderPathMax ? undefined : path;
}

const siteUrlSchema = z
  .string()
  .trim()
  .max(SHAREPOINT_LIMITS.siteUrlMax, SHAREPOINT_COPY.siteUrl)
  .refine((value) => parseSharepointSiteUrl(value) !== null, SHAREPOINT_COPY.siteUrl);

const credentialFields = {
  tenantId: guidSchema(SHAREPOINT_COPY.tenantId),
  clientId: guidSchema(SHAREPOINT_COPY.clientId),
  clientSecret: z
    .string()
    .trim()
    .min(SHAREPOINT_LIMITS.secretMin, SHAREPOINT_COPY.clientSecret)
    .max(SHAREPOINT_LIMITS.secretMax, SHAREPOINT_COPY.clientSecret)
    .regex(/^[\x21-\x7e]+$/, SHAREPOINT_COPY.clientSecret),
};

/** Step 1 in the console: check the app and find the site's libraries (nothing is stored). */
export const inspectSharepointSiteSchema = z.strictObject({
  ...credentialFields,
  siteUrl: siteUrlSchema,
});
export type InspectSharepointSiteInput = z.input<typeof inspectSharepointSiteSchema>;

/** One library, or one folder in it, that a source reads. */
export const sharepointTargetSchema = z.strictObject({
  libraryId: z.string().regex(GRAPH_ID_PATTERN, SHAREPOINT_COPY.libraryUnknown),
  folder: z
    .string()
    .max(SHAREPOINT_LIMITS.folderPathMax + 50, SHAREPOINT_COPY.folderPath)
    .nullable()
    .default(null)
    .transform((value, ctx) => {
      if (value === null) return null;
      const path = normaliseFolderPath(value);
      if (path === undefined) {
        ctx.addIssue({ code: 'custom', message: SHAREPOINT_COPY.folderPath });
        return z.NEVER;
      }
      return path;
    }),
});
export type SharepointTargetInput = z.input<typeof sharepointTargetSchema>;

export const connectSharepointSourceSchema = z
  .strictObject({
    name: knowledgeSourceNameSchema,
    ...credentialFields,
    siteUrl: siteUrlSchema,
    targets: z
      .array(sharepointTargetSchema)
      .min(1, SHAREPOINT_COPY.chooseLibrary)
      .max(SHAREPOINT_LIMITS.maxTargets, SHAREPOINT_COPY.tooManyTargets),
  })
  .superRefine((value, ctx) => {
    const seen = new Set<string>();
    for (const target of value.targets) {
      const key = `${target.libraryId}/${(target.folder ?? '').toLowerCase()}`;
      if (seen.has(key)) {
        ctx.addIssue({
          code: 'custom',
          path: ['targets'],
          message: SHAREPOINT_COPY.duplicateTarget,
        });
        return;
      }
      seen.add(key);
    }
  });
export type ConnectSharepointSourceInput = z.input<typeof connectSharepointSourceSchema>;

/** A document library the app can read. */
export interface SharepointLibraryOption {
  id: string;
  name: string;
}

/** What "Find site" shows: the site and its libraries. Never the secret. */
export interface SharepointSiteInspection {
  siteName: string;
  siteUrl: string;
  libraries: SharepointLibraryOption[];
}

/** One library or folder a source reads, as stored (`knowledge_sharepoint.targets`). */
export interface SharepointTarget {
  libraryId: string;
  libraryName: string;
  /** Graph item ID of the folder, or null for the whole library. */
  folderId: string | null;
  /** The folder's path in the library, for display; null for the whole library. */
  folderPath: string | null;
}

export const emptySyncStats = (): SharepointSyncStats => ({
  added: 0,
  updated: 0,
  removed: 0,
  noAccess: 0,
  skipped: 0,
});

/**
 * FR-55 mirrored permissions of a synced document (`knowledge_documents.acl`, D-251): whether the
 * connection could read it at sync time, and SharePoint's permission entries as IDs only (no
 * names or email addresses). `permissions` is null when SharePoint would not list them.
 */
export interface SharepointDocumentAcl {
  readable: boolean;
  source: 'sharepoint';
  syncedAt: string;
  permissions: SharepointPermissionEntry[] | null;
}

export interface SharepointPermissionEntry {
  roles: string[];
  /** Who the entry grants: an Entra user, group or app, a SharePoint group or user, or a link. */
  kind: 'user' | 'group' | 'application' | 'site_group' | 'site_user' | 'link' | 'other';
  /** Entra object ID or SharePoint group ID; null for links. */
  id: string | null;
  /** Sharing link scope: anonymous, organization or users. */
  scope: string | null;
  inherited: boolean;
}

/** Permission entries kept per document. */
export const SHAREPOINT_ACL_MAX_ENTRIES = 100;
