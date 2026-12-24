// A request for a docs page, guide or blog post that prefers Markdown (`Accept: text/markdown`, as AI tools send)
// gets the page's Markdown twin instead of its HTML (D-336). Browsers never send that header.

import { type NextRequest, NextResponse } from 'next/server';

export function wantsMarkdown(accept: string | null): boolean {
  return accept !== null && /(^|,)\s*text\/markdown/i.test(accept);
}

export function proxy(request: NextRequest) {
  if (!wantsMarkdown(request.headers.get('accept'))) return NextResponse.next();
  const path = request.nextUrl.pathname.replace(/\/+$/, '');
  const url = request.nextUrl.clone();
  url.pathname = `/markdown${path}`;
  return NextResponse.rewrite(url);
}

export const config = {
  matcher: ['/docs', '/docs/:slug', '/guides/:slug', '/blog/:slug', '/api-reference'],
};
