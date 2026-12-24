// Tenant context for console pages under /[org]/[ws] (T1.2, SEC-01, SEC-02, D-88).
//
// Every request re-reads the session and the membership: roles change and sessions are revoked,
// so nothing here is cached beyond the one request (React cache()). The role comes from the
// member row, never from the client.

import { type AuthzContext, parseSignInMethod, twoFactorGate } from '@weir/auth';
import { resolveWorkspaceAccess, type WorkspaceAccess } from '@weir/core';
import { headers } from 'next/headers';
import { notFound, redirect } from 'next/navigation';
import { cache } from 'react';
import { overviewPath, REQUESTED_PATH_HEADER, returnPath, signInPath } from '../lib/tenant-paths';
import { getSession } from './session';

export interface TenantContext extends WorkspaceAccess, AuthzContext {
  user: { id: string; name: string; email: string; twoFactorEnabled?: boolean };
  /** Same as `member.role`; lets the context be passed straight to `authorize()` and `can()`. */
  role: WorkspaceAccess['member']['role'];
}

/** The URL segments of a workspace route, as Next.js passes them (`params`). */
export interface TenantParams {
  org: string;
  ws: string;
}

const load = cache(async (org: string, ws: string): Promise<TenantContext> => {
  const session = await getSession();
  // D-187: sign-in and two-factor set-up come back to the page that was asked for.
  const requested = (await headers()).get(REQUESTED_PATH_HEADER);
  if (!session) redirect(signInPath(org, ws, requested));
  const { id, name, email } = session.user;
  // Unknown, malformed and foreign organisations and workspaces all look the same: 404.
  const access = await resolveWorkspaceAccess({ id, name }, org, ws);
  if (!access) notFound();
  // FR-10, D-36, D-37: an organisation that requires two-factor sends a session without it to
  // set-up before anything of the organisation renders or runs.
  const twoFactorEnabled =
    (session.user as { twoFactorEnabled?: boolean | null }).twoFactorEnabled === true;
  const gate = twoFactorGate({
    requireMfa: access.org.requireMfa,
    totpEnabled: twoFactorEnabled,
    signInMethod: parseSignInMethod((session.session as { authMethod?: unknown }).authMethod),
  });
  if (gate === 'setup') {
    redirect(
      `/two-factor/setup?next=${encodeURIComponent(returnPath(requested, overviewPath(access.org.slug, access.workspace.id)))}`,
    );
  }
  return { ...access, user: { id, name, email, twoFactorEnabled }, role: access.member.role };
});

/**
 * The signed-in user, organisation, workspace and role for `/[org]/[ws]/…`. Redirects to sign-in
 * when signed out and answers 404 when the user may not see that organisation or workspace.
 * Call it in every layout, page and server action under the route; it is deduplicated per request.
 */
export async function getTenantContext(params: TenantParams | Promise<TenantParams>) {
  const { org, ws } = await params;
  return load(org, ws);
}
