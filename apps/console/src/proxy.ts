// Next.js proxy (formerly middleware): the console's Content Security Policy with a fresh nonce
// per document request (SPEC SEC-07, T8.4, D-175). The policy goes on the request, where Next.js
// reads the nonce and adds it to its own scripts, and on the response for the browser. The root
// layout reads the nonce from `x-nonce` for the theme bootstrap script. It also records the
// requested path for the console's sign-in redirect (D-187).

import { type NextRequest, NextResponse } from 'next/server';
import { buildCsp, CSP_HEADER, createNonce, NONCE_HEADER } from './lib/csp';
import { REQUESTED_PATH_HEADER, requestedPath } from './lib/tenant-paths';

export function proxy(request: NextRequest) {
  const nonce = createNonce();
  const policy = buildCsp({
    nonce,
    dev: process.env.NODE_ENV === 'development',
    // Production sits behind Caddy on HTTPS; local and E2E consoles are plain HTTP.
    upgradeInsecureRequests: (process.env.BETTER_AUTH_URL ?? '').startsWith('https:'),
  });
  const headers = new Headers(request.headers);
  headers.set(NONCE_HEADER, nonce);
  headers.set(CSP_HEADER, policy);
  // D-187: the page asked for, so a signed-out visit returns there after sign-in.
  headers.set(REQUESTED_PATH_HEADER, requestedPath(request.nextUrl));
  const response = NextResponse.next({ request: { headers } });
  response.headers.set(CSP_HEADER, policy);
  return response;
}

export const config = {
  matcher: [
    {
      // Documents only: not Better Auth and route handlers under /api, static assets, the health
      // check, the SAML endpoints or the live stream rewrite. Each exclusion is a whole segment
      // (D-183): org slugs are the first segment, so a bare `health` prefix would leave every
      // `health-…` tenant's console without a policy.
      source:
        '/((?!api/|_next/static/|_next/image|favicon\\.ico$|health$|health/|sso/saml/|v1/stream).*)',
      missing: [
        { type: 'header', key: 'next-router-prefetch' },
        { type: 'header', key: 'purpose', value: 'prefetch' },
      ],
    },
  ],
};
