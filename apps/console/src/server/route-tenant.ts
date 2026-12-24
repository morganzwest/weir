// Tenant context and errors for console route handlers under /[org]/[ws] (T1.9, SEC-01, SEC-02,
// CONVENTIONS §5). Pages use getTenantContext(), which redirects and renders the 404 page; route
// handlers answer with RFC 9457 problem details instead: 401 when signed out, 404 for an
// organisation or workspace the user may not see (never saying which), 403 for a cross-site
// request.

import { parseSignInMethod, twoFactorGate } from '@weir/auth';
import { resolveWorkspaceAccess } from '@weir/core';
import {
  Forbidden,
  isWeirError,
  NotFound,
  PROBLEM_CONTENT_TYPE,
  type ProblemDetails,
  problemType,
  Unauthorized,
} from '@weir/schemas';
import { createLogger } from '@weir/telemetry';
import { getSession } from './session';
import type { TenantContext, TenantParams } from './tenant-context';

let logger: ReturnType<typeof createLogger> | undefined;
const log = () => {
  logger ??= createLogger({ serviceName: 'weir-console' }).child({ component: 'route' });
  return logger;
};

/** The signed-in user's context for `/[org]/[ws]/…` route handlers, or a thrown WeirError. */
export async function routeTenant(
  params: TenantParams | Promise<TenantParams>,
): Promise<TenantContext> {
  const { org, ws } = await params;
  const session = await getSession();
  if (!session) throw new Unauthorized('Sign in to continue.');
  const { id, name, email } = session.user;
  const access = await resolveWorkspaceAccess({ id, name }, org, ws);
  if (!access) throw new NotFound('Workspace not found.');
  // FR-10, D-37: the same "Require two-factor" gate as the pages.
  const gate = twoFactorGate({
    requireMfa: access.org.requireMfa,
    totpEnabled: (session.user as { twoFactorEnabled?: boolean | null }).twoFactorEnabled === true,
    signInMethod: parseSignInMethod((session.session as { authMethod?: unknown }).authMethod),
  });
  if (gate === 'setup') {
    throw new Forbidden('Your organisation requires two-factor authentication. Set it up first.');
  }
  return { ...access, user: { id, name, email }, role: access.member.role };
}

/**
 * Refuses requests another site started (CSRF): the browser's `Sec-Fetch-Site` must be
 * `same-origin` or `none` (typed or bookmarked), and an `Origin`, when sent, must be this host.
 */
export function assertSameOrigin(request: Request): void {
  const site = request.headers.get('sec-fetch-site');
  if (site !== null && site !== 'same-origin' && site !== 'none') {
    throw new Forbidden('This request must come from the Weir console.');
  }
  const origin = request.headers.get('origin');
  if (origin !== null) {
    const host = request.headers.get('x-forwarded-host') ?? request.headers.get('host');
    let originHost: string | null = null;
    try {
      originHost = new URL(origin).host;
    } catch {
      originHost = null;
    }
    if (originHost === null || originHost !== host) {
      throw new Forbidden('This request must come from the Weir console.');
    }
  }
}

/** Problem details for a known error; a generic 500 (logged with its cause) for anything else. */
export function problemBody(error: unknown): ProblemDetails {
  if (isWeirError(error)) return error.toProblemDetails();
  log().error({ err: error }, 'console route failed');
  return {
    type: problemType('internal'),
    title: 'Internal server error',
    status: 500,
    detail: 'Something went wrong on our side. Try again in a moment.',
    code: 'internal',
  };
}

/** An RFC 9457 response for `error`. */
export function problemResponse(error: unknown): Response {
  const body = problemBody(error);
  return new Response(JSON.stringify(body), {
    status: body.status,
    headers: { 'content-type': PROBLEM_CONTENT_TYPE, 'cache-control': 'no-store' },
  });
}
