// Which models an agent may use (FR-41, FR-42, D-118, D-120): the priced chat models of the price
// list, grouped by provider, with each provider's connection state. Prices are global reference
// data read outside withTenant() (D-118); connection state is read in the caller's transaction.

import { listPricedModels, type OrgId, providerCredentials, type Tx } from '@weir/db';
import {
  AGENT_COPY,
  type AgentModelGroup,
  PROVIDER_IDS,
  PROVIDER_LABELS,
  PROVIDER_MODELS,
  type ProviderId,
  ValidationFailed,
} from '@weir/schemas';
import { and, eq } from 'drizzle-orm';

/** The price list changes only through migrations (D-118); 5 minutes is fresh enough. */
const CACHE_MS = 5 * 60 * 1000;

let cache: { at: number; models: Map<ProviderId, string[]> } | null = null;

/** Provider to priced chat models in force now, in the console's catalogue order. */
export async function pricedChatModels(now: Date = new Date()): Promise<Map<ProviderId, string[]>> {
  if (cache && now.getTime() - cache.at < CACHE_MS) return cache.models;
  const rows = await listPricedModels();
  const byProvider = new Map<ProviderId, Set<string>>();
  for (const row of rows) {
    if (row.kind !== 'chat') continue;
    if (Date.parse(row.effectiveFrom) > now.getTime()) continue;
    if (!(PROVIDER_IDS as readonly string[]).includes(row.provider)) continue;
    const provider = row.provider as ProviderId;
    const set = byProvider.get(provider) ?? new Set<string>();
    set.add(row.model);
    byProvider.set(provider, set);
  }
  const models = new Map<ProviderId, string[]>();
  for (const provider of PROVIDER_IDS) {
    const known = PROVIDER_MODELS[provider];
    const rank = (model: string) => {
      const i = known.indexOf(model);
      return i === -1 ? known.length : i;
    };
    models.set(
      provider,
      [...(byProvider.get(provider) ?? [])].sort((a, b) => rank(a) - rank(b) || a.localeCompare(b)),
    );
  }
  cache = { at: now.getTime(), models };
  return models;
}

/** Providers the organisation has connected (provider_credentials, D-117). */
export async function connectedProviders(tx: Tx, orgId: OrgId): Promise<Set<ProviderId>> {
  const rows = await tx
    .select({ provider: providerCredentials.provider })
    .from(providerCredentials)
    .where(and(eq(providerCredentials.orgId, orgId), eq(providerCredentials.status, 'connected')));
  return new Set(rows.map((row) => row.provider as ProviderId));
}

/** The model select (agents-pages §1, §2.4): every provider, its priced models, connected or not. */
export async function agentModelGroups(tx: Tx, orgId: OrgId): Promise<AgentModelGroup[]> {
  const [models, connected] = await Promise.all([
    pricedChatModels(),
    connectedProviders(tx, orgId),
  ]);
  return PROVIDER_IDS.map((provider) => ({
    provider,
    label: PROVIDER_LABELS[provider],
    connected: connected.has(provider),
    models: (models.get(provider) ?? []).map((model) => ({ model })),
  })).filter((group) => group.models.length > 0);
}

function invalidModel(message: string): ValidationFailed {
  return new ValidationFailed(message, [{ path: 'model', message }]);
}

/**
 * Refuses a model that is not a priced chat model of the provider and, when `requireConnected`,
 * a provider that is not connected (D-120).
 */
export async function assertModelChoice(
  tx: Tx,
  orgId: OrgId,
  provider: ProviderId,
  model: string,
  requireConnected: boolean,
): Promise<void> {
  const models = await pricedChatModels();
  if (!(models.get(provider) ?? []).includes(model)) throw invalidModel(AGENT_COPY.modelMissing);
  if (requireConnected && !(await connectedProviders(tx, orgId)).has(provider)) {
    throw invalidModel(AGENT_COPY.providerDisconnected(PROVIDER_LABELS[provider]));
  }
}
