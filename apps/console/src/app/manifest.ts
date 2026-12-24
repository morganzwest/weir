import type { MetadataRoute } from 'next';

// Web app manifest (D-206): name and icons for "Add to home screen" and installed tabs. The icons
// come from scripts/generate-brand-assets.ts; Weir dark is the default theme.
export default function manifest(): MetadataRoute.Manifest {
  return {
    name: 'Weir',
    short_name: 'Weir',
    description: 'Agents trigger durable, auditable workflows through typed contracts.',
    start_url: '/',
    display: 'standalone',
    background_color: '#16181D',
    theme_color: '#16181D',
    icons: [
      { src: '/icon-192.png', sizes: '192x192', type: 'image/png' },
      { src: '/icon-512.png', sizes: '512x512', type: 'image/png' },
    ],
  };
}
