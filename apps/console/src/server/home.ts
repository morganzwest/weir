// Where `/` and `/[org]` send a signed-in user (T1.2, D-88).

import { defaultWorkspace } from '@weir/core';
import { notFound, redirect } from 'next/navigation';
import { overviewPath, signInPath } from '../lib/tenant-paths';
import { getSession } from './session';

/**
 * Redirects to the overview of the user's default workspace (or the given organisation's primary
 * workspace). Signed out: to sign-in. Returns only when the user has no active membership, so the
 * caller can explain that; with `orgSlug`, an organisation they cannot see is a 404.
 */
export async function redirectToDefaultWorkspace(orgSlug?: string): Promise<void> {
  const session = await getSession();
  if (!session) {
    redirect(signInPath(orgSlug));
  }
  const target = await defaultWorkspace({ id: session.user.id, name: session.user.name }, orgSlug);
  if (target) redirect(overviewPath(target.orgSlug, target.workspaceId));
  if (orgSlug !== undefined) notFound();
}
