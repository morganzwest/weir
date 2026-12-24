// The agents that use a provider (FR-121, D-117, D-120): listed on the Model providers tab and
// paused, in the caller's transaction, when the provider is disconnected. No per-agent ledger
// entry (D-117): `provider.disconnected` records the IDs it paused. It satisfies the
// `ProviderAgents` port of providers/manage.ts structurally (no import back, so no cycle).

import { agents, type OrgId, type TenantCtx, type Tx } from '@weir/db';
import type { ProviderAgentRef, ProviderId } from '@weir/schemas';
import { and, asc, eq, isNull } from 'drizzle-orm';

export const providerAgents = {
  async usedBy(tx: Tx, orgId: OrgId, provider: ProviderId): Promise<ProviderAgentRef[]> {
    return tx
      .select({ id: agents.id, name: agents.name })
      .from(agents)
      .where(and(eq(agents.orgId, orgId), eq(agents.provider, provider), isNull(agents.deletedAt)))
      .orderBy(asc(agents.name), asc(agents.id));
  },
  async pause(tx: Tx, tenant: TenantCtx, provider: ProviderId): Promise<ProviderAgentRef[]> {
    return tx
      .update(agents)
      .set({ status: 'paused' })
      .where(
        and(
          eq(agents.orgId, tenant.orgId),
          eq(agents.provider, provider),
          eq(agents.status, 'active'),
          isNull(agents.deletedAt),
        ),
      )
      .returning({ id: agents.id, name: agents.name });
  },
};
