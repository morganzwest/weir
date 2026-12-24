// Where the console goes when the live stream finds the session gone (FR-15, D-189): sign-in with
// the "session expired" notice, returning to the current page afterwards.

import { safeNextPath } from '../safe-next-path';

export function expiredSignInPath(current: string): string {
  const next = safeNextPath(current);
  return next === '/'
    ? '/sign-in?expired=1'
    : `/sign-in?expired=1&next=${encodeURIComponent(next)}`;
}
