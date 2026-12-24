import { Toaster } from '@weir/ui';
import type { Metadata, Viewport } from 'next';
import { headers } from 'next/headers';
import type { ReactNode } from 'react';
import { ThemeScript } from '../components/theme/theme-script';
import { ThemeSync } from '../components/theme/use-theme';
import { NONCE_HEADER } from '../lib/csp';
import { ServerNow } from '../lib/runs/use-now';
import { fontVariables } from './fonts';
import './globals.css';

const description = 'Agents trigger durable, auditable workflows through typed contracts.';

// Icons, the manifest and the OG image are file conventions in this folder (D-206); the base URL
// makes the OG image's address absolute.
export const metadata: Metadata = {
  metadataBase: new URL(process.env.BETTER_AUTH_URL || 'https://app.weir.morganwest.me'),
  title: { default: 'Weir', template: '%s · Weir' },
  description,
  applicationName: 'Weir',
  openGraph: { siteName: 'Weir', title: 'Weir', description, type: 'website' },
};

// The browser chrome follows the page: Fog on light, Carbon on dark.
export const viewport: Viewport = {
  themeColor: [
    { media: '(prefers-color-scheme: light)', color: '#F1F2F4' },
    { media: '(prefers-color-scheme: dark)', color: '#16181D' },
  ],
  colorScheme: 'dark light',
};

export default async function RootLayout({ children }: { children: ReactNode }) {
  // The CSP nonce proxy.ts made for this request (SEC-07, D-175); reading headers also keeps every
  // page dynamically rendered, which nonces need.
  const nonce = (await headers()).get(NONCE_HEADER) ?? undefined;
  return (
    // suppressHydrationWarning: the theme bootstrap sets the dark class before hydration. The
    // server renders Weir dark, the default when no preference can be read (D-206).
    <html lang="en-GB" className={`dark ${fontVariables}`} suppressHydrationWarning>
      <head>
        <ThemeScript nonce={nonce} />
      </head>
      <body>
        <ThemeSync />
        {/* Relative times hydrate with the server's clock, so "3 min ago" matches (D-203). */}
        <ServerNow value={Date.now()}>{children}</ServerNow>
        {/* Here rather than in the shell, so a toast survives a switch of workspace (T1.3). */}
        <Toaster />
      </body>
    </html>
  );
}
