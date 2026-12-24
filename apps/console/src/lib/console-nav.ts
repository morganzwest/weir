// Console navigation model (T1.3, FR-123, CONVENTIONS §9, prototype-notes/shell-core.md §2):
// sidebar groups and items, settings tabs, breadcrumbs, the active item and where switching
// workspace goes. Pure: shared by the shell's client components and by unit tests.

import {
  Activity,
  Blocks,
  BookLock,
  BookOpen,
  Bot,
  CodeXml,
  Headset,
  Inbox,
  LayoutDashboard,
  type LucideIcon,
  Play,
  ScrollText,
  Settings,
  Shield,
  ShieldCheck,
  SlidersHorizontal,
  Workflow,
  Zap,
} from 'lucide-react';

export type NavKey =
  | 'overview'
  | 'events'
  | 'runs'
  | 'approvals'
  | 'handoffs'
  | 'flows'
  | 'agents'
  | 'contracts'
  | 'knowledge'
  | 'ledger'
  | 'guardrails'
  | 'developers'
  | 'settings';

export interface NavItem {
  key: NavKey;
  /** Sidebar label, page title and command palette entry. */
  label: string;
  icon: LucideIcon;
}

interface NavGroup {
  label: string;
  items: readonly NavItem[];
}

export type NavSectionKey = 'operate' | 'build' | 'govern' | 'platform';

/**
 * A rail section (D-354): the rail shows the sections, the side panel the groups of the one in
 * view. Operate opens with "Needs you", the two queues where a person must act.
 */
export interface NavSection {
  key: NavSectionKey;
  label: string;
  icon: LucideIcon;
  groups: readonly NavGroup[];
}

const item = (key: NavKey, label: string, icon: LucideIcon): NavItem => ({ key, label, icon });

export const NAV_SECTIONS: readonly NavSection[] = [
  {
    key: 'operate',
    label: 'Operate',
    icon: Activity,
    groups: [
      {
        label: 'Needs you',
        items: [
          item('approvals', 'Approvals', Inbox),
          // D-275: conversations handed to a person.
          item('handoffs', 'Hand-offs', Headset),
        ],
      },
      {
        label: 'Operate',
        items: [
          item('overview', 'Overview', LayoutDashboard),
          item('runs', 'Runs', Play),
          item('events', 'Events', Zap),
        ],
      },
    ],
  },
  {
    key: 'build',
    label: 'Build',
    icon: Blocks,
    groups: [
      {
        label: 'Build',
        items: [
          item('flows', 'Flows', Workflow),
          item('agents', 'Agents', Bot),
          item('contracts', 'Contracts', ScrollText),
          item('knowledge', 'Knowledge', BookOpen),
        ],
      },
    ],
  },
  {
    key: 'govern',
    label: 'Govern',
    icon: ShieldCheck,
    groups: [
      {
        label: 'Govern',
        items: [item('ledger', 'Audit ledger', BookLock), item('guardrails', 'Guardrails', Shield)],
      },
    ],
  },
  {
    key: 'platform',
    label: 'Platform',
    icon: SlidersHorizontal,
    groups: [
      {
        label: 'Platform',
        items: [item('developers', 'Developers', CodeXml), item('settings', 'Settings', Settings)],
      },
    ],
  },
];

/** Every page in rail order: the command palette's Pages group. */
export const NAV_ITEMS: readonly NavItem[] = NAV_SECTIONS.flatMap((section) =>
  section.groups.flatMap((group) => group.items),
);

const SECTION_OF = new Map<NavKey, NavSection>(
  NAV_SECTIONS.flatMap((section) =>
    section.groups.flatMap((group) => group.items.map((entry) => [entry.key, section] as const)),
  ),
);

/** The rail section a page belongs to. */
export function navSectionOf(key: NavKey): NavSection {
  return SECTION_OF.get(key) ?? (NAV_SECTIONS[0] as NavSection);
}

export function navSection(key: NavSectionKey): NavSection {
  return NAV_SECTIONS.find((section) => section.key === key) ?? (NAV_SECTIONS[0] as NavSection);
}

/** The section the side panel opens on for a path: the current page's, else Operate. */
export function sectionForPath(pathname: string): NavSectionKey {
  const key = activeNavKey(pathname);
  return key ? navSectionOf(key).key : 'operate';
}

const NAV_BY_KEY = new Map<string, NavItem>(NAV_ITEMS.map((item) => [item.key, item]));

/** The nav item for a section key, or undefined for anything else. */
function navItem(key: string): NavItem | undefined {
  return NAV_BY_KEY.get(key);
}

/**
 * The side rail of Settings and Developers (D-338): one registry per area. A page belongs to a
 * group, the group says what the page changes (this workspace or the whole organisation), and the
 * page's description and keywords are the copy its header and rail search use. A new page is one
 * entry here plus its branch in the area's `[tab]` page; nothing else lists the pages.
 */
export type RailScope = 'workspace' | 'organisation';

export interface RailPage<K extends string> {
  key: K;
  label: string;
  /** One line under the page title. */
  description: string;
  /** Extra words the rail filter matches besides the label (what is on the page). */
  keywords: readonly string[];
}

export interface RailGroup<K extends string> {
  /** Null for the ungrouped pages at the top of the rail. */
  label: string | null;
  /** What the group's pages change; shown as a tag on each page's header. */
  scope: RailScope | null;
  pages: readonly RailPage<K>[];
}

export const RAIL_SCOPE_LABEL: Readonly<Record<RailScope, string>> = {
  workspace: 'This workspace',
  organisation: 'Organisation',
};

export type SettingsTab =
  | 'integrations'
  | 'handoffs'
  | 'general'
  | 'workspaces'
  | 'members'
  | 'security'
  | 'providers'
  | 'billing'
  | 'privacy';

/** Settings (FR-120's six pages plus Security, Integrations and Hand-offs, D-338). */
export const SETTINGS_NAV: readonly RailGroup<SettingsTab>[] = [
  {
    label: 'This workspace',
    scope: 'workspace',
    pages: [
      {
        key: 'integrations',
        label: 'Integrations',
        description: 'Apps your team works in: the HubSpot help desk and Microsoft Teams.',
        keywords: ['hubspot', 'teams', 'microsoft', 'help desk', 'channels', 'notifications'],
      },
      {
        key: 'handoffs',
        // Not "Hand-offs", which is the sidebar's queue of handed-off conversations.
        label: 'Hand-off rules',
        description: 'Who a conversation goes to when an agent or flow hands it to a person.',
        keywords: ['hand-off', 'handoff', 'person', 'duty manager', 'escalation'],
      },
    ],
  },
  {
    label: 'Organisation',
    scope: 'organisation',
    pages: [
      {
        key: 'general',
        label: 'General',
        description: 'Your organisation’s name, address in Weir and data region.',
        keywords: ['organisation', 'name', 'slug', 'region', 'time zone'],
      },
      {
        key: 'workspaces',
        label: 'Workspaces',
        description: 'Separate spaces for teams or environments, each with its own data.',
        keywords: ['workspace', 'environment', 'archive'],
      },
      {
        key: 'members',
        label: 'Members',
        description: 'Who can sign in, their roles, invitations and who covers for whom.',
        keywords: ['people', 'invite', 'roles', 'owner', 'admin', 'cover', 'out of office'],
      },
      {
        key: 'security',
        label: 'Security',
        description: 'How people sign in, and how accounts are created and removed.',
        keywords: [
          'two-factor',
          '2fa',
          'mfa',
          'sso',
          'saml',
          'single sign-on',
          'scim',
          'provisioning',
        ],
      },
      {
        key: 'providers',
        label: 'Model providers',
        description: 'The model providers agents use, and the engines behind decision agents.',
        keywords: [
          'models',
          'llm',
          'anthropic',
          'openai',
          'google',
          'mistral',
          'azure',
          'decision engines',
        ],
      },
      {
        key: 'billing',
        label: 'Billing and usage',
        description: 'Your plan, usage, invoices, model spend and spend alerts.',
        keywords: ['plan', 'invoice', 'usage', 'spend', 'alerts', 'cost'],
      },
      {
        key: 'privacy',
        label: 'Data and privacy',
        description: 'Where your data lives, how long it is kept and how to export it.',
        keywords: ['export', 'retention', 'gdpr', 'region', 'isolation'],
      },
    ],
  },
];

export type DeveloperTab =
  | 'api-keys'
  | 'oauth-clients'
  | 'webhooks'
  | 'mcp'
  | 'connections'
  | 'api';

/** Developers (prototype gov-pages.md §3, regrouped by direction, D-338). Every page is per workspace. */
export const DEVELOPER_NAV: readonly RailGroup<DeveloperTab>[] = [
  {
    label: 'Access',
    scope: 'workspace',
    pages: [
      {
        key: 'api-keys',
        label: 'API keys',
        description: 'Keys that let systems send events, call contracts and read runs.',
        keywords: ['key', 'token', 'scopes', 'revoke'],
      },
      {
        key: 'oauth-clients',
        label: 'OAuth clients',
        description: 'MCP clients people allowed to act as them through OAuth.',
        keywords: ['oauth', 'authorised', 'claude', 'mcp', 'revoke'],
      },
    ],
  },
  {
    label: 'Into Weir',
    scope: 'workspace',
    pages: [
      {
        key: 'webhooks',
        label: 'Webhooks',
        description: 'Endpoints other systems post to; each delivery becomes an event.',
        keywords: ['inbound', 'endpoint', 'signature', 'hmac', 'deliveries'],
      },
      {
        key: 'mcp',
        label: 'MCP server',
        description: 'Let MCP clients such as Claude call this workspace’s contracts as tools.',
        keywords: ['mcp', 'claude', 'tools', 'handshake'],
      },
    ],
  },
  {
    label: 'Out of Weir',
    scope: 'workspace',
    pages: [
      {
        key: 'connections',
        label: 'Connections',
        description: 'Remote MCP servers whose tools agents and flows call as contracts.',
        keywords: ['connector', 'outbound', 'remote mcp', 'tool policies'],
      },
    ],
  },
  {
    label: 'Build',
    scope: 'workspace',
    pages: [
      {
        key: 'api',
        label: 'API and SDK',
        description: 'Send events and read runs over HTTP, or from TypeScript with the SDK.',
        keywords: ['http', 'rest', 'openapi', 'sdk', 'typescript', 'curl'],
      },
    ],
  },
];

const pagesOf = <K extends string>(groups: readonly RailGroup<K>[]) =>
  groups.flatMap((group) => group.pages);

/** Every settings page in rail order (`/settings/[tab]`). */
export const SETTINGS_TABS: readonly RailPage<SettingsTab>[] = pagesOf(SETTINGS_NAV);

export function isSettingsTab(value: string): value is SettingsTab {
  return SETTINGS_TABS.some((tab) => tab.key === value);
}

/** Every Developers page in rail order (`/developers/[tab]`). */
export const DEVELOPER_TABS: readonly RailPage<DeveloperTab>[] = pagesOf(DEVELOPER_NAV);

export function isDeveloperTab(value: string): value is DeveloperTab {
  return DEVELOPER_TABS.some((tab) => tab.key === value);
}

/** A rail page and the group it sits in, for the page header (title, scope, description). */
export function railPage<K extends string>(
  groups: readonly RailGroup<K>[],
  key: K,
): { page: RailPage<K>; group: RailGroup<K> } | null {
  for (const group of groups) {
    const page = group.pages.find((item) => item.key === key);
    if (page) return { page, group };
  }
  return null;
}

/**
 * Pages that moved in D-338, by `{section}/{tab}`, and where they live now (relative to the
 * workspace). Old links, bookmarks and the HubSpot install callback keep working: the old route
 * redirects here with its query string.
 */
export const MOVED_PAGES: Readonly<Record<string, string>> = {
  'developers/integrations': 'settings/integrations',
  'developers/http-api': 'developers/api',
  'developers/sdk': 'developers/api?view=sdk',
};

/** The rail entries whose filter matches `query` (label, description or keywords), in order. */
export function filterRail<K extends string>(
  groups: readonly RailGroup<K>[],
  query: string,
): RailGroup<K>[] {
  const needle = query.trim().toLowerCase();
  if (needle === '') return [...groups];
  return groups
    .map((group) => ({
      ...group,
      pages: group.pages.filter((page) =>
        [page.label, page.description, ...page.keywords].some((text) =>
          text.toLowerCase().includes(needle),
        ),
      ),
    }))
    .filter((group) => group.pages.length > 0);
}

export type ProfileTab = 'notifications' | 'out-of-office';

/** Profile in a workspace (`/profile/[tab]`, D-281): the member's own settings for the organisation. */
export const PROFILE_TABS: readonly { key: ProfileTab; label: string }[] = [
  { key: 'notifications', label: 'Notifications' },
  { key: 'out-of-office', label: 'Out of office' },
];

export function isProfileTab(value: string): value is ProfileTab {
  return PROFILE_TABS.some((tab) => tab.key === value);
}

/**
 * Profile is not in the sidebar: `/profile/[tab]` is a known page with its own crumb. The tab it
 * shows (`/profile` opens the first), or null for any other path.
 */
function profileTabOf(path: ConsolePath | null): ProfileTab | null {
  if (path?.section !== 'profile') return null;
  const [tab, ...more] = path.rest;
  if (more.length > 0) return null;
  if (tab === undefined) return 'notifications';
  return isProfileTab(tab) ? tab : null;
}

/** The rail page label of `/settings/[tab]` or `/developers/[tab]`, or null for other sections. */
function tabLabelOf(section: NavKey, tab: string): string | null {
  const pages: readonly RailPage<string>[] | null =
    section === 'settings' ? SETTINGS_TABS : section === 'developers' ? DEVELOPER_TABS : null;
  return pages?.find((page) => page.key === tab)?.label ?? null;
}

/** Sections whose second segment is a tab rather than a record (`/settings/[tab]`, …). */
const TABBED: Partial<Record<NavKey, (value: string) => boolean>> = {
  settings: isSettingsTab,
  developers: isDeveloperTab,
};

/** Sections with a detail page (`/{section}/[id]`) and the crumb shown until its name is known. */
const DETAIL_FALLBACK: Partial<Record<NavKey, string | null>> = {
  // null: the ID itself (prototype: `Run {id}`).
  runs: null,
  flows: 'Flow',
  agents: 'Agent',
  contracts: 'Contract',
};

export interface ConsolePath {
  org: string;
  ws: string;
  /** First segment after the workspace ('' for the workspace root). */
  section: string;
  rest: string[];
}

/** Splits `/{org}/{ws}/{section}/…`; null for paths outside the console (auth pages, `/`). */
export function parseConsolePath(pathname: string): ConsolePath | null {
  const segments = pathname
    .split('/')
    .filter((segment) => segment !== '')
    .map((segment) => {
      try {
        return decodeURIComponent(segment);
      } catch {
        return segment;
      }
    });
  const [org, ws, section = '', ...rest] = segments;
  if (org === undefined || ws === undefined || !ws.startsWith('ws_')) return null;
  return { org, ws, section, rest };
}

/** `/{org}/{ws}` with every segment encoded (D-88). */
export function workspaceBase(orgSlug: string, workspaceId: string): string {
  return `/${encodeURIComponent(orgSlug)}/${encodeURIComponent(workspaceId)}`;
}

/** Whether the path is a page the console has: a nav section, a detail or a settings tab. */
function knownPage(path: ConsolePath): NavKey | null {
  const item = navItem(path.section);
  if (!item) return null;
  const isTab = TABBED[item.key];
  if (isTab) {
    const [tab, ...more] = path.rest;
    return more.length === 0 && (tab === undefined || isTab(tab)) ? item.key : null;
  }
  if (path.rest.length === 0) return item.key;
  return path.rest.length === 1 && item.key in DETAIL_FALLBACK ? item.key : null;
}

/** The sidebar item to highlight; detail routes highlight their list (prototype §2.1). */
export function activeNavKey(pathname: string): NavKey | null {
  const path = parseConsolePath(pathname);
  return path ? knownPage(path) : null;
}

export interface Crumb {
  label: string;
  href?: string;
}

/**
 * `{section} / {page}` or `{section} / {list (link)} / {detail}` (D-354; the workspace is in the
 * side panel's switcher, so it is no longer the first crumb). `detailLabel` is the record's name
 * once the detail page knows it. Profile and the setup guide sit outside the sections.
 */
export function breadcrumbsFor(pathname: string, detailLabel?: string): Crumb[] {
  const path = parseConsolePath(pathname);
  if (profileTabOf(path)) return [{ label: 'Account' }, { label: 'Profile' }];
  if (path?.section === 'setup' && path.rest.length === 0) {
    return [{ label: 'Account' }, { label: 'Setup guide' }];
  }
  const key = path ? knownPage(path) : null;
  const item = key ? navItem(key) : undefined;
  if (!path || !item) return [{ label: 'Not found' }];
  const crumbs: Crumb[] = [{ label: navSectionOf(item.key).label }];
  const [id] = path.rest;
  if (id === undefined) return [...crumbs, { label: item.label }];
  const tabLabel = tabLabelOf(item.key, id);
  if (tabLabel !== null) {
    // D-338: `{workspace} / Settings (link) / Security`.
    return [
      ...crumbs,
      { label: item.label, href: `${workspaceBase(path.org, path.ws)}/${item.key}` },
      { label: tabLabel },
    ];
  }
  return [
    ...crumbs,
    { label: item.label, href: `${workspaceBase(path.org, path.ws)}/${item.key}` },
    { label: detailLabel ?? DETAIL_FALLBACK[item.key] ?? id },
  ];
}

/**
 * Where switching to another workspace goes: the same page, a detail route's list, or the
 * overview (DECISIONS Appendix A, shell#11). Filters in the query string are per workspace, so
 * they are dropped.
 */
export function switchWorkspacePath(pathname: string, orgSlug: string, workspaceId: string) {
  const target = workspaceBase(orgSlug, workspaceId);
  const path = parseConsolePath(pathname);
  // Profile settings are per organisation, so the same tab in the other workspace.
  const profileTab = profileTabOf(path);
  if (profileTab) return `${target}/profile/${profileTab}`;
  const item = path ? navItem(path.section) : undefined;
  if (!path || !item) return `${target}/overview`;
  if (item.key === 'settings') {
    const [tab] = path.rest;
    if (tab === undefined) return `${target}/settings`;
    return `${target}/settings/${isSettingsTab(tab) ? tab : 'general'}`;
  }
  const moved = MOVED_PAGES[`${item.key}/${path.rest[0] ?? ''}`];
  if (path.rest.length === 1 && moved !== undefined) return `${target}/${moved.split('?')[0]}`;
  if (item.key === 'developers') {
    const [tab] = path.rest;
    return tab !== undefined && isDeveloperTab(tab)
      ? `${target}/developers/${tab}`
      : `${target}/developers`;
  }
  return `${target}/${item.key}`;
}

/** Initials of the first two words, upper case (prototype §8); '?' for a blank name. */
export function workspaceInitials(name: string): string {
  const initials = name
    .trim()
    .split(/\s+/)
    .filter((word) => word !== '')
    .slice(0, 2)
    .map((word) => word.charAt(0).toUpperCase())
    .join('');
  return initials || '?';
}
