// Console URLs under /[org]/[ws] (CONVENTIONS §9, D-88). Segments are always re-encoded, never
// trusted raw.

import { safeNextPath } from './safe-next-path';

/**
 * Request header the proxy sets to the page that was asked for (path and query), so a console
 * page that sends a signed-out visitor to sign-in can come back to that page, not just the
 * workspace (D-187). The proxy always overwrites it; it is still only used through safeNextPath.
 */
export const REQUESTED_PATH_HEADER = 'x-weir-requested-path';

/** Next.js internals in a request's query that never belong in a return address. */
const INTERNAL_PARAMS = ['_rsc'];

/** The path and query of a request URL as the address to return to, without Next.js internals. */
export function requestedPath(url: URL): string {
  const params = new URLSearchParams(url.search);
  for (const name of INTERNAL_PARAMS) params.delete(name);
  const query = params.toString();
  return `${url.pathname}${query ? `?${query}` : ''}`;
}

/** Overview of a workspace: `/{orgSlug}/{workspaceId}/overview`. */
export function overviewPath(orgSlug: string, workspaceId: string): string {
  return `/${encodeURIComponent(orgSlug)}/${encodeURIComponent(workspaceId)}/overview`;
}

/**
 * Where to return to after sign-in or two-factor set-up: the requested page when it is a safe
 * same-origin path, otherwise `fallback`.
 */
export function returnPath(requested: string | null | undefined, fallback: string): string {
  const safe = safeNextPath(requested);
  return safe === '/' ? fallback : safe;
}

/**
 * Sign-in that returns afterwards (through safeNextPath) to the requested page, or else to
 * `/{org}` or `/{org}/{ws}`.
 */
export function signInPath(org?: string, ws?: string, requested?: string | null): string {
  if (org === undefined) return '/sign-in';
  const workspace =
    ws === undefined
      ? `/${encodeURIComponent(org)}`
      : `/${encodeURIComponent(org)}/${encodeURIComponent(ws)}`;
  return `/sign-in?next=${encodeURIComponent(returnPath(requested, workspace))}`;
}
