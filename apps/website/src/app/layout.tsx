import type { Metadata, Viewport } from 'next';
import type { ReactNode } from 'react';
import '../docs/docs.css';
import '../docs/blog.css';
import '../home/hero-demo.css';
import './fonts.css';
import { DEFAULT_DESCRIPTION, OG_IMAGE, SITE_NAME, SITE_URL } from '../seo';

// Defaults for every page (D-334). The favicon, SVG icon and Apple touch icon are the files beside
// this layout (favicon.ico, icon.svg, apple-icon.png), which Next links from every page; each page
// adds its own title, description and canonical URL through pageMetadata() in src/seo.ts.
export const metadata: Metadata = {
  metadataBase: new URL(SITE_URL),
  title: { default: 'Weir: the control layer for AI agents', template: '%s' },
  description: DEFAULT_DESCRIPTION,
  applicationName: SITE_NAME,
  authors: [{ name: SITE_NAME, url: SITE_URL }],
  keywords: [
    'AI agents',
    'agent governance',
    'workflow automation',
    'human in the loop',
    'approvals',
    'audit trail',
    'typed contracts',
    'operations automation',
  ],
  robots: { index: true, follow: true },
  formatDetection: { telephone: false, email: false, address: false },
  openGraph: {
    type: 'website',
    siteName: SITE_NAME,
    locale: 'en_GB',
    url: '/',
    title: 'Weir: the control layer for AI agents',
    description: DEFAULT_DESCRIPTION,
    images: [OG_IMAGE],
  },
  twitter: { card: 'summary_large_image', images: [OG_IMAGE.url] },
};

export const viewport: Viewport = { themeColor: '#16181D', colorScheme: 'dark light' };

/** Who publishes the site, for search engines (schema.org). */
const ORGANISATION_LD = JSON.stringify({
  '@context': 'https://schema.org',
  '@type': 'Organization',
  name: SITE_NAME,
  url: SITE_URL,
  logo: `${SITE_URL}/brand/weir-app-icon.png`,
  description: DEFAULT_DESCRIPTION,
});

/**
 * The design's style sheets match inline styles as the browser writes them (selectors such as
 * [style*="padding: 112px 0"] or [style*="background: rgb(198, 244, 50)"]). Server-rendered React
 * writes "padding:112px 0", so before first paint each server-rendered style attribute is rewritten
 * in the browser's own form. Elements React creates or updates later already have that form.
 */
const STYLE_SYNC =
  "for(const e of document.querySelectorAll('body [style]'))e.setAttribute('style',e.style.cssText)";

export default function RootLayout({ children }: { children: ReactNode }) {
  return (
    <html lang="en-GB">
      <head>
        <script
          type="application/ld+json"
          // biome-ignore lint/security/noDangerouslySetInnerHtml: fixed JSON-LD built above
          dangerouslySetInnerHTML={{ __html: ORGANISATION_LD }}
        />
        {/* The docs' index for AI tools (llmstxt.org, D-336). */}
        <link rel="describedby" type="text/plain" href="/llms.txt" />
      </head>
      <body>
        {children}
        {/* biome-ignore lint/security/noDangerouslySetInnerHtml: a fixed script, see STYLE_SYNC */}
        <script dangerouslySetInnerHTML={{ __html: STYLE_SYNC }} />
      </body>
    </html>
  );
}
