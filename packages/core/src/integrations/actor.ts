// Who manages integrations, shared by the HubSpot, HubSpot action and Teams services.

import type { TenantCtx } from '@weir/db';

/** Who manages integrations: their tenant context and the role read from their membership. */
export interface IntegrationActor {
  tenant: TenantCtx;
  role: string;
}
