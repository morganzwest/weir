// Loads Settings > Security "Provisioning (SCIM)" (T7.4, FR-13, ADR 0003) for the request's tenant.
// Rendered only for `scim:manage` holders (Owners and Admins); core authorises again.

import { getScimSettings } from '@weir/core';
import { publicApiUrl } from '../../../../../server/public-api-url';
import type { TenantContext } from '../../../../../server/tenant-context';
import { ScimCard } from './scim-card';

export async function ScimSection({
  ctx,
  params,
}: {
  ctx: TenantContext;
  params: { org: string; ws: string };
}) {
  const settings = await getScimSettings({ tenant: ctx.tenant, role: ctx.member.role });
  return (
    <ScimCard
      params={params}
      initial={settings}
      baseUrl={`${publicApiUrl()}/scim/v2`}
      timeZone={ctx.org.timeZone}
      renderedAt={Date.now()}
    />
  );
}
