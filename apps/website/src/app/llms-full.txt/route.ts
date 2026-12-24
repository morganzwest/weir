// Every docs page, guide and the API reference as one Markdown file (D-336), for tools that
// read the whole docs at once.

import { apiMarkdown, markdownPages } from '../../docs/markdown';

export const dynamic = 'force-static';

export function GET() {
  const pages = [...markdownPages().map((p) => p.markdown()), apiMarkdown().markdown];
  return new Response(pages.join('\n\n'), {
    headers: { 'Content-Type': 'text/plain; charset=utf-8' },
  });
}
