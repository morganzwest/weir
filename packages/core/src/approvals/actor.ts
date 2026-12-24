// Who decides or delegates an approval, shared by decide.ts and delegate.ts.

import type { TenantCtx } from '@weir/db';

/** Who decides: their tenant context and the role read from their membership for this request. */
export interface ApprovalActor {
  tenant: TenantCtx;
  role: string;
}
