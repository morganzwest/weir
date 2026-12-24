// Model providers (SPEC FR-41, FR-48, FR-121, SEC-03, SEC-10, D-21, D-116, D-117): the
// organisation's provider keys and fallback model, for Settings > Model providers.
//
// - Any member lists the providers: status, key hint, routing, models and the agents using each.
// - Connect, rotate, disconnect and the fallback need `providers:manage` (Owner, Admin).
// - A key is tested through the adapter interface (the injected `keyTesters`) before anything is
//   stored, then sealed by the vault for `provider:{provider}`. No service ever returns it, the
//   sealed text or anything derived from it except the hint; the ledger never records the hint.
// - Ledger entries are organisation-level, so they go to the primary workspace's chain (D-09).

import { roleCan } from '@weir/auth/authz';
import {
  newId,
  type OrgId,
  organisations,
  orgSettings,
  providerCredentials,
  type TenantCtx,
  type Tx,
  type WorkspaceId,
  withTenant,
  workspaces,
} from '@weir/db';
import { append } from '@weir/ledger';
import {
  Conflict,
  type ConnectProvider,
  connectProviderSchema,
  Forbidden,
  type ModelProvidersView,
  PROVIDER_COPY,
  PROVIDER_IDS,
  PROVIDER_LABELS,
  PROVIDER_MODELS,
  type ProviderAgentRef,
  ProviderError,
  type ProviderFallback,
  type ProviderId,
  type ProviderRouting,
  type ProviderSummary,
  providerFallbackSchema,
  providerIdSchema,
  providerKeyHint,
  providerSecretPurpose,
  ValidationFailed,
} from '@weir/schemas';
import { span } from '@weir/telemetry';
import type { Vault } from '@weir/vault';
import { and, eq, sql } from 'drizzle-orm';
import { pricedChatModels } from '../agents/models';
import { providerAgents } from '../agents/provider-agents';

/** Who manages providers: their tenant context and the role read from their membership. */
export interface ProviderManager {
  tenant: TenantCtx;
  role: string;
}

/** The adapter's test call (SPEC §7.4 `testKey`, D-117), per provider. */
export interface ProviderKeyTester {
  testKey(apiKey: string, options?: { endpoint?: string; signal?: AbortSignal }): Promise<void>;
}
export type ProviderKeyTesters = Readonly<Record<ProviderId, ProviderKeyTester>>;

/**
 * Agents that use a provider (FR-121 "pauses agents that use it"). `providerAgents` (T3.5,
 * D-120) implements it over the `agents` table and is the default; both methods run in the
 * caller's transaction, with every workspace of the organisation in the tenant context.
 */
export interface ProviderAgents {
  usedBy(tx: Tx, orgId: OrgId, provider: ProviderId): Promise<ProviderAgentRef[]>;
  /** Pauses the active agents that use `provider`; returns the agents it paused. */
  pause(
    tx: Tx,
    tenant: TenantCtx,
    provider: ProviderId,
    primaryWorkspaceId: WorkspaceId,
  ): Promise<ProviderAgentRef[]>;
}

/** No agent uses any provider: for callers that must not touch agents. */
export const noProviderAgents: ProviderAgents = {
  usedBy: async () => [],
  pause: async () => [],
};

export interface ProviderReadDeps {
  agents?: ProviderAgents;
}

export interface ProviderFallbackDeps {
  /** Provider to priced chat models in force (D-118). Default: the price list. */
  pricedModels?: () => Promise<Map<ProviderId, string[]>>;
}

export interface ProviderKeyDeps extends ProviderReadDeps {
  /** Seals the key (SEC-03). */
  vault: Vault;
  /** The test call before saving. */
  keyTesters: ProviderKeyTesters;
  signal?: AbortSignal;
}

const FORBIDDEN =
  'Your role does not allow this action. Ask an owner or admin of your organisation for access.';

export function assertManage(manager: ProviderManager): void {
  if (!roleCan(manager.role, 'providers:manage')) throw new Forbidden(FORBIDDEN);
}

function invalid(
  error: { issues: readonly { path: readonly PropertyKey[]; message: string }[] },
  detail: string,
): ValidationFailed {
  // Issue messages are fixed copy; they never contain the key.
  return new ValidationFailed(
    detail,
    error.issues.map((issue) => ({
      path: issue.path.map(String).join('.'),
      message: issue.message,
    })),
  );
}

interface OrgScope {
  ctx: TenantCtx;
  primaryWorkspaceId: WorkspaceId;
}

/**
 * Widens the tenant context to every workspace of the organisation (members see them all, D-56),
 * for agents in any workspace and the primary workspace's ledger chain (D-09). Decision engines
 * (decision-engines.ts) use it too.
 */
export async function orgScope(tenant: TenantCtx): Promise<OrgScope> {
  return withTenant(tenant, async (tx) => {
    const [org] = await tx
      .select({ primary: organisations.primaryWorkspaceId })
      .from(organisations)
      .where(eq(organisations.id, tenant.orgId));
    const rows = await tx
      .select({ id: workspaces.id })
      .from(workspaces)
      .where(eq(workspaces.orgId, tenant.orgId));
    if (!org?.primary) throw new Error('The organisation has no primary workspace.');
    return {
      ctx: { ...tenant, workspaceIds: rows.map((row) => row.id) },
      primaryWorkspaceId: org.primary,
    };
  });
}

const credentialColumns = {
  provider: providerCredentials.provider,
  status: providerCredentials.status,
  keyHint: providerCredentials.keyHint,
  routing: providerCredentials.routing,
  endpoint: providerCredentials.endpoint,
  connectedAt: providerCredentials.connectedAt,
};

interface CredentialRow {
  provider: string;
  status: string;
  keyHint: string | null;
  routing: string | null;
  endpoint: string | null;
  connectedAt: string | null;
}

function summary(
  provider: ProviderId,
  row: CredentialRow | undefined,
  usedBy: ProviderAgentRef[],
): ProviderSummary {
  const connected = row?.status === 'connected';
  return {
    provider,
    label: PROVIDER_LABELS[provider],
    models: PROVIDER_MODELS[provider],
    status: connected ? 'connected' : 'disconnected',
    keyHint: connected ? (row?.keyHint ?? null) : null,
    routing: connected ? ((row?.routing as ProviderRouting | null) ?? null) : null,
    endpoint: row?.endpoint ?? null,
    connectedAt: connected ? (row?.connectedAt ?? null) : null,
    usedBy,
  };
}

async function readFallback(tx: Tx, orgId: OrgId): Promise<ModelProvidersView['fallback']> {
  const [row] = await tx
    .select({ provider: orgSettings.fallbackProvider, model: orgSettings.fallbackModel })
    .from(orgSettings)
    .where(eq(orgSettings.orgId, orgId));
  if (!row?.provider || !row.model) return null;
  return { provider: row.provider as ProviderId, model: row.model };
}

/** Every provider with its status, and the fallback model. Any member. Never contains a key. */
export async function listModelProviders(
  tenant: TenantCtx,
  deps: ProviderReadDeps = {},
): Promise<ModelProvidersView> {
  const agents = deps.agents ?? providerAgents;
  const scope = await orgScope(tenant);
  return span('provider.list', { orgId: tenant.orgId }, () =>
    withTenant(scope.ctx, async (tx) => {
      const rows = await tx
        .select(credentialColumns)
        .from(providerCredentials)
        .where(eq(providerCredentials.orgId, tenant.orgId));
      const byProvider = new Map(rows.map((row) => [row.provider, row]));
      const providers: ProviderSummary[] = [];
      for (const provider of PROVIDER_IDS) {
        providers.push(
          summary(
            provider,
            byProvider.get(provider),
            await agents.usedBy(tx, tenant.orgId, provider),
          ),
        );
      }
      return { providers, fallback: await readFallback(tx, tenant.orgId) };
    }),
  );
}

/** Runs the test call; any failure becomes a ProviderError with safe copy. Nothing is stored. */
async function testKey(
  input: ConnectProvider,
  endpoint: string | undefined,
  deps: ProviderKeyDeps,
) {
  const tester = deps.keyTesters[input.provider];
  try {
    await tester.testKey(input.apiKey, {
      ...(endpoint ? { endpoint } : {}),
      ...(deps.signal ? { signal: deps.signal } : {}),
    });
  } catch (error) {
    if (error instanceof ProviderError) throw error;
    // An unexpected error may carry anything (a URL, a header): keep only its name as the cause.
    throw new ProviderError(
      `${PROVIDER_LABELS[input.provider]} did not answer the test call. Try again in a moment.`,
      { cause: error instanceof Error ? { name: error.name } : undefined },
    );
  }
}

type KeyMode = 'connect' | 'rotate';

async function saveKey(
  manager: ProviderManager,
  rawInput: unknown,
  mode: KeyMode,
  deps: ProviderKeyDeps,
): Promise<ProviderSummary> {
  assertManage(manager);
  const parsed = connectProviderSchema.safeParse(rawInput);
  if (!parsed.success) {
    throw invalid(parsed.error, 'The key could not be saved. Fix the fields listed in errors.');
  }
  const input = parsed.data;
  const { tenant } = manager;
  const label = PROVIDER_LABELS[input.provider];
  const scope = await orgScope(tenant);

  // Current state first, so a rotate can reuse the stored Azure endpoint and both modes refuse
  // early; re-checked under the row lock below.
  const current = await withTenant(scope.ctx, async (tx) => {
    const [row] = await tx
      .select(credentialColumns)
      .from(providerCredentials)
      .where(
        and(
          eq(providerCredentials.orgId, tenant.orgId),
          eq(providerCredentials.provider, input.provider),
        ),
      );
    return row;
  });
  const assertState = (row: CredentialRow | undefined) => {
    const connected = row?.status === 'connected';
    if (mode === 'connect' && connected) {
      throw new Conflict(`${label} is already connected. Use Rotate key to replace its key.`);
    }
    if (mode === 'rotate' && !connected) {
      throw new Conflict(`${label} is not connected. Connect it first.`);
    }
  };
  assertState(current);
  const endpoint = input.endpoint ?? (input.provider === 'azure' ? current?.endpoint : undefined);
  if (input.provider === 'azure' && !endpoint) {
    throw new ValidationFailed('The key could not be saved. Fix the fields listed in errors.', [
      { path: 'endpoint', message: 'Enter your Azure OpenAI endpoint.' },
    ]);
  }

  await span('provider.test_key', { orgId: tenant.orgId, 'weir.provider': input.provider }, () =>
    testKey(input, endpoint ?? undefined, deps),
  );
  const encryptedKey = await deps.vault.encrypt(
    { orgId: tenant.orgId, purpose: providerSecretPurpose(input.provider) },
    input.apiKey,
  );
  const keyHint = providerKeyHint(input.apiKey);

  return span(`provider.${mode}`, { orgId: tenant.orgId }, () =>
    withTenant(scope.ctx, async (tx) => {
      const [locked] = await tx
        .select(credentialColumns)
        .from(providerCredentials)
        .where(
          and(
            eq(providerCredentials.orgId, tenant.orgId),
            eq(providerCredentials.provider, input.provider),
          ),
        )
        .for('update');
      assertState(locked);
      const values = {
        status: 'connected',
        encryptedKey,
        keyHint,
        routing: input.routing,
        endpoint: endpoint ?? null,
        connectedBy: tenant.userId ?? null,
        connectedAt: sql`now()`,
        disconnectedAt: null,
      };
      let row: CredentialRow | undefined;
      if (locked) {
        [row] = await tx
          .update(providerCredentials)
          .set(values)
          .where(
            and(
              eq(providerCredentials.orgId, tenant.orgId),
              eq(providerCredentials.provider, input.provider),
            ),
          )
          .returning(credentialColumns);
      } else {
        [row] = await tx
          .insert(providerCredentials)
          .values({ id: newId('pcr'), orgId: tenant.orgId, provider: input.provider, ...values })
          .onConflictDoNothing()
          .returning(credentialColumns);
        // Another admin connected it between our check and insert.
        if (!row)
          throw new Conflict(`${label} is already connected. Use Rotate key to replace its key.`);
      }
      await append(tx, scope.ctx, {
        workspaceId: scope.primaryWorkspaceId,
        type: 'provider.connected',
        actor: tenant.actor,
        subject: { kind: 'provider', id: input.provider },
        summary: mode === 'rotate' ? `${label} key rotated` : `${label} connected`,
        payload: {
          provider: input.provider,
          routing: input.routing,
          rotated: mode === 'rotate',
          ...(endpoint ? { endpointHost: new URL(endpoint).host } : {}),
        },
      });
      const agents = deps.agents ?? providerAgents;
      return summary(input.provider, row, await agents.usedBy(tx, tenant.orgId, input.provider));
    }),
  );
}

/**
 * Connects a provider (FR-121): tests the key through the adapter, then stores it sealed. Throws
 * Forbidden without `providers:manage`, ValidationFailed for a bad key or endpoint, ProviderError
 * when the test call fails (nothing is stored) and Conflict when it is already connected.
 */
export function connectProvider(
  manager: ProviderManager,
  input: unknown,
  deps: ProviderKeyDeps,
): Promise<ProviderSummary> {
  return saveKey(manager, input, 'connect', deps);
}

/** Replaces a connected provider's key, after the same test call (FR-121). */
export function rotateProviderKey(
  manager: ProviderManager,
  input: unknown,
  deps: ProviderKeyDeps,
): Promise<ProviderSummary> {
  return saveKey(manager, input, 'rotate', deps);
}

export interface DisconnectedProvider {
  provider: ProviderId;
  /** The agents paused because they used it. */
  agentsPaused: ProviderAgentRef[];
  /** True when the fallback pointed at this provider and was cleared. */
  fallbackCleared: boolean;
}

/**
 * Disconnects a provider (FR-121): clears the key, pauses the agents that use it and clears the
 * fallback when it pointed at this provider, in one transaction with the ledger entry.
 */
export async function disconnectProvider(
  manager: ProviderManager,
  rawProvider: unknown,
  deps: ProviderReadDeps = {},
): Promise<DisconnectedProvider> {
  assertManage(manager);
  const parsed = providerIdSchema.safeParse(rawProvider);
  if (!parsed.success) throw invalid(parsed.error, 'Choose a provider.');
  const provider = parsed.data;
  const label = PROVIDER_LABELS[provider];
  const { tenant } = manager;
  const agents = deps.agents ?? providerAgents;
  const scope = await orgScope(tenant);
  return span('provider.disconnect', { orgId: tenant.orgId }, () =>
    withTenant(scope.ctx, async (tx) => {
      const [row] = await tx
        .update(providerCredentials)
        .set({
          status: 'disconnected',
          encryptedKey: null,
          keyHint: null,
          routing: null,
          disconnectedAt: sql`now()`,
        })
        .where(
          and(
            eq(providerCredentials.orgId, tenant.orgId),
            eq(providerCredentials.provider, provider),
            eq(providerCredentials.status, 'connected'),
          ),
        )
        .returning({ provider: providerCredentials.provider });
      if (!row) throw new Conflict(`${label} is not connected.`);
      const agentsPaused = await agents.pause(tx, scope.ctx, provider, scope.primaryWorkspaceId);
      const cleared = await tx
        .update(orgSettings)
        .set({ fallbackProvider: null, fallbackModel: null, updatedBy: tenant.userId ?? null })
        .where(and(eq(orgSettings.orgId, tenant.orgId), eq(orgSettings.fallbackProvider, provider)))
        .returning({ orgId: orgSettings.orgId });
      const fallbackCleared = cleared.length > 0;
      await append(tx, scope.ctx, {
        workspaceId: scope.primaryWorkspaceId,
        type: 'provider.disconnected',
        actor: tenant.actor,
        subject: { kind: 'provider', id: provider },
        summary: `${label} disconnected`,
        payload: {
          provider,
          agentsPaused: agentsPaused.map((agent) => agent.id),
          fallbackCleared,
        },
      });
      return { provider, agentsPaused, fallbackCleared };
    }),
  );
}

/**
 * Sets or clears the organisation's fallback model (FR-48, D-21). The provider must be connected
 * and the model must have a price on the price list, so its cost always counts towards daily
 * budgets (D-129). Writes `org.updated` with before and after; saving the same value writes nothing.
 */
export async function setProviderFallback(
  manager: ProviderManager,
  rawInput: unknown,
  deps: ProviderFallbackDeps = {},
): Promise<ModelProvidersView['fallback']> {
  assertManage(manager);
  const parsed = providerFallbackSchema.safeParse(rawInput);
  if (!parsed.success) throw invalid(parsed.error, 'The fallback could not be saved.');
  const next: ProviderFallback = parsed.data;
  if (next.provider !== null && next.model !== null) {
    const priced = await (deps.pricedModels ?? (() => pricedChatModels()))();
    if (!(priced.get(next.provider) ?? []).includes(next.model)) {
      throw new ValidationFailed('The fallback could not be saved.', [
        { path: 'model', message: PROVIDER_COPY.fallbackUnpriced },
      ]);
    }
  }
  const { tenant } = manager;
  const scope = await orgScope(tenant);
  return span('provider.fallback', { orgId: tenant.orgId }, () =>
    withTenant(scope.ctx, async (tx) => {
      if (next.provider !== null) {
        const [row] = await tx
          .select({ status: providerCredentials.status })
          .from(providerCredentials)
          .where(
            and(
              eq(providerCredentials.orgId, tenant.orgId),
              eq(providerCredentials.provider, next.provider),
            ),
          );
        if (row?.status !== 'connected') {
          throw new ValidationFailed('The fallback could not be saved.', [
            { path: 'provider', message: `Connect ${PROVIDER_LABELS[next.provider]} first.` },
          ]);
        }
      }
      const before = await readFallback(tx, tenant.orgId);
      const after =
        next.provider && next.model ? { provider: next.provider, model: next.model } : null;
      if (before?.provider === after?.provider && before?.model === after?.model) return before;
      await tx
        .insert(orgSettings)
        .values({
          orgId: tenant.orgId,
          fallbackProvider: next.provider,
          fallbackModel: next.model,
          updatedBy: tenant.userId ?? null,
        })
        .onConflictDoUpdate({
          target: orgSettings.orgId,
          set: {
            fallbackProvider: next.provider,
            fallbackModel: next.model,
            updatedBy: tenant.userId ?? null,
          },
        });
      await append(tx, scope.ctx, {
        workspaceId: scope.primaryWorkspaceId,
        type: 'org.updated',
        actor: tenant.actor,
        subject: { kind: 'organisation', id: tenant.orgId },
        summary: 'Fallback model changed',
        payload: {
          before: {
            fallbackProvider: before?.provider ?? null,
            fallbackModel: before?.model ?? null,
          },
          after: { fallbackProvider: next.provider, fallbackModel: next.model },
        },
      });
      return after;
    }),
  );
}
