import type { MetadataRoute } from 'next';
import { SITE_URL } from '../seo';

// Every page may be crawled (D-334); the sitemap lists them.
export default function robots(): MetadataRoute.Robots {
  return {
    rules: { userAgent: '*', allow: '/' },
    sitemap: `${SITE_URL}/sitemap.xml`,
    host: SITE_URL,
  };
}
