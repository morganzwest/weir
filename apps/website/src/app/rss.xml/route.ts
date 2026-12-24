// The blog's RSS feed (the Blog page's "RSS feed" link, D-216). It lists every post in
// content/blog, newest first (D-344).

import { postPath } from '../../docs/blog';
import { loadPosts } from '../../docs/content';
import { SITE_URL } from '../../seo';

export const dynamic = 'force-static';

const escapeXml = (text: string) =>
  text.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');

/** A post's date as an RFC 822 date at 09:00 UTC, the time posts go out. */
const pubDate = (day: string) => new Date(`${day}T09:00:00Z`).toUTCString();

export async function GET() {
  const posts = await loadPosts();
  const items = posts
    .map((p) => {
      const url = `${SITE_URL}${postPath(p.slug)}`;
      return `    <item>
      <title>${escapeXml(p.meta.title)}</title>
      <link>${url}</link>
      <guid isPermaLink="true">${url}</guid>
      <pubDate>${pubDate(p.meta.date)}</pubDate>
      <category>${escapeXml(p.meta.category)}</category>
      <description>${escapeXml(p.meta.summary)}</description>
    </item>`;
    })
    .join('\n');
  const xml = `<?xml version="1.0" encoding="UTF-8"?>
<rss version="2.0" xmlns:atom="http://www.w3.org/2005/Atom">
  <channel>
    <title>Weir blog</title>
    <link>${SITE_URL}/blog</link>
    <atom:link href="${SITE_URL}/rss.xml" rel="self" type="application/rss+xml" />
    <description>Practical notes on running AI agents in operations, from the team building Weir.</description>
    <language>en-gb</language>
${items}
  </channel>
</rss>
`;
  return new Response(xml, { headers: { 'Content-Type': 'application/rss+xml; charset=utf-8' } });
}
