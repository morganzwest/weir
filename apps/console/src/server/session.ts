// Session lookup for server components and server actions (FR-15).

import { cookies, headers } from 'next/headers';
import { getIdentity } from './identity';

/** The signed-in session for this request, or null. Never cached: sessions can be revoked. */
export async function getSession() {
  const { auth } = getIdentity();
  return auth.api.getSession({ headers: await headers() });
}

/**
 * Like getSession, but for the render that follows a server action: reads the cookies as the
 * action left them. Next.js updates `cookies()` with what the action set, while `headers()` keeps
 * the request's original Cookie header, so a session replaced inside the action (turning on
 * two-factor issues a new one, D-137) is only visible this way.
 */
export async function getSessionAfterAction() {
  const { auth } = getIdentity();
  const current = new Headers(await headers());
  const jar = (await cookies()).toString();
  if (jar) current.set('cookie', jar);
  else current.delete('cookie');
  return auth.api.getSession({ headers: current });
}
