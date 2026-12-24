// "Connect with HubSpot" (D-242): the cookie that carries the sealed state from the install
// action to the callback, and where the callback sends the person back. The cookie is httpOnly,
// sent only to the callback path, Lax (HubSpot's redirect back is a top-level GET) and Secure
// whenever the callback is on https; it lives HUBSPOT_INSTALL_TTL_SECONDS. Pure, so the unit test
// pins it.

import { HUBSPOT_INSTALL_COOKIE, HUBSPOT_INSTALL_TTL_SECONDS } from '@weir/core';
import type { HubspotInstallFailure } from '@weir/schemas';
import { workspaceBase } from '../lib/console-nav';

export interface HubspotInstallCookieOptions {
  path: string;
  maxAge: number;
  httpOnly: true;
  sameSite: 'lax';
  secure: boolean;
}

/** Options for the sealed install state's cookie (its value is URL safe: base64url and `~`). */
export function hubspotInstallCookieOptions(
  redirectUri: string,
  maxAge: number = HUBSPOT_INSTALL_TTL_SECONDS,
): HubspotInstallCookieOptions {
  const url = new URL(redirectUri);
  return {
    path: url.pathname,
    maxAge,
    httpOnly: true,
    sameSite: 'lax',
    secure: url.protocol === 'https:',
  };
}

/** `Set-Cookie` that deletes it once the callback has read it. */
export function clearHubspotInstallCookie(redirectUri: string): string {
  const options = hubspotInstallCookieOptions(redirectUri, 0);
  return [
    `${HUBSPOT_INSTALL_COOKIE}=`,
    `Path=${options.path}`,
    'Max-Age=0',
    'HttpOnly',
    'SameSite=Lax',
    ...(options.secure ? ['Secure'] : []),
  ].join('; ');
}

/** The value of the install cookie in a `Cookie` header, if any. */
export function readHubspotInstallCookie(header: string | null): string | undefined {
  if (!header) return undefined;
  for (const part of header.split(';')) {
    const [name, ...rest] = part.trim().split('=');
    if (name === HUBSPOT_INSTALL_COOKIE) return rest.join('=');
  }
  return undefined;
}

/** Where the callback sends the person: Settings > Integrations (D-338), saying how it went. */
export function hubspotInstallReturnPath(
  orgSlug: string,
  workspaceId: string,
  outcome:
    | { ok: true; connectionId: string; created: boolean }
    | { ok: false; reason: HubspotInstallFailure },
): string {
  const query = outcome.ok
    ? {
        hubspot: outcome.created ? 'connected' : 'reconnected',
        connection: outcome.connectionId,
      }
    : { hubspot: 'failed', reason: outcome.reason };
  return `${workspaceBase(orgSlug, workspaceId)}/settings/integrations?${new URLSearchParams(query)}`;
}
