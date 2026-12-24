// Decision engines (D-307, D-309): the engines behind decision agents (today Jev, TypeSafe's
// decision model), set up per organisation in Settings > Model providers, below the providers.
//
// - Any member lists them (status, key hint, model, when set up, how many decision agents).
// - Set up, rotate key, model and turn off need `providers:manage` (Owner, Admin), as connecting
//   a provider does.
// - D-309: setting up takes an API key. The key is tested with the injected `jev.listModels`
//   (`GET /v1/models`) before anything is stored, then sealed by the vault for
//   `decision_engine:{engine}`. No service returns it or anything derived from it but the hint;
//   the ledger never records the hint. An engine set up before keys (the 0059 backfill) reads as
//   `needs_key` until a key is added through set up.
// - D-309: while Jev is set up, every workspace of the organisation has the built-in `jev.ask`
//   contract ("Ask Jev"), which LLM agents may be granted; turning Jev off deprecates it.
// - Turning an engine off pauses every active decision agent of it in the organisation, in the
//   same transaction as the ledger entry, as disconnecting a provider pauses its agents (D-117):
//   `decision_engine.disabled` records the IDs it paused; there is no per-agent entry.
// - While an engine is off, its decision agents cannot be created, duplicated or activated
//   (`assertDecisionEngineOn`), and the engine skips any turn of one that is somehow active.
// - Entries are organisation-level, so they go to the primary workspace's chain (D-09).

import {
  agents,
  contracts,
  contractVersions,
  decisionEngines,
  newId,
  type OrgId,
  type TenantCtx,
  type Tx,
  type WorkspaceId,
  withTenant,
} from '@weir/db';
import { append } from '@weir/ledger';
import {
  CONTRACT_COPY,
  Conflict,
  contractFieldsSchema,
  DECISION_ENGINE_COPY,
  DECISION_ENGINE_DEFAULT_MODELS,
  DECISION_ENGINE_DESCRIPTIONS,
  DECISION_ENGINE_IDS,
  DECISION_ENGINE_LABELS,
  type DecisionEngineId,
  type DecisionEngineModels,
  type DecisionEngineSummary,
  type DecisionEngineTurnedOff,
  decisionEngineIdSchema,
  decisionEngineKeyHint,
  decisionEngineSecretPurpose,
  JEV_ASK_CONTRACT,
  JEV_ASK_CONTRACT_NAME,
  JEV_MODEL_ALIASES,
  type JevModelInfo,
  ProviderError,
  rotateDecisionEngineKeySchema,
  setDecisionEngineModelSchema,
  setUpDecisionEngineSchema,
  ValidationFailed,
} from '@weir/schemas';
import { span } from '@weir/telemetry';
import type { Vault } from '@weir/vault';
import { and, asc, eq, inArray, isNull, sql } from 'drizzle-orm';
import { buildSchema } from '../connectors/manage';
import { assertManage, orgScope, type ProviderManager } from './manage';

/** The engine's key test and model list (`@weir/providers` `JevClient.listModels`, D-309). */
export interface DecisionEngineKeyTester {
  listModels(apiKey: string, options?: { signal?: AbortSignal }): Promise<JevModelInfo[]>;
}

export interface DecisionEngineKeyDeps {
  /** Seals the key (SEC-03). */
  vault: Vault;
  /** The test call before saving. */
  jev: DecisionEngineKeyTester;
  signal?: AbortSignal;
}

function invalidInput(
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

/** Lists the models with the key; any failure becomes a ProviderError with safe copy. */
async function testKey(
  engine: DecisionEngineId,
  apiKey: string,
  deps: Pick<DecisionEngineKeyDeps, 'jev' | 'signal'>,
): Promise<JevModelInfo[]> {
  const label = DECISION_ENGINE_LABELS[engine];
  try {
    return await deps.jev.listModels(apiKey, deps.signal ? { signal: deps.signal } : {});
  } catch (error) {
    const kind = (error as { kind?: unknown } | null)?.kind;
    // An unexpected error may carry anything (a URL, a header): keep only its name as the cause.
    throw new ProviderError(
      kind === 'auth'
        ? DECISION_ENGINE_COPY.keyRefused(label)
        : DECISION_ENGINE_COPY.keyTestFailed(label),
      { cause: error instanceof Error ? { name: error.name } : undefined },
    );
  }
}

/** A pinned model must be one the key can use; aliases always are. */
function assertModel(engine: DecisionEngineId, model: string, offered: readonly JevModelInfo[]) {
  if ((JEV_MODEL_ALIASES as readonly string[]).includes(model)) return;
  if (offered.some((m) => m.name === model)) return;
  const message = DECISION_ENGINE_COPY.modelUnknown(DECISION_ENGINE_LABELS[engine]);
  throw new ValidationFailed(message, [{ path: 'model', message }]);
}

function parseEngine(raw: unknown): DecisionEngineId {
  const parsed = decisionEngineIdSchema.safeParse(raw);
  if (!parsed.success) {
    throw new ValidationFailed('Choose a decision engine.', [
      { path: 'engine', message: 'Choose a decision engine.' },
    ]);
  }
  return parsed.data;
}

/** True when the organisation has the engine set up. Runs in the caller's transaction. */
async function decisionEngineOn(tx: Tx, orgId: OrgId, engine: DecisionEngineId): Promise<boolean> {
  const [row] = await tx
    .select({ engine: decisionEngines.engine })
    .from(decisionEngines)
    .where(and(eq(decisionEngines.orgId, orgId), eq(decisionEngines.engine, engine)));
  return row !== undefined;
}

/**
 * Refuses to create, duplicate or activate a decision agent while its engine is off (D-307):
 * Conflict with "Set up Jev in Settings > Model providers first."
 */
export async function assertDecisionEngineOn(
  tx: Tx,
  orgId: OrgId,
  engine: DecisionEngineId,
): Promise<void> {
  if (!(await decisionEngineOn(tx, orgId, engine))) {
    throw new Conflict(DECISION_ENGINE_COPY.notSetUp(DECISION_ENGINE_LABELS[engine]));
  }
}

/**
 * The engines the organisation has set up, for pages that only need to know (the Agents page,
 * a decision agent's page). Any member; organisation rows only.
 */
export async function enabledDecisionEngines(tenant: TenantCtx): Promise<DecisionEngineId[]> {
  return span('decision_engine.enabled_list', { orgId: tenant.orgId }, () =>
    withTenant(tenant, async (tx) => {
      const rows = await tx
        .select({ engine: decisionEngines.engine })
        .from(decisionEngines)
        .where(eq(decisionEngines.orgId, tenant.orgId))
        .orderBy(asc(decisionEngines.engine));
      return rows.map((row) => row.engine);
    }),
  );
}

async function summaries(tx: Tx, orgId: OrgId): Promise<DecisionEngineSummary[]> {
  const rows = await tx
    .select({
      engine: decisionEngines.engine,
      enabledAt: decisionEngines.enabledAt,
      keyHint: decisionEngines.keyHint,
      model: decisionEngines.model,
    })
    .from(decisionEngines)
    .where(eq(decisionEngines.orgId, orgId));
  const counts = await tx
    .select({
      kind: agents.kind,
      total: sql<number>`count(*)::int`,
      active: sql<number>`count(*) filter (where ${agents.status} = 'active')::int`,
    })
    .from(agents)
    .where(and(eq(agents.orgId, orgId), isNull(agents.deletedAt)))
    .groupBy(agents.kind);
  return DECISION_ENGINE_IDS.map((engine) => {
    const row = rows.find((r) => r.engine === engine);
    const count = counts.find((c) => c.kind === engine);
    return {
      engine,
      label: DECISION_ENGINE_LABELS[engine],
      description: DECISION_ENGINE_DESCRIPTIONS[engine],
      status: !row ? 'not_set_up' : row.keyHint ? 'set_up' : 'needs_key',
      enabledAt: row?.enabledAt ?? null,
      keyHint: row?.keyHint ?? null,
      model: row?.model ?? null,
      agents: count?.total ?? 0,
      activeAgents: count?.active ?? 0,
    };
  });
}

/** Every decision engine with its status and decision agents (Settings > Model providers). */
export async function listDecisionEngines(tenant: TenantCtx): Promise<DecisionEngineSummary[]> {
  const scope = await orgScope(tenant);
  return span('decision_engine.list', { orgId: tenant.orgId }, () =>
    withTenant(scope.ctx, (tx) => summaries(tx, tenant.orgId)),
  );
}

// ---------------------------------------------------------------------------------------------
// Ask Jev (D-309): the built-in contract in every workspace while Jev is set up

/**
 * Creates the `jev.ask` contract in every workspace of the organisation that lacks it, and
 * reactivates a deprecated one, through the same inserts and ledger entries as connector
 * contracts. A workspace whose `jev.ask` is active is left as it is.
 */
async function ensureJevAskContracts(
  tx: Tx,
  ctx: TenantCtx,
  workspaceIds: readonly WorkspaceId[],
): Promise<void> {
  const name = JEV_ASK_CONTRACT_NAME;
  const existing = await tx
    .select({ id: contracts.id, workspaceId: contracts.workspaceId, status: contracts.status })
    .from(contracts)
    .where(and(inArray(contracts.workspaceId, [...workspaceIds]), eq(contracts.name, name)));
  const fields = contractFieldsSchema.parse(JEV_ASK_CONTRACT.fields);
  const { jsonSchema, schemaHash } = buildSchema(name, fields);
  for (const workspaceId of workspaceIds) {
    const found = existing.find((row) => row.workspaceId === workspaceId);
    if (found?.status === 'active') continue;
    if (found) {
      await tx.update(contracts).set({ status: 'active' }).where(eq(contracts.id, found.id));
      await append(tx, ctx, {
        workspaceId,
        type: 'contract.reactivated',
        actor: ctx.actor,
        subject: { kind: 'contract', id: found.id },
        summary: `${name} reactivated`,
        payload: { builtIn: 'jev' },
      });
      continue;
    }
    const id = newId('ctr');
    await tx.insert(contracts).values({
      id,
      orgId: ctx.orgId,
      workspaceId,
      name,
      currentVersion: 1,
      risk: 'low',
      approvalPolicy: JEV_ASK_CONTRACT.approvalPolicy ?? 'None',
      createdBy: ctx.userId ?? null,
    });
    await tx.insert(contractVersions).values({
      contractId: id,
      version: 1,
      orgId: ctx.orgId,
      workspaceId,
      title: JEV_ASK_CONTRACT.title,
      description: JEV_ASK_CONTRACT.description ?? '',
      fields,
      jsonSchema: jsonSchema as unknown as Record<string, unknown>,
      schemaHash,
      note: CONTRACT_COPY.firstVersionNote,
      publishedBy: ctx.userId ?? null,
    });
    await append(tx, ctx, {
      workspaceId,
      type: 'contract.published',
      actor: ctx.actor,
      subject: { kind: 'contract', id },
      summary: `${name} v1 created`,
      payload: {
        version: 1,
        schemaHash,
        fields: fields.map((f) => f.name),
        risk: JEV_ASK_CONTRACT.risk,
        approvalPolicy: JEV_ASK_CONTRACT.approvalPolicy ?? 'None',
        builtIn: 'jev',
      },
    });
  }
}

/** Deprecates every active `jev.ask` contract of the organisation (Jev turned off). */
async function deprecateJevAskContracts(
  tx: Tx,
  ctx: TenantCtx,
  workspaceIds: readonly WorkspaceId[],
): Promise<void> {
  const rows = await tx
    .update(contracts)
    .set({ status: 'deprecated' })
    .where(
      and(
        inArray(contracts.workspaceId, [...workspaceIds]),
        eq(contracts.name, JEV_ASK_CONTRACT_NAME),
        eq(contracts.status, 'active'),
      ),
    )
    .returning({ id: contracts.id, workspaceId: contracts.workspaceId });
  for (const row of rows) {
    await append(tx, ctx, {
      workspaceId: row.workspaceId,
      type: 'contract.deprecated',
      actor: ctx.actor,
      subject: { kind: 'contract', id: row.id },
      summary: `${JEV_ASK_CONTRACT_NAME} deprecated`,
      payload: { builtIn: 'jev' },
    });
  }
}

interface EngineRow {
  engine: DecisionEngineId;
  hasKey: boolean;
  model: string;
}

async function lockEngine(
  tx: Tx,
  orgId: OrgId,
  engine: DecisionEngineId,
): Promise<EngineRow | undefined> {
  const [row] = await tx
    .select({
      engine: decisionEngines.engine,
      keyHint: decisionEngines.keyHint,
      model: decisionEngines.model,
    })
    .from(decisionEngines)
    .where(and(eq(decisionEngines.orgId, orgId), eq(decisionEngines.engine, engine)))
    .for('update');
  return row ? { engine: row.engine, hasKey: row.keyHint !== null, model: row.model } : undefined;
}

async function summaryOf(
  tx: Tx,
  orgId: OrgId,
  engine: DecisionEngineId,
): Promise<DecisionEngineSummary> {
  const all = await summaries(tx, orgId);
  return all.find((s) => s.engine === engine) as DecisionEngineSummary;
}

/**
 * Sets an engine up with its API key (D-307, D-309): tests the key (`GET /v1/models`), seals it,
 * and stores it with the model (default `jev-latest`; a pinned version must be one the key can
 * use). For an engine set up without a key (the 0059 backfill) it adds the key. Creates Ask Jev in
 * every workspace. Needs `providers:manage`; ProviderError when the test call fails (nothing is
 * stored); Conflict when it is already set up with a key. Writes `decision_engine.enabled`, or
 * `decision_engine.key_set` when a key is added. Neither records the key or its hint.
 */
export async function setUpDecisionEngine(
  manager: ProviderManager,
  rawInput: unknown,
  deps: DecisionEngineKeyDeps,
): Promise<DecisionEngineSummary> {
  assertManage(manager);
  const parsed = setUpDecisionEngineSchema.safeParse(rawInput);
  if (!parsed.success) {
    throw invalidInput(
      parsed.error,
      'The key could not be saved. Fix the fields listed in errors.',
    );
  }
  const { engine, apiKey } = parsed.data;
  const label = DECISION_ENGINE_LABELS[engine];
  const { tenant } = manager;
  const scope = await orgScope(tenant);
  // Refuse early when it is already set up, before calling Jev; re-checked under the lock.
  const current = await withTenant(scope.ctx, async (tx) => {
    const [row] = await tx
      .select({ keyHint: decisionEngines.keyHint, model: decisionEngines.model })
      .from(decisionEngines)
      .where(and(eq(decisionEngines.orgId, tenant.orgId), eq(decisionEngines.engine, engine)));
    return row;
  });
  if (current?.keyHint) throw new Conflict(DECISION_ENGINE_COPY.alreadySetUp(label));
  const model = parsed.data.model ?? current?.model ?? DECISION_ENGINE_DEFAULT_MODELS[engine];
  const offered = await span('decision_engine.test_key', { orgId: tenant.orgId }, () =>
    testKey(engine, apiKey, deps),
  );
  assertModel(engine, model, offered);
  const encryptedKey = await deps.vault.encrypt(
    { orgId: tenant.orgId, purpose: decisionEngineSecretPurpose(engine) },
    apiKey,
  );
  const keyHint = decisionEngineKeyHint(apiKey);
  return span('decision_engine.enable', { orgId: tenant.orgId }, () =>
    withTenant(scope.ctx, async (tx) => {
      const locked = await lockEngine(tx, tenant.orgId, engine);
      if (locked?.hasKey) throw new Conflict(DECISION_ENGINE_COPY.alreadySetUp(label));
      const keyValues = { encryptedKey, keyHint, keySetAt: sql`now()`, model };
      if (locked) {
        await tx
          .update(decisionEngines)
          .set(keyValues)
          .where(and(eq(decisionEngines.orgId, tenant.orgId), eq(decisionEngines.engine, engine)));
        await append(tx, scope.ctx, {
          workspaceId: scope.primaryWorkspaceId,
          type: 'decision_engine.key_set',
          actor: tenant.actor,
          subject: { kind: 'decision_engine', id: engine },
          summary: `${label} API key added`,
          payload: { engine, rotated: false, model },
        });
      } else {
        const inserted = await tx
          .insert(decisionEngines)
          .values({ orgId: tenant.orgId, engine, enabledBy: tenant.userId ?? null, ...keyValues })
          .onConflictDoNothing()
          .returning({ engine: decisionEngines.engine });
        if (inserted.length === 0) throw new Conflict(DECISION_ENGINE_COPY.alreadySetUp(label));
        await append(tx, scope.ctx, {
          workspaceId: scope.primaryWorkspaceId,
          type: 'decision_engine.enabled',
          actor: tenant.actor,
          subject: { kind: 'decision_engine', id: engine },
          summary: `${label} set up`,
          payload: { engine, model },
        });
      }
      await ensureJevAskContracts(tx, scope.ctx, scope.ctx.workspaceIds);
      return summaryOf(tx, tenant.orgId, engine);
    }),
  );
}

/**
 * Replaces the engine's API key after the same test call (D-309). Needs `providers:manage`;
 * Conflict when the engine has no key yet (set it up instead). Writes `decision_engine.key_set`
 * (rotated). Also adds Ask Jev to workspaces created since it was set up.
 */
export async function rotateDecisionEngineKey(
  manager: ProviderManager,
  rawInput: unknown,
  deps: DecisionEngineKeyDeps,
): Promise<DecisionEngineSummary> {
  assertManage(manager);
  const parsed = rotateDecisionEngineKeySchema.safeParse(rawInput);
  if (!parsed.success) {
    throw invalidInput(
      parsed.error,
      'The key could not be saved. Fix the fields listed in errors.',
    );
  }
  const { engine, apiKey } = parsed.data;
  const label = DECISION_ENGINE_LABELS[engine];
  const { tenant } = manager;
  const scope = await orgScope(tenant);
  const notKeyed = new Conflict(`${label} has no API key yet. Set it up first.`);
  const current = await withTenant(scope.ctx, async (tx) => {
    const [row] = await tx
      .select({ keyHint: decisionEngines.keyHint, model: decisionEngines.model })
      .from(decisionEngines)
      .where(and(eq(decisionEngines.orgId, tenant.orgId), eq(decisionEngines.engine, engine)));
    return row;
  });
  if (!current?.keyHint) throw notKeyed;
  const offered = await span('decision_engine.test_key', { orgId: tenant.orgId }, () =>
    testKey(engine, apiKey, deps),
  );
  assertModel(engine, current.model, offered);
  const encryptedKey = await deps.vault.encrypt(
    { orgId: tenant.orgId, purpose: decisionEngineSecretPurpose(engine) },
    apiKey,
  );
  const keyHint = decisionEngineKeyHint(apiKey);
  return span('decision_engine.rotate', { orgId: tenant.orgId }, () =>
    withTenant(scope.ctx, async (tx) => {
      const locked = await lockEngine(tx, tenant.orgId, engine);
      if (!locked?.hasKey) throw notKeyed;
      await tx
        .update(decisionEngines)
        .set({ encryptedKey, keyHint, keySetAt: sql`now()` })
        .where(and(eq(decisionEngines.orgId, tenant.orgId), eq(decisionEngines.engine, engine)));
      await append(tx, scope.ctx, {
        workspaceId: scope.primaryWorkspaceId,
        type: 'decision_engine.key_set',
        actor: tenant.actor,
        subject: { kind: 'decision_engine', id: engine },
        summary: `${label} API key rotated`,
        payload: { engine, rotated: true },
      });
      await ensureJevAskContracts(tx, scope.ctx, scope.ctx.workspaceIds);
      return summaryOf(tx, tenant.orgId, engine);
    }),
  );
}

/**
 * Changes the model the engine answers with (D-309): an alias (`jev-latest`, `jev-preview`) or a
 * pinned version. Needs `providers:manage`; Conflict when it is not set up. Writes
 * `decision_engine.updated` with before and after; the same model writes nothing.
 */
export async function setDecisionEngineModel(
  manager: ProviderManager,
  rawInput: unknown,
): Promise<DecisionEngineSummary> {
  assertManage(manager);
  const parsed = setDecisionEngineModelSchema.safeParse(rawInput);
  if (!parsed.success) throw invalidInput(parsed.error, 'The model could not be saved.');
  const { engine, model } = parsed.data;
  const label = DECISION_ENGINE_LABELS[engine];
  const { tenant } = manager;
  const scope = await orgScope(tenant);
  return span('decision_engine.model', { orgId: tenant.orgId }, () =>
    withTenant(scope.ctx, async (tx) => {
      const locked = await lockEngine(tx, tenant.orgId, engine);
      if (!locked) throw new Conflict(DECISION_ENGINE_COPY.alreadyOff(label));
      if (locked.model !== model) {
        await tx
          .update(decisionEngines)
          .set({ model })
          .where(and(eq(decisionEngines.orgId, tenant.orgId), eq(decisionEngines.engine, engine)));
        await append(tx, scope.ctx, {
          workspaceId: scope.primaryWorkspaceId,
          type: 'decision_engine.updated',
          actor: tenant.actor,
          subject: { kind: 'decision_engine', id: engine },
          summary: `${label} model changed`,
          payload: { engine, before: { model: locked.model }, after: { model } },
        });
      }
      return summaryOf(tx, tenant.orgId, engine);
    }),
  );
}

/**
 * The models the engine offers with the organisation's key (D-309), for the model select.
 * Needs `providers:manage`. Conflict when there is no key; ProviderError when the call fails.
 */
export async function listDecisionEngineModels(
  manager: ProviderManager,
  rawEngine: unknown,
  deps: DecisionEngineKeyDeps,
): Promise<DecisionEngineModels> {
  assertManage(manager);
  const engine = parseEngine(rawEngine);
  const label = DECISION_ENGINE_LABELS[engine];
  const { tenant } = manager;
  const sealed = await withTenant(tenant, async (tx) => {
    const [row] = await tx
      .select({ encryptedKey: decisionEngines.encryptedKey })
      .from(decisionEngines)
      .where(and(eq(decisionEngines.orgId, tenant.orgId), eq(decisionEngines.engine, engine)));
    return row?.encryptedKey ?? null;
  });
  if (!sealed) throw new Conflict(DECISION_ENGINE_COPY.needsKey(label));
  const apiKey = await deps.vault.decrypt(
    { orgId: tenant.orgId, purpose: decisionEngineSecretPurpose(engine) },
    sealed,
  );
  const models = await span('decision_engine.models', { orgId: tenant.orgId }, () =>
    testKey(engine, apiKey, deps),
  );
  return { engine, models };
}

/**
 * Turns an engine off (D-307): deletes its row (and so its key, D-309), pauses every active
 * decision agent of it in the organisation and deprecates Ask Jev in every workspace, in one
 * transaction with `decision_engine.disabled` (the paused IDs). Needs
 * `providers:manage`; Conflict when it is not set up.
 */
export async function turnOffDecisionEngine(
  manager: ProviderManager,
  rawEngine: unknown,
): Promise<DecisionEngineTurnedOff> {
  assertManage(manager);
  const engine = parseEngine(rawEngine);
  const label = DECISION_ENGINE_LABELS[engine];
  const { tenant } = manager;
  const scope = await orgScope(tenant);
  return span('decision_engine.disable', { orgId: tenant.orgId }, () =>
    withTenant(scope.ctx, async (tx) => {
      const removed = await tx
        .delete(decisionEngines)
        .where(and(eq(decisionEngines.orgId, tenant.orgId), eq(decisionEngines.engine, engine)))
        .returning({ engine: decisionEngines.engine });
      if (removed.length === 0) throw new Conflict(DECISION_ENGINE_COPY.alreadyOff(label));
      const agentsPaused = await tx
        .update(agents)
        .set({ status: 'paused' })
        .where(
          and(
            eq(agents.orgId, tenant.orgId),
            eq(agents.kind, engine),
            eq(agents.status, 'active'),
            isNull(agents.deletedAt),
          ),
        )
        .returning({ id: agents.id, name: agents.name });
      agentsPaused.sort(
        (x, y) => x.name.localeCompare(y.name, 'en-GB') || x.id.localeCompare(y.id),
      );
      // D-309: Ask Jev goes with it; grants stay, so setting Jev up again restores them.
      await deprecateJevAskContracts(tx, scope.ctx, scope.ctx.workspaceIds);
      await append(tx, scope.ctx, {
        workspaceId: scope.primaryWorkspaceId,
        type: 'decision_engine.disabled',
        actor: tenant.actor,
        subject: { kind: 'decision_engine', id: engine },
        summary: `${label} turned off`,
        payload: { engine, agentsPaused: agentsPaused.map((agent) => agent.id) },
      });
      return { engine, agentsPaused };
    }),
  );
}
