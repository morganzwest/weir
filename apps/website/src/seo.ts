// Search and link-preview metadata for the website (D-334): the site's own URL, a description for
// every design page, and the canonical, Open Graph and Twitter fields each page shares.

import type { Metadata } from 'next';

const appUrl = (process.env.NEXT_PUBLIC_APP_URL ?? 'http://127.0.0.1:3000').replace(/\/+$/, '');

/**
 * The website's own origin. NEXT_PUBLIC_SITE_URL when set; otherwise the app URL without its
 * `app.` host, which is how Caddy lays the hosts out (app.<domain> is the console, <domain> the
 * site), so production needs no new build variable.
 */
export const SITE_URL = (
  process.env.NEXT_PUBLIC_SITE_URL ?? appUrl.replace(/^(https?:\/\/)app\./, '$1')
).replace(/\/+$/, '');

export const SITE_NAME = 'Weir';

export const DEFAULT_DESCRIPTION =
  'Weir is the control layer for AI agents, on your own server. Agents act through typed contracts, people approve what matters, and every step lands in a tamper-evident audit trail.';

/** The shared link-preview image (public/og-image.png, 1200 x 630). */
export const OG_IMAGE = {
  url: '/og-image.png',
  width: 1200,
  height: 630,
  alt: 'Weir: the control layer for AI agents',
};

/** Titles for search results, where the design page's own <title> reads poorly. */
export const PAGE_TITLES: Readonly<Record<string, string>> = {
  '/': 'Weir: the control layer for AI agents',
};

/** One description per design page, in the site's voice (British English, no em dashes). */
const PAGE_DESCRIPTIONS: Readonly<Record<string, string>> = {
  '/': 'Run AI agents on your own server without letting go of the decisions. Agents act through typed contracts, people approve what matters, and everything is audited. Source-available and free to run.',
  '/agents':
    'Agents that do the work and hand it to each other. Each Weir agent acts only through the contracts you grant it, within the limits you set.',
  '/approvals':
    'Put a person in the loop where it matters. Weir routes approvals with deadlines and context, so agents wait for a decision instead of guessing.',
  '/audit':
    'A tamper-evident audit trail for every agent action, approval and event, hash-chained and exportable for your auditors.',
  '/blog':
    'Practical notes on running AI agents in operations: permissions, approvals, audit trails and prompt injection, from the team building Weir.',
  '/brand': 'The Weir logo, colours, type and press kit, with guidance on using them.',
  '/careers': 'Join the team building Weir, the control layer for AI agents. See our open roles.',
  '/contracts':
    'Typed contracts are the only way a Weir agent can act. Each one has a schema, limits and a policy, so every action is checked before it runs.',
  '/docs':
    'Get started with Weir: core concepts, quickstart, flows, agents, contracts, approvals and the audit trail.',
  '/events':
    'Every trigger in Weir is an event: from your property system, a webhook, an agent or a flow, checked and recorded by one gateway.',
  '/finance':
    'AI agents for finance operations: refunds, credits and supplier invoices handled fast, with sign-off limits and a full audit trail.',
  '/flows':
    'Build durable workflows on a canvas or in TypeScript. Weir flows retry, wait for approvals and survive restarts, with every step recorded.',
  '/guest-experience':
    'AI agents for guest experience: answer guest messages, handle early check-ins and resolve issues, with people approving what matters.',
  '/guides':
    'Step-by-step guides to building approval flows, connecting your systems and governing AI agents with Weir.',
  '/install':
    'Run Weir on your own server. Start it from source today, see what the server needs, and follow the one-command installer.',
  '/it-security':
    'AI agents your security team can sign off: tenant isolation, encrypted secrets, single sign-on, SCIM and a tamper-evident audit trail.',
  '/licence':
    'What you can do with Weir, in plain words: free to run and change inside your own company, with every feature. Reselling and hosting for clients need a commercial licence.',
  '/operations':
    'AI agents for operations teams: maintenance, supplier quotes and requests handled end to end, inside the rules you set.',
  '/privacy':
    'How Weir collects, uses and protects personal data, how long it is kept and the rights you have.',
  '/dpa':
    'The data processing agreement under which Weir processes personal data for its customers, with subprocessors and security measures.',
  '/professional-services':
    'AI agents for professional services: intake, quotes and client requests handled quickly, with approvals and an audit trail.',
  '/property-management':
    'AI agents for property management: tenant messages, faults and maintenance handled end to end, with people in the loop.',
  '/relocation':
    'AI agents for relocation teams: bookings, moves and supplier coordination handled for you, with approvals where they count.',
  '/security':
    'What Weir protects on your own server, how it keeps agents inside the lines, and which parts of the work are yours.',
  '/terms':
    'The terms of service for using Weir: accounts, acceptable use, your data, AI outputs, liability and ending the agreement.',
  '/api-reference':
    'The Weir public API v1 reference: events, runs, approvals and webhooks, with examples.',
};

/** Open Graph article fields for a blog post (D-344). */
export interface ArticleFacts {
  /** YYYY-MM-DD */
  readonly publishedTime: string;
  /** YYYY-MM-DD */
  readonly modifiedTime: string;
  readonly authors: readonly string[];
  readonly section: string;
}

/** Metadata for one page: title, description, canonical URL, Markdown twin, Open Graph and Twitter card. */
export function pageMetadata(
  path: string,
  title: string,
  description?: string,
  /** The page's Markdown twin, such as /docs/flows.md (D-336). */
  markdown?: string,
  /** For a blog post: shared as an article rather than a website (D-344). */
  article?: ArticleFacts,
): Metadata {
  const desc = description ?? PAGE_DESCRIPTIONS[path] ?? DEFAULT_DESCRIPTION;
  return {
    title,
    description: desc,
    alternates: {
      canonical: path,
      ...(markdown ? { types: { 'text/markdown': markdown } } : {}),
    },
    openGraph: {
      ...(article
        ? {
            type: 'article',
            publishedTime: article.publishedTime,
            modifiedTime: article.modifiedTime,
            authors: [...article.authors],
            section: article.section,
          }
        : { type: 'website' }),
      siteName: SITE_NAME,
      locale: 'en_GB',
      url: path,
      title,
      description: desc,
      images: [OG_IMAGE],
    },
    twitter: { card: 'summary_large_image', title, description: desc, images: [OG_IMAGE.url] },
  };
}
