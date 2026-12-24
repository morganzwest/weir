import { redirect } from 'next/navigation';
import { safeNextPath } from '../../../lib/safe-next-path';
import { getSession } from '../../../server/session';

/**
 * Signed-in visitors skip the sign-in and sign-up pages (auth.md §1): to `next` when it is a safe
 * same-origin path, otherwise home.
 */
export async function redirectIfSignedIn(next?: string | undefined): Promise<void> {
  if (await getSession()) redirect(safeNextPath(next));
}
