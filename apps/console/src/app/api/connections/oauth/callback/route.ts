// OAuth sign-in callback for outbound MCP connections (D-300). The authorisation server sends the
// admin's browser here with `code` and `state` (or `error`). The pending sign-in comes from the
// HttpOnly cookie set by "Sign in"; core checks that it was sealed by Weir for this session, person,
// organisation, workspace and connection, within 10 minutes, with this state, then exchanges the
// code (through the SSRF guard), seals the tokens and syncs the tools. The browser goes back to
// Developers > Connections with a fixed outcome; the cookie is cleared whatever happens. Tokens,
// the code and the state are never logged.

import { completeMcpSignIn, peekMcpSignIn } from '@weir/core';
import { isWeirError } from '@weir/schemas';
import { createLogger } from '@weir/telemetry';
import { cookies } from 'next/headers';
import { NextResponse } from 'next/server';
import { workspaceBase } from '../../../../../lib/console-nav';
import { getIdentity } from '../../../../../server/identity';
import { MCP_SIGN_IN_COOKIE, mcpSignInCookie } from '../../../../../server/mcp-sign-in';
import { providerKeyDeps } from '../../../../../server/model-providers';
import { routeTenant } from '../../../../../server/route-tenant';
import { getSession } from '../../../../../server/session';

export const dynamic = 'force-dynamic';

const logger = createLogger({ serviceName: 'weir-console' }).child({
  component: 'mcp-sign-in-callback',
});

/** Parameters of the callback, bounded (an authorisation server's answer, not trusted). */
function param(url: URL, name: string): string | null {
  const value = url.searchParams.get(name);
  return value && value.length <= 4096 ? value : null;
}

export async function GET(request: Request) {
  const url = new URL(request.url);
  const back = (path: string) => {
    const response = NextResponse.redirect(
      new URL(path, getIdentity().baseUrl || request.url),
      303,
    );
    response.cookies.set(MCP_SIGN_IN_COOKIE, '', mcpSignInCookie(new Date(0)));
    response.headers.set('cache-control', 'no-store');
    return response;
  };
  const pending = (await cookies()).get(MCP_SIGN_IN_COOKIE)?.value;
  if (!pending) return back('/');
  const deps = { vault: providerKeyDeps().vault };
  const target = await peekMcpSignIn(pending, deps);
  if (!target) return back('/');
  const page = `${workspaceBase(target.orgSlug, target.workspaceId)}/developers/connections`;
  const withOutcome = (outcome: string) =>
    `${page}?signin=${outcome}&connection=${encodeURIComponent(target.connectionId)}`;

  try {
    const ctx = await routeTenant({ org: target.orgSlug, ws: target.workspaceId });
    const session = await getSession();
    if (!session) return back(`/sign-in`);
    const result = await completeMcpSignIn(
      { tenant: ctx.tenant, role: ctx.role },
      ctx.workspace.id,
      {
        pending,
        state: param(url, 'state'),
        code: param(url, 'code'),
        error: param(url, 'error'),
        sessionId: session.session.id,
      },
      deps,
    );
    return back(withOutcome(result.outcome));
  } catch (error) {
    if (isWeirError(error)) {
      if (error.code === 'unauthorized') return back('/sign-in');
      if (error.code === 'validation_failed') return back(withOutcome('expired'));
      if (error.code === 'not_found') return back(page);
      if (error.code === 'forbidden') return back(withOutcome('forbidden'));
    }
    logger.error(
      { err: error instanceof Error ? { name: error.name } : {} },
      'mcp sign-in callback failed',
    );
    return back(withOutcome('failed'));
  }
}
