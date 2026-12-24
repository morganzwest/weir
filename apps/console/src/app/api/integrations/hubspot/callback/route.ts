// GET /api/integrations/hubspot/callback: HubSpot sends the person back here after "Connect with
// HubSpot" (D-242), with `code` and `state` (or `error`). A cross-site top-level navigation by
// design, so no same-origin check: the sealed cookie, bound to this session, user, organisation
// and workspace, is what proves the person started it here. The cookie is deleted whatever
// happens, and the person lands on Settings > Integrations (D-338), which says how it went.

import {
  finishHubspotInstall,
  type HubspotInstallResult,
  hubspotInstallConfigFromEnv,
  hubspotInstallRoute,
} from '@weir/core';
import { isWeirError } from '@weir/schemas';
import { createLogger } from '@weir/telemetry';
import {
  clearHubspotInstallCookie,
  hubspotInstallReturnPath,
  readHubspotInstallCookie,
} from '../../../../../server/hubspot-install';
import { providerKeyDeps } from '../../../../../server/model-providers';
import { problemResponse, routeTenant } from '../../../../../server/route-tenant';
import { getSession } from '../../../../../server/session';

let logger: ReturnType<typeof createLogger> | undefined;
const log = () => {
  logger ??= createLogger({ serviceName: 'weir-console' }).child({ component: 'hubspot-install' });
  return logger;
};

function redirect(location: string, redirectUri: string | null): Response {
  const headers = new Headers({ location, 'cache-control': 'no-store' });
  if (redirectUri) headers.append('set-cookie', clearHubspotInstallCookie(redirectUri));
  return new Response(null, { status: 303, headers });
}

export async function GET(request: Request) {
  const config = hubspotInstallConfigFromEnv();
  const redirectUri = config?.redirectUri ?? null;
  const cookie = readHubspotInstallCookie(request.headers.get('cookie'));
  const route = hubspotInstallRoute(cookie);
  // No cookie (expired, or another browser): nothing says which workspace, so go home.
  if (!route || !cookie) return redirect('/', redirectUri);

  let ctx: Awaited<ReturnType<typeof routeTenant>>;
  try {
    ctx = await routeTenant(route);
  } catch (error) {
    // Signed out meanwhile, or no longer allowed in that workspace: no page there can say how it
    // went, so go home (which asks them to sign in) instead of showing problem JSON, and still
    // delete the cookie. Anything unexpected stays a logged 500.
    if (!isWeirError(error)) return problemResponse(error);
    return redirect('/', redirectUri);
  }
  const back = (outcome: Parameters<typeof hubspotInstallReturnPath>[2]) =>
    redirect(hubspotInstallReturnPath(ctx.org.slug, ctx.workspace.id, outcome), redirectUri);
  if (!config) return back({ ok: false, reason: 'failed' });

  const query = new URL(request.url).searchParams;
  let result: HubspotInstallResult;
  try {
    const session = await getSession();
    if (!session) return back({ ok: false, reason: 'expired' });
    result = await finishHubspotInstall(
      { tenant: ctx.tenant, role: ctx.role },
      ctx.workspace.id,
      {
        cookie,
        state: query.get('state'),
        code: query.get('code'),
        error: query.get('error'),
        sessionId: session.session.id,
      },
      { vault: providerKeyDeps().vault, config },
    );
  } catch (error) {
    // Never the error's message: it may quote HubSpot's answer.
    log().error(
      { orgId: ctx.org.id, err: error instanceof Error ? { name: error.name } : {} },
      'hubspot install failed',
    );
    return back({ ok: false, reason: 'failed' });
  }
  return back(
    result.ok
      ? { ok: true, connectionId: result.connection.id, created: result.created }
      : { ok: false, reason: result.reason },
  );
}
