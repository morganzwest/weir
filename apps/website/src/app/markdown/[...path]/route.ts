// The Markdown twin of every docs page, guide and the API reference (D-336). Readers reach these
// at <page>.md (next.config.ts rewrites) or with `Accept: text/markdown` (src/proxy.ts); this
// internal path is not linked anywhere.

import { apiMarkdown, markdownPages } from '../../../docs/markdown';

export const dynamic = 'force-static';
export const dynamicParams = false;

const API_PATH = '/api-reference';

export function generateStaticParams() {
  return [...markdownPages().map((p) => p.path), API_PATH].map((p) => ({
    path: p.split('/').filter(Boolean),
  }));
}

export async function GET(_req: Request, { params }: { params: Promise<{ path: string[] }> }) {
  const path = `/${(await params).path.join('/')}`;
  const body =
    path === API_PATH
      ? apiMarkdown().markdown
      : markdownPages()
          .find((p) => p.path === path)
          ?.markdown();
  if (body === undefined) return new Response('Not found\n', { status: 404 });
  return new Response(body, {
    headers: { 'Content-Type': 'text/markdown; charset=utf-8', Vary: 'Accept' },
  });
}
