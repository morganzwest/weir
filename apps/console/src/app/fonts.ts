// Weir type (D-206): Bricolage Grotesque for headings and the wordmark, Hanken Grotesk for the
// interface and body, Space Mono for IDs, event names and code. The files come from the
// @fontsource packages and are served by the console itself (next/font/local), so no page asks
// Google Fonts for anything at run time and the CSP's `font-src 'self'` still holds. Latin subset:
// it covers British English and the Western European names the console shows; anything outside
// it falls back to the system font in the same stack.

import localFont from 'next/font/local';

const headingFont = localFont({
  src: '../../node_modules/@fontsource-variable/bricolage-grotesque/files/bricolage-grotesque-latin-opsz-normal.woff2',
  weight: '200 800',
  style: 'normal',
  display: 'swap',
  variable: '--font-weir-heading',
  fallback: ['ui-sans-serif', 'system-ui', 'sans-serif'],
});

const bodyFont = localFont({
  src: [
    {
      path: '../../node_modules/@fontsource-variable/hanken-grotesk/files/hanken-grotesk-latin-wght-normal.woff2',
      weight: '100 900',
      style: 'normal',
    },
    {
      path: '../../node_modules/@fontsource-variable/hanken-grotesk/files/hanken-grotesk-latin-wght-italic.woff2',
      weight: '100 900',
      style: 'italic',
    },
  ],
  display: 'swap',
  variable: '--font-weir-sans',
  fallback: ['ui-sans-serif', 'system-ui', 'sans-serif'],
});

const monoFont = localFont({
  src: [
    {
      path: '../../node_modules/@fontsource/space-mono/files/space-mono-latin-400-normal.woff2',
      weight: '400',
      style: 'normal',
    },
    {
      path: '../../node_modules/@fontsource/space-mono/files/space-mono-latin-700-normal.woff2',
      weight: '700',
      style: 'normal',
    },
  ],
  display: 'swap',
  variable: '--font-weir-mono',
  fallback: ['ui-monospace', 'monospace'],
  // Mono is used in small amounts (IDs, code); not worth a preload on every page.
  preload: false,
});

/** The three font variables, for the className of <html>. */
export const fontVariables = `${headingFont.variable} ${bodyFont.variable} ${monoFont.variable}`;
