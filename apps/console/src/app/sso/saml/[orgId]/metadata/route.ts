// Our SAML service provider metadata for one organisation (T7.3, D-158): administrators upload it
// to their IdP or point the IdP at this URL. Public, like any SP metadata; it holds no secrets.

import { ssoServiceProviderMetadata } from '@weir/core';
import { getIdentity } from '../../../../../server/identity';

export const dynamic = 'force-dynamic';

export async function GET(_request: Request, { params }: { params: Promise<{ orgId: string }> }) {
  const { orgId } = await params;
  const xml = ssoServiceProviderMetadata(getIdentity().baseUrl, orgId);
  if (!xml) return new Response('Not found', { status: 404 });
  return new Response(xml, {
    headers: {
      'content-type': 'application/samlmetadata+xml; charset=utf-8',
      'content-disposition': 'inline; filename="weir-sp-metadata.xml"',
      'cache-control': 'no-store',
    },
  });
}
