// The docs' index for AI tools, in the llms.txt format (https://llmstxt.org, D-336).

import { apiMarkdown, llmsTxt, markdownPages } from '../../docs/markdown';

export const dynamic = 'force-static';

export function GET() {
  return new Response(llmsTxt(markdownPages(), apiMarkdown().description), {
    headers: { 'Content-Type': 'text/plain; charset=utf-8' },
  });
}
