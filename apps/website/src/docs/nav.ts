// The docs' pages, in reading order (D-216). Each has content/docs/<slug>.mdx; the introduction is
// content/docs/index.mdx and is served at /docs.

interface DocLink {
  readonly slug: string;
  readonly title: string;
}

export interface DocGroup {
  readonly title: string;
  readonly items: readonly DocLink[];
}

export const DOC_GROUPS: readonly DocGroup[] = [
  {
    title: 'Get started',
    items: [
      { slug: '', title: 'Introduction' },
      { slug: 'quickstart', title: 'Quickstart' },
      { slug: 'core-concepts', title: 'Core concepts' },
    ],
  },
  {
    title: 'Concepts',
    items: [
      { slug: 'events', title: 'Events' },
      { slug: 'flows', title: 'Flows' },
      { slug: 'agents', title: 'Agents' },
      { slug: 'contracts', title: 'Contracts' },
      { slug: 'approvals', title: 'Approvals' },
      { slug: 'hand-offs', title: 'Hand-offs' },
      { slug: 'audit-trail', title: 'Audit trail' },
    ],
  },
  {
    title: 'Build',
    items: [
      { slug: 'canvas-editor', title: 'Canvas editor' },
      { slug: 'typescript-sdk', title: 'TypeScript SDK' },
      { slug: 'cli', title: 'CLI' },
      { slug: 'cli-commands', title: 'CLI command reference' },
      { slug: 'mcp-server', title: 'MCP server' },
      { slug: 'knowledge-sources', title: 'Knowledge sources' },
      { slug: 'webhooks-and-channels', title: 'Webhooks and channels' },
    ],
  },
  {
    title: 'Integrations',
    items: [
      { slug: 'aircall', title: 'Aircall' },
      { slug: 'hubspot', title: 'HubSpot' },
      { slug: 'microsoft-teams', title: 'Microsoft Teams' },
      { slug: 'stripe', title: 'Stripe' },
    ],
  },
  {
    title: 'Operate',
    items: [
      { slug: 'members-and-roles', title: 'Members and roles' },
      { slug: 'versions-and-rollbacks', title: 'Versions and rollbacks' },
      { slug: 'monitoring', title: 'Monitoring' },
      { slug: 'security-and-sso', title: 'Security and SSO' },
      { slug: 'data-and-privacy', title: 'Data and privacy' },
    ],
  },
];

/** Pages outside the sidebar: reached from the tabs above it. */
const EXTRA_DOCS: readonly DocLink[] = [{ slug: 'changelog', title: 'Changelog' }];

export interface DocEntry extends DocLink {
  readonly group: string;
  readonly href: string;
}

export const docHref = (slug: string): string => (slug === '' ? '/docs' : `/docs/${slug}`);

export const DOCS: readonly DocEntry[] = [
  ...DOC_GROUPS.flatMap((g) =>
    g.items.map((d) => ({ ...d, group: g.title, href: docHref(d.slug) })),
  ),
  ...EXTRA_DOCS.map((d) => ({ ...d, group: 'Docs', href: docHref(d.slug) })),
];

export function findDoc(slug: string): DocEntry | undefined {
  return DOCS.find((d) => d.slug === slug);
}

/** The pages before and after one in the sidebar's reading order. */
export function neighbours(slug: string): { prev?: DocEntry; next?: DocEntry } {
  const inSidebar = DOCS.filter((d) => d.group !== 'Docs');
  const i = inSidebar.findIndex((d) => d.slug === slug);
  if (i < 0) return {};
  const prev = inSidebar[i - 1];
  const next = inSidebar[i + 1];
  return { ...(prev ? { prev } : {}), ...(next ? { next } : {}) };
}

/** The tabs above the docs: which one a page belongs to. */
export type DocsTab = 'guides' | 'sdk' | 'api' | 'changelog';

export const DOCS_TABS: readonly { id: DocsTab; label: string; href: string }[] = [
  { id: 'guides', label: 'Guides', href: '/docs' },
  { id: 'sdk', label: 'TypeScript SDK', href: '/docs/typescript-sdk' },
  { id: 'api', label: 'API reference', href: '/api-reference' },
  { id: 'changelog', label: 'Changelog', href: '/docs/changelog' },
];

export function tabFor(slug: string): DocsTab {
  if (slug === 'typescript-sdk') return 'sdk';
  if (slug === 'changelog') return 'changelog';
  return 'guides';
}
