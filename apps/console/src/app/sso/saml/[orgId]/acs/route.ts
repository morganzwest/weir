// SAML assertion consumer service (T7.3, FR-12, D-37, D-158, ADR 0003). The IdP posts the
// SAMLResponse here (HTTP-POST binding). Core validates it for the organisation in the URL and
// provisions the member; Better Auth's server-only endpoint then creates the session, which skips
// the code screen (D-37). Failures go back to sign-in with a reason that shows fixed copy only.

import { completeSsoSignIn, SsoSignInFailed } from '@weir/core';
import { createLogger } from '@weir/telemetry';
import { NextResponse } from 'next/server';
import { readForm } from '../../../../../lib/read-form';
import { safeNextPath } from '../../../../../lib/safe-next-path';
import { getIdentity } from '../../../../../server/identity';
import { ssoDeps } from '../../../../../server/sso';

export const dynamic = 'force-dynamic';

const logger = createLogger({ serviceName: 'weir-console' }).child({ component: 'sso-acs' });

/**
 * Largest form accepted, in bytes. It holds the longest SAMLResponse that core accepts
 * (SAML_RESPONSE_MAX_CHARS) with its line breaks and URL encoding, and the RelayState. The
 * Caddyfiles in infra/ stop requests to these routes at 1 MB.
 */
const FORM_MAX_BYTES = 500_000;

function back(request: Request, path: string): NextResponse {
  const { baseUrl } = getIdentity();
  return NextResponse.redirect(new URL(path, baseUrl || request.url), 303);
}

export async function POST(request: Request, { params }: { params: Promise<{ orgId: string }> }) {
  const { orgId } = await params;
  const form = await readForm(request, FORM_MAX_BYTES);
  if (!form) return back(request, '/sign-in?sso=failed');
  const body = { SAMLResponse: form.get('SAMLResponse'), RelayState: form.get('RelayState') };
  try {
    const result = await completeSsoSignIn(orgId, body, await ssoDeps());
    if (result.kind === 'no-access') return back(request, '/sign-in?sso=no-access');
    const { auth } = getIdentity();
    const { headers } = await auth.api.createSsoSession({
      body: { userId: result.userId },
      headers: request.headers,
      returnHeaders: true,
    });
    const next = safeNextPath(result.next);
    const response = back(request, next === '/' ? `/${result.orgSlug}` : next);
    for (const cookie of headers.getSetCookie()) response.headers.append('set-cookie', cookie);
    return response;
  } catch (error) {
    if (!(error instanceof SsoSignInFailed)) {
      logger.error(
        { err: error instanceof Error ? { name: error.name } : {} },
        'sso assertion consumer failed',
      );
    }
    return back(request, '/sign-in?sso=failed');
  }
}
