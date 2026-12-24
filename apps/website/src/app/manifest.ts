import type { MetadataRoute } from 'next';
import { DEFAULT_DESCRIPTION, SITE_NAME } from '../seo';

// Web app manifest (D-334): name, colours and the app icon for bookmarks and home screens.
export default function manifest(): MetadataRoute.Manifest {
  return {
    name: SITE_NAME,
    short_name: SITE_NAME,
    description: DEFAULT_DESCRIPTION,
    start_url: '/',
    display: 'browser',
    background_color: '#16181D',
    theme_color: '#16181D',
    icons: [{ src: '/brand/weir-app-icon.png', sizes: '512x512', type: 'image/png' }],
  };
}
