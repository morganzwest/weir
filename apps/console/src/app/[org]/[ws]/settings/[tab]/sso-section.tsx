// Loads Settings > Security "Single sign-on" (T7.3, FR-12, D-158, gov#18) for the request's tenant.
// Owners and Admins (`sso:manage`) get the full card; everyone else sees whether SSO is on.

import { getSsoSettings } from '@weir/core';
import { getIdentity } from '../../../../../server/identity';
import type { TenantContext } from '../../../../../server/tenant-context';
import { SsoCard } from './sso-card';

export async function SsoSection({
  ctx,
  params,
}: {
  ctx: TenantContext;
  params: { org: string; ws: string };
}) {
  const settings = await getSsoSettings(
    { tenant: ctx.tenant, role: ctx.member.role },
    getIdentity().baseUrl,
  );
  return <SsoCard params={params} initial={settings} timeZone={ctx.org.timeZone} />;
}
