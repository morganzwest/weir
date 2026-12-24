// OAuth sign-in to outbound MCP servers (D-300): the callback address and the cookie that carries
// the pending sign-in between "Sign in" and the callback. The cookie holds only what core sealed
// with the vault (state, PKCE verifier and the session binding, unreadable to the browser); it is
// HttpOnly, SameSite=Lax (the callback is a top-level GET from the authorisation server), scoped
// to the callback path, and lives as long as the sign-in may take.

import { getIdentity } from './identity';

export const MCP_SIGN_IN_COOKIE = 'weir_mcp_sign_in';
const MCP_SIGN_IN_CALLBACK_PATH = '/api/connections/oauth/callback';

/** The callback URL registered with authorisation servers: the console's public address. */
export function mcpSignInRedirectUri(): string {
  return new URL(MCP_SIGN_IN_CALLBACK_PATH, getIdentity().baseUrl).toString();
}

/** Cookie attributes of the pending sign-in; `expires` in the past clears it. */
export function mcpSignInCookie(expires: Date) {
  return {
    httpOnly: true,
    sameSite: 'lax' as const,
    secure: getIdentity().baseUrl.startsWith('https:'),
    path: MCP_SIGN_IN_CALLBACK_PATH,
    expires,
  };
}
