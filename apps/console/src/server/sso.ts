// SAML SSO wiring for the console (T7.3, D-158): the public origin the service provider URLs hang
// off, and the request-ID store on Better Auth's verifications table. Server-only.

import { samlRequestCache } from '@weir/auth';
import type { SsoSignInDeps } from '@weir/core';
import { getIdentity } from './identity';

let cache: ReturnType<typeof samlRequestCache> | undefined;

export async function ssoDeps(): Promise<SsoSignInDeps> {
  const { auth, baseUrl } = getIdentity();
  if (!cache) cache = samlRequestCache((await auth.$context).internalAdapter);
  return { baseUrl, cache };
}
