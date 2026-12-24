// Aircall (D-351): a workspace connects an Aircall company with an API ID and token. Connecting
// checks the credentials with Aircall, then creates Weir's own Aircall webhook pointed at
// POST /v1/hooks/aircall/{connectionId} and keeps the token Aircall gives it. Each webhook call is
// checked against that token (constant time) and publishes at most one Weir event through
// gateway.publish() (golden rule 2), with the connection as the `integration` principal and a
// channel idempotency basis per call or contact, so Aircall's at-least-once redeliveries publish
// nothing new. Built-in actions are connector contracts like HubSpot's (D-243).
//
// Managing needs Owner or Admin (`api_keys:manage`) and writes the ledger in the same transaction
// (golden rule 3): settings only, never a credential or a value. The API ID and token and the
// webhook token are sealed by the vault (golden rule 6), never returned or logged.

import { authorize } from '@weir/auth/authz';
import {
  type AircallConnectionId,
  aircallActions,
  aircallConnections,
  aircallWebhookTenant,
  type ContractId,
  contracts,
  contractVersions,
  hubspotConnections,
  isId,
  mcpConnections,
  newId,
  type OrgId,
  schema,
  type TenantCtx,
  type Tx,
  type WorkspaceId,
  withTenant,
} from '@weir/db';
import { type GatewayDeps, publish, resolveIdempotencyKey } from '@weir/gateway';
import {
  AircallConnectError,
  type AircallCredentials,
  type AircallOptions,
  checkAircallCredentials,
  createAircallWebhook,
  deleteAircallWebhook,
  type FetchLike,
  verifyAircallWebhookToken,
} from '@weir/integrations';
import { append } from '@weir/ledger';
import {
  AIRCALL_ACTION_DEFINITIONS,
  AIRCALL_ACTION_PREFIX,
  AIRCALL_ACTIONS,
  AIRCALL_COPY,
  type AircallActionName,
  type AircallConnectionView,
  type AircallEventName,
  type AircallStatus,
  type AircallWebhookSetup,
  aircallActionContractName,
  aircallCredentialsPurpose,
  aircallPublicationOf,
  aircallWebhookEnvelopeSchema,
  aircallWebhookPath,
  aircallWebhookTokenPurpose,
  CONTRACT_COPY,
  Conflict,
  type ContractRisk,
  type CreateAircallConnectionInput,
  createAircallConnectionSchema,
  isAircallAction,
  isAircallEvent,
  NotFound,
  type UpdateAircallActionInput,
  type UpdateAircallConnectionInput,
  updateAircallActionSchema,
  updateAircallConnectionSchema,
  ValidationFailed,
  WeirError,
} from '@weir/schemas';
import { span } from '@weir/telemetry';
import type { Vault } from '@weir/vault';
import { and, asc, eq, isNotNull, sql } from 'drizzle-orm';
import {
  approvalPolicyOf,
  buildSchema,
  contractTitle,
  isOrphanConnectorContract,
  syncContractVersion,
} from '../connectors/manage';
import { parseInput } from '../flows/access';
import type { IntegrationActor } from './actor';

const COPY = AIRCALL_COPY;
const { events } = schema;

export interface AircallDeps {
  /** Seals and opens the credentials and the webhook token (SEC-03). */
  vault: Vault;
  /**
   * Origin Aircall calls (the hooks host, else the public api), without a trailing slash. Weir's
   * webhook is created only for a public https origin.
   */
  hooksBaseUrl: string | null;
  /** Tests only: the network and Aircall's API. */
  fetch?: FetchLike;
  baseUrl?: string;
}

function assertAccess(actor: IntegrationActor, workspaceId: WorkspaceId): void {
  authorize(actor, 'api_keys:manage');
  if (!actor.tenant.workspaceIds.includes(workspaceId)) throw new NotFound('Workspace not found.');
}

function assertConnectionId(id: string): asserts id is AircallConnectionId {
  if (!isId('acn', id)) throw new NotFound(COPY.notFound);
}

const http = (deps: Pick<AircallDeps, 'fetch' | 'baseUrl'>): AircallOptions => ({
  ...(deps.fetch ? { fetch: deps.fetch } : {}),
  ...(deps.baseUrl ? { baseUrl: deps.baseUrl } : {}),
});

const sealCredentials = (vault: Vault, orgId: OrgId, id: string, c: AircallCredentials) =>
  vault.encrypt(
    { orgId, purpose: aircallCredentialsPurpose(id) },
    JSON.stringify({ apiId: c.apiId, apiToken: c.apiToken }),
  );

/** Opens a connection's API ID and token. Throws VaultError, or Error for a malformed blob. */
export async function openAircallCredentials(
  vault: Vault,
  orgId: OrgId,
  connectionId: string,
  sealed: string,
): Promise<AircallCredentials> {
  const json = JSON.parse(
    await vault.decrypt({ orgId, purpose: aircallCredentialsPurpose(connectionId) }, sealed),
  ) as { apiId?: unknown; apiToken?: unknown };
  if (typeof json.apiId !== 'string' || typeof json.apiToken !== 'string') {
    throw new Error('Aircall credentials are malformed.');
  }
  return { apiId: json.apiId, apiToken: json.apiToken };
}

/**
 * The URL Aircall calls for a connection, or null when the origin is not a public https address
 * (a local Weir): Aircall delivers only to a public web server.
 */
export function aircallHookUrl(hooksBaseUrl: string | null, connectionId: string): string | null {
  if (!hooksBaseUrl) return null;
  let url: URL;
  try {
    url = new URL(aircallWebhookPath(connectionId), hooksBaseUrl);
  } catch {
    return null;
  }
  const host = url.hostname.toLowerCase();
  const local =
    host === 'localhost' ||
    host.endsWith('.localhost') ||
    host.endsWith('.local') ||
    host === '0.0.0.0' ||
    host === '::1' ||
    host === '[::1]' ||
    /^127\./.test(host) ||
    /^10\./.test(host) ||
    /^192\.168\./.test(host);
  return url.protocol === 'https:' && !local ? url.toString() : null;
}

/** Aircall's failure while connecting, as a field problem for the form. */
function connectProblem(error: unknown): ValidationFailed {
  if (error instanceof AircallConnectError) {
    return new ValidationFailed(error.message, [{ path: 'apiToken', message: error.message }]);
  }
  return new ValidationFailed(COPY.unreachable, [{ path: 'apiToken', message: COPY.unreachable }]);
}

/** Creates Weir's webhook; null (with the reason as copy) when it cannot be created. */
async function webhookFor(
  credentials: AircallCredentials,
  connectionId: string,
  name: string,
  deps: AircallDeps,
): Promise<{ webhookId: string; token: string } | { error: string }> {
  const url = aircallHookUrl(deps.hooksBaseUrl, connectionId);
  if (!url) return { error: COPY.webhookNeedsPublicUrl };
  try {
    return await createAircallWebhook(credentials, { url, name: `Weir · ${name}` }, http(deps));
  } catch (error) {
    if (error instanceof AircallConnectError) return { error: COPY.webhookFailed };
    throw error;
  }
}

/** Deletes Weir's webhook in Aircall with whichever credentials still work (best effort). */
async function removeWeirWebhook(
  webhookId: string | null,
  credentials: AircallCredentials,
  old: AircallCredentials | null,
  deps: AircallDeps,
): Promise<void> {
  if (!webhookId) return;
  await deleteAircallWebhook(credentials, webhookId, http(deps)).catch(async () => {
    if (old) await deleteAircallWebhook(old, webhookId, http(deps)).catch(() => undefined);
  });
}

// ---------------------------------------------------------------------------------------------
// Views

const connectionColumns = {
  id: aircallConnections.id,
  name: aircallConnections.name,
  companyName: aircallConnections.companyName,
  status: aircallConnections.status,
  triggers: aircallConnections.triggers,
  webhookId: aircallConnections.webhookId,
  /** Whether a token is stored; the token itself is never selected for display. */
  hasToken: sql<boolean>`${aircallConnections.webhookTokenEnc} is not null`,
  lastWebhookAt: aircallConnections.lastWebhookAt,
  lastError: aircallConnections.lastError,
  actionPrefix: aircallConnections.actionPrefix,
  createdAt: aircallConnections.createdAt,
};

/** Weir's webhook, one the admin added (a token without a webhook ID), or none (D-353). */
const setupOf = (row: { webhookId: string | null; hasToken: boolean }): AircallWebhookSetup =>
  row.webhookId !== null ? 'weir' : row.hasToken ? 'manual' : 'none';

async function viewsOf(
  tx: Tx,
  workspaceId: WorkspaceId,
  id?: AircallConnectionId,
): Promise<AircallConnectionView[]> {
  const rows = await tx
    .select(connectionColumns)
    .from(aircallConnections)
    .where(
      id
        ? and(eq(aircallConnections.workspaceId, workspaceId), eq(aircallConnections.id, id))
        : eq(aircallConnections.workspaceId, workspaceId),
    )
    .orderBy(asc(aircallConnections.createdAt), asc(aircallConnections.id));
  if (rows.length === 0) return [];
  const actionRows = await tx
    .select({
      connectionId: aircallActions.connectionId,
      action: aircallActions.action,
      enabled: aircallActions.enabled,
      riskOverride: aircallActions.riskOverride,
      requireApproval: aircallActions.requireApproval,
      contractName: contracts.name,
    })
    .from(aircallActions)
    .leftJoin(contracts, eq(contracts.id, aircallActions.contractId))
    .where(eq(aircallActions.workspaceId, workspaceId));
  return rows.map((row) => ({
    id: row.id,
    name: row.name,
    companyName: row.companyName,
    status: row.status as AircallStatus,
    triggers: row.triggers.filter(isAircallEvent),
    webhook: row.hasToken,
    webhookSetup: setupOf(row),
    lastWebhookAt: row.lastWebhookAt,
    lastError: row.lastError,
    actionPrefix: row.actionPrefix,
    createdAt: row.createdAt,
    actions: AIRCALL_ACTIONS.map((action) => {
      const definition = AIRCALL_ACTION_DEFINITIONS[action];
      const stored = actionRows.find((a) => a.connectionId === row.id && a.action === action);
      const riskOverride = (stored?.riskOverride ?? null) as ContractRisk | null;
      return {
        action,
        title: definition.title,
        description: definition.description,
        enabled: stored?.enabled ?? false,
        contractName: stored?.contractName ?? null,
        risk: riskOverride ?? definition.risk,
        riskOverride,
        requireApproval: stored?.requireApproval ?? false,
      };
    }),
  }));
}

async function viewOf(
  tx: Tx,
  workspaceId: WorkspaceId,
  id: AircallConnectionId,
): Promise<AircallConnectionView> {
  const [view] = await viewsOf(tx, workspaceId, id);
  if (!view) throw new NotFound(COPY.notFound);
  return view;
}

/** The workspace's Aircall connections, oldest first. Owner or admin. */
export async function listAircallConnections(
  actor: IntegrationActor,
  workspaceId: WorkspaceId,
): Promise<AircallConnectionView[]> {
  assertAccess(actor, workspaceId);
  return withTenant(actor.tenant, (tx) => viewsOf(tx, workspaceId));
}

// ---------------------------------------------------------------------------------------------
// Connect, change, disconnect

/**
 * Connects an Aircall company: checks the API ID and token with Aircall, creates Weir's webhook
 * (when this Weir has a public https hooks address) and stores the sealed secrets. Throws
 * ValidationFailed for bad input or credentials Aircall refuses, Conflict for a name in use.
 */
export async function createAircallConnection(
  actor: IntegrationActor,
  workspaceId: WorkspaceId,
  input: CreateAircallConnectionInput,
  deps: AircallDeps,
): Promise<AircallConnectionView> {
  assertAccess(actor, workspaceId);
  const parsed = parseInput(
    createAircallConnectionSchema,
    input,
    'The Aircall connection could not be added. Fix the fields listed in errors and try again.',
  );
  const { tenant } = actor;
  const id = newId('acn');
  const credentials = { apiId: parsed.apiId, apiToken: parsed.apiToken };
  const company = await checkAircallCredentials(credentials, http(deps)).catch((error: unknown) => {
    throw connectProblem(error);
  });
  const taken = await withTenant(tenant, (tx) =>
    tx
      .select({ id: aircallConnections.id })
      .from(aircallConnections)
      .where(
        and(
          eq(aircallConnections.workspaceId, workspaceId),
          eq(aircallConnections.name, parsed.name),
        ),
      ),
  );
  if (taken.length > 0) throw new Conflict(COPY.alreadyConnected);
  // `manual`: the admin adds the webhook in Aircall once the connection (and so its address)
  // exists, then pastes its token (D-353).
  const webhook =
    parsed.webhook === 'manual'
      ? ({ manual: true } as const)
      : await webhookFor(credentials, id, parsed.name, deps);
  const credentialsEnc = await sealCredentials(deps.vault, tenant.orgId, id, credentials);
  const webhookTokenEnc =
    'token' in webhook
      ? await deps.vault.encrypt(
          { orgId: tenant.orgId, purpose: aircallWebhookTokenPurpose(id) },
          webhook.token,
        )
      : null;
  try {
    return await span('aircall_connection.create', { orgId: tenant.orgId, workspaceId }, () =>
      withTenant(tenant, async (tx) => {
        await tx.insert(aircallConnections).values({
          id,
          orgId: tenant.orgId,
          workspaceId,
          name: parsed.name,
          companyName: company.companyName,
          credentialsEnc,
          webhookId: 'webhookId' in webhook ? webhook.webhookId : null,
          webhookTokenEnc,
          triggers: parsed.triggers,
          lastError: 'error' in webhook ? webhook.error : null,
          createdBy: tenant.userId ?? null,
        });
        await append(tx, tenant, {
          workspaceId,
          type: 'integration.connected',
          actor: tenant.actor,
          subject: { kind: 'aircall_connection', id },
          summary: `Aircall company “${parsed.name}” connected`,
          payload: {
            kind: 'aircall',
            triggers: parsed.triggers,
            webhook: 'webhookId' in webhook,
            webhookSetup: 'webhookId' in webhook ? 'weir' : parsed.webhook,
          },
        });
        return viewOf(tx, workspaceId, id);
      }),
    );
  } catch (error) {
    // Nothing was stored, so the webhook Aircall now has would call a connection that does not
    // exist: take it back.
    if ('webhookId' in webhook) {
      await deleteAircallWebhook(credentials, webhook.webhookId, http(deps)).catch(() => undefined);
    }
    throw error;
  }
}

/**
 * Renames a connection, replaces its credentials (checked with Aircall; Weir's webhook is made
 * again with them), changes its events, pauses or resumes it, or creates Weir's webhook again.
 */
export async function updateAircallConnection(
  actor: IntegrationActor,
  workspaceId: WorkspaceId,
  connectionId: string,
  input: UpdateAircallConnectionInput,
  deps: AircallDeps,
): Promise<AircallConnectionView> {
  assertAccess(actor, workspaceId);
  assertConnectionId(connectionId);
  const parsed = parseInput(
    updateAircallConnectionSchema,
    input,
    'The Aircall connection could not be changed. Fix the fields listed in errors and try again.',
  );
  const { tenant } = actor;
  const [current] = await withTenant(tenant, (tx) =>
    tx
      .select({
        name: aircallConnections.name,
        credentialsEnc: aircallConnections.credentialsEnc,
        webhookId: aircallConnections.webhookId,
        hasToken: sql<boolean>`${aircallConnections.webhookTokenEnc} is not null`,
      })
      .from(aircallConnections)
      .where(
        and(
          eq(aircallConnections.id, connectionId),
          eq(aircallConnections.workspaceId, workspaceId),
        ),
      ),
  );
  if (!current) throw new NotFound(COPY.notFound);
  const manual = setupOf(current) === 'manual';
  const name = parsed.name ?? current.name;

  const changes: Partial<typeof aircallConnections.$inferInsert> = {};
  const changed: string[] = [];
  if (parsed.name !== undefined && parsed.name !== current.name) {
    changes.name = parsed.name;
    changed.push('name');
  }
  if (parsed.triggers !== undefined) {
    changes.triggers = parsed.triggers;
    changed.push('triggers');
  }
  if (parsed.status !== undefined) {
    changes.status = parsed.status;
    changed.push('status');
  }

  const replacing = parsed.apiId !== undefined && parsed.apiToken !== undefined;
  // New credentials keep a webhook the admin added: it does not depend on the API key.
  const remakeWebhook = parsed.resetWebhook === true || (replacing && !manual);
  if (replacing || remakeWebhook) {
    const old = await openAircallCredentials(
      deps.vault,
      tenant.orgId,
      connectionId,
      current.credentialsEnc,
    ).catch(() => null);
    const credentials =
      replacing && parsed.apiId && parsed.apiToken
        ? { apiId: parsed.apiId, apiToken: parsed.apiToken }
        : old;
    if (!credentials) {
      const message = COPY.unreadable(current.name);
      throw new ValidationFailed(message, [{ path: 'apiToken', message }]);
    }
    const company = await checkAircallCredentials(credentials, http(deps)).catch(
      (error: unknown) => {
        throw connectProblem(error);
      },
    );
    if (replacing) {
      changes.credentialsEnc = await sealCredentials(
        deps.vault,
        tenant.orgId,
        connectionId,
        credentials,
      );
      changes.companyName = company.companyName;
      changed.push('credentials');
      if (parsed.status === undefined) changes.status = 'active';
    }
    if (remakeWebhook) {
      await removeWeirWebhook(current.webhookId, credentials, old, deps);
      const webhook = await webhookFor(credentials, connectionId, name, deps);
      changes.webhookId = 'webhookId' in webhook ? webhook.webhookId : null;
      changes.webhookTokenEnc =
        'token' in webhook
          ? await deps.vault.encrypt(
              { orgId: tenant.orgId, purpose: aircallWebhookTokenPurpose(connectionId) },
              webhook.token,
            )
          : null;
      changes.lastError = 'error' in webhook ? webhook.error : null;
      changed.push('webhook');
    }
  }

  if (parsed.webhookToken !== undefined) {
    // A webhook the admin added in Aircall replaces Weir's, so Aircall never calls twice.
    if (current.webhookId) {
      const credentials = await openAircallCredentials(
        deps.vault,
        tenant.orgId,
        connectionId,
        current.credentialsEnc,
      ).catch(() => null);
      if (credentials) await removeWeirWebhook(current.webhookId, credentials, null, deps);
    }
    changes.webhookId = null;
    changes.webhookTokenEnc = await deps.vault.encrypt(
      { orgId: tenant.orgId, purpose: aircallWebhookTokenPurpose(connectionId) },
      parsed.webhookToken,
    );
    changes.lastError = null;
    changed.push('webhook');
  }

  return withTenant(tenant, async (tx) => {
    if (changed.length === 0) return viewOf(tx, workspaceId, connectionId);
    const [updated] = await tx
      .update(aircallConnections)
      .set(changes)
      .where(
        and(
          eq(aircallConnections.id, connectionId),
          eq(aircallConnections.workspaceId, workspaceId),
        ),
      )
      .returning({ id: aircallConnections.id });
    if (!updated) throw new NotFound(COPY.notFound);
    await append(tx, tenant, {
      workspaceId,
      type: 'integration.updated',
      actor: tenant.actor,
      subject: { kind: 'aircall_connection', id: connectionId },
      summary: `Aircall company “${name}” changed`,
      payload: {
        kind: 'aircall',
        changed,
        ...(changes.status ? { status: changes.status } : {}),
        ...(changes.triggers ? { triggers: changes.triggers } : {}),
        ...(changed.includes('webhook')
          ? {
              webhook: changes.webhookTokenEnc != null,
              webhookSetup:
                changes.webhookId != null ? 'weir' : changes.webhookTokenEnc ? 'manual' : 'none',
            }
          : {}),
      },
    });
    return viewOf(tx, workspaceId, connectionId);
  });
}

/**
 * Disconnects an Aircall company. Its events stay; the contracts of its actions are deprecated
 * (D-243), and Weir's webhook is deleted in Aircall afterwards where the credentials still work.
 */
export async function deleteAircallConnection(
  actor: IntegrationActor,
  workspaceId: WorkspaceId,
  connectionId: string,
  deps: Pick<AircallDeps, 'vault' | 'fetch' | 'baseUrl'>,
): Promise<{ webhookDeleted: boolean; manualWebhook: boolean }> {
  assertAccess(actor, workspaceId);
  assertConnectionId(connectionId);
  const { tenant } = actor;
  const removed = await withTenant(tenant, async (tx) => {
    const [found] = await tx
      .select({ id: aircallConnections.id })
      .from(aircallConnections)
      .where(
        and(
          eq(aircallConnections.id, connectionId),
          eq(aircallConnections.workspaceId, workspaceId),
        ),
      )
      .for('update');
    if (!found) throw new NotFound(COPY.notFound);
    const actions = await deprecateAircallActionContracts(tx, tenant, workspaceId, connectionId);
    const [row] = await tx
      .delete(aircallConnections)
      .where(eq(aircallConnections.id, connectionId))
      .returning({
        name: aircallConnections.name,
        credentialsEnc: aircallConnections.credentialsEnc,
        webhookId: aircallConnections.webhookId,
        hasToken: sql<boolean>`${aircallConnections.webhookTokenEnc} is not null`,
      });
    if (!row) throw new NotFound(COPY.notFound);
    await append(tx, tenant, {
      workspaceId,
      type: 'integration.disconnected',
      actor: tenant.actor,
      subject: { kind: 'aircall_connection', id: connectionId },
      summary: `Aircall company “${row.name}” disconnected`,
      payload: { kind: 'aircall', ...(actions > 0 ? { actions } : {}) },
    });
    return row;
  });
  // A webhook the admin added is theirs to delete in Aircall.
  const manualWebhook = setupOf(removed) === 'manual';
  if (!removed.webhookId) return { webhookDeleted: false, manualWebhook };
  try {
    const credentials = await openAircallCredentials(
      deps.vault,
      tenant.orgId,
      connectionId,
      removed.credentialsEnc,
    );
    await deleteAircallWebhook(credentials, removed.webhookId, http(deps));
    return { webhookDeleted: true, manualWebhook };
  } catch {
    // Aircall keeps calling a connection that no longer exists, gets 404, and turns the webhook
    // off after its retries (Aircall's documented behaviour).
    return { webhookDeleted: false, manualWebhook };
  }
}

// ---------------------------------------------------------------------------------------------
// Actions (connector contracts, as D-243)

/** The first of `aircall`, `aircall_2`, … that no other connection of the workspace uses. */
async function freePrefix(tx: Tx, workspaceId: WorkspaceId): Promise<string> {
  // One query at a time: a transaction's client runs one statement at once.
  const aircall = await tx
    .select({ prefix: aircallConnections.actionPrefix })
    .from(aircallConnections)
    .where(
      and(
        eq(aircallConnections.workspaceId, workspaceId),
        isNotNull(aircallConnections.actionPrefix),
      ),
    );
  const hubspot = await tx
    .select({ prefix: hubspotConnections.actionPrefix })
    .from(hubspotConnections)
    .where(
      and(
        eq(hubspotConnections.workspaceId, workspaceId),
        isNotNull(hubspotConnections.actionPrefix),
      ),
    );
  const mcp = await tx
    .select({ prefix: mcpConnections.prefix })
    .from(mcpConnections)
    .where(eq(mcpConnections.workspaceId, workspaceId));
  const taken = new Set([...aircall, ...hubspot, ...mcp].map((r) => r.prefix));
  for (let n = 1; n < 100; n += 1) {
    const prefix = n === 1 ? AIRCALL_ACTION_PREFIX : `${AIRCALL_ACTION_PREFIX}_${n}`;
    if (!taken.has(prefix)) return prefix;
  }
  throw new Conflict(COPY.prefixTaken(AIRCALL_ACTION_PREFIX));
}

/** Creates the action's contract, or takes back one a deleted connection left (D-171). */
async function contractFor(
  tx: Tx,
  tenant: TenantCtx,
  workspaceId: WorkspaceId,
  connectionId: AircallConnectionId,
  action: AircallActionName,
  name: string,
  settings: { risk: ContractRisk; requireApproval: boolean; existing: ContractId | null },
): Promise<ContractId> {
  const definition = AIRCALL_ACTION_DEFINITIONS[action];
  let contractId = settings.existing;
  if (!contractId) {
    const [taken] = await tx
      .select({ id: contracts.id, status: contracts.status })
      .from(contracts)
      .where(and(eq(contracts.workspaceId, workspaceId), eq(contracts.name, name)));
    if (taken) {
      if (!(await isOrphanConnectorContract(tx, workspaceId, taken))) {
        throw new Conflict(COPY.contractTaken(name));
      }
      contractId = taken.id;
    }
  }
  if (contractId) {
    await tx.update(contracts).set({ status: 'active' }).where(eq(contracts.id, contractId));
    await append(tx, tenant, {
      workspaceId,
      type: 'contract.reactivated',
      actor: tenant.actor,
      subject: { kind: 'contract', id: contractId },
      summary: `${name} reactivated`,
      payload: { connector: connectionId, action },
    });
    await syncContractVersion(tx, tenant, workspaceId, contractId, {
      title: definition.title,
      description: definition.description,
      fields: definition.fields,
      note: 'The Aircall action’s fields changed in Weir.',
    });
    return contractId;
  }
  const id = newId('ctr');
  const { jsonSchema, schemaHash } = buildSchema(name, definition.fields);
  const approvalPolicy = approvalPolicyOf(settings.requireApproval);
  await tx.insert(contracts).values({
    id,
    orgId: tenant.orgId,
    workspaceId,
    name,
    currentVersion: 1,
    risk: settings.risk,
    approvalPolicy,
    createdBy: tenant.userId ?? null,
  });
  await tx.insert(contractVersions).values({
    contractId: id,
    version: 1,
    orgId: tenant.orgId,
    workspaceId,
    title: contractTitle(definition.title),
    description: definition.description.slice(0, 1000),
    fields: definition.fields,
    jsonSchema: jsonSchema as unknown as Record<string, unknown>,
    schemaHash,
    note: CONTRACT_COPY.firstVersionNote,
    publishedBy: tenant.userId ?? null,
  });
  await append(tx, tenant, {
    workspaceId,
    type: 'contract.published',
    actor: tenant.actor,
    subject: { kind: 'contract', id },
    summary: `${name} v1 created`,
    payload: {
      version: 1,
      schemaHash,
      fields: definition.fields.map((f) => f.name),
      risk: settings.risk,
      approvalPolicy,
      connector: connectionId,
      action,
    },
  });
  return id;
}

/**
 * Changes one action of a connection: turn it on (creates or reactivates its connector contract),
 * off (deprecates it), override its risk tier, or require approval for agents' calls. The first
 * action turned on gives the connection its contract prefix. Owner or admin.
 */
export async function updateAircallAction(
  actor: IntegrationActor,
  workspaceId: WorkspaceId,
  connectionId: string,
  action: string,
  input: UpdateAircallActionInput,
): Promise<AircallConnectionView> {
  assertAccess(actor, workspaceId);
  assertConnectionId(connectionId);
  if (!isAircallAction(action)) throw new NotFound(COPY.actionNotFound);
  const parsed = parseInput(updateAircallActionSchema, input, 'The change is not valid.');
  const { tenant } = actor;
  const definition = AIRCALL_ACTION_DEFINITIONS[action];
  return span('aircall_action.update', { orgId: tenant.orgId, workspaceId }, () =>
    withTenant(tenant, async (tx) => {
      const [connection] = await tx
        .select({ id: aircallConnections.id, actionPrefix: aircallConnections.actionPrefix })
        .from(aircallConnections)
        .where(
          and(
            eq(aircallConnections.id, connectionId),
            eq(aircallConnections.workspaceId, workspaceId),
          ),
        )
        .for('update');
      if (!connection) throw new NotFound(COPY.notFound);
      const [current] = await tx
        .select()
        .from(aircallActions)
        .where(
          and(eq(aircallActions.connectionId, connectionId), eq(aircallActions.action, action)),
        )
        .for('update');
      const wasEnabled = current?.enabled ?? false;
      const enabled = parsed.enabled ?? wasEnabled;
      const riskOverride =
        parsed.riskOverride === undefined ? (current?.riskOverride ?? null) : parsed.riskOverride;
      const risk: ContractRisk = riskOverride ?? definition.risk;
      const requireApproval = parsed.requireApproval ?? current?.requireApproval ?? false;
      let contractId = current?.contractId ?? null;

      let prefix = connection.actionPrefix;
      if (enabled && !prefix) {
        prefix = await freePrefix(tx, workspaceId);
        await tx
          .update(aircallConnections)
          .set({ actionPrefix: prefix })
          .where(eq(aircallConnections.id, connectionId));
      }
      const name = prefix ? aircallActionContractName(prefix, action) : null;

      if (enabled && !wasEnabled && name) {
        contractId = await contractFor(tx, tenant, workspaceId, connectionId, action, name, {
          risk,
          requireApproval,
          existing: contractId,
        });
      } else if (!enabled && wasEnabled && contractId) {
        await tx
          .update(contracts)
          .set({ status: 'deprecated' })
          .where(eq(contracts.id, contractId));
        await append(tx, tenant, {
          workspaceId,
          type: 'contract.deprecated',
          actor: tenant.actor,
          subject: { kind: 'contract', id: contractId },
          summary: `${name ?? action} deprecated`,
          payload: { connector: connectionId, action },
        });
      }
      if (contractId) {
        await tx
          .update(contracts)
          .set({ risk, approvalPolicy: approvalPolicyOf(requireApproval) })
          .where(eq(contracts.id, contractId));
      }
      if (current) {
        await tx
          .update(aircallActions)
          .set({ enabled, contractId, riskOverride, requireApproval })
          .where(
            and(eq(aircallActions.connectionId, connectionId), eq(aircallActions.action, action)),
          );
      } else {
        await tx.insert(aircallActions).values({
          connectionId,
          action,
          orgId: tenant.orgId,
          workspaceId,
          enabled,
          contractId,
          riskOverride,
          requireApproval,
        });
      }
      await append(tx, tenant, {
        workspaceId,
        type: 'integration.updated',
        actor: tenant.actor,
        subject: { kind: 'aircall_connection', id: connectionId },
        summary: `Aircall action ${name ?? action} ${
          enabled === wasEnabled ? 'changed' : enabled ? 'turned on' : 'turned off'
        }`,
        payload: {
          kind: 'aircall',
          action,
          enabled,
          risk,
          riskOverridden: riskOverride !== null,
          requireApproval,
          ...(prefix !== connection.actionPrefix ? { prefix } : {}),
          ...(contractId ? { contractId } : {}),
        },
      });
      return viewOf(tx, workspaceId, connectionId);
    }),
  );
}

/** Deprecates the contracts of a connection's actions that are on (before it is deleted). */
async function deprecateAircallActionContracts(
  tx: Tx,
  tenant: TenantCtx,
  workspaceId: WorkspaceId,
  connectionId: AircallConnectionId,
): Promise<number> {
  const enabled = await tx
    .select({
      contractId: aircallActions.contractId,
      action: aircallActions.action,
      name: contracts.name,
    })
    .from(aircallActions)
    .innerJoin(contracts, eq(contracts.id, aircallActions.contractId))
    .where(and(eq(aircallActions.connectionId, connectionId), eq(aircallActions.enabled, true)));
  for (const row of enabled) {
    if (!row.contractId) continue;
    await tx
      .update(contracts)
      .set({ status: 'deprecated' })
      .where(eq(contracts.id, row.contractId));
    await append(tx, tenant, {
      workspaceId,
      type: 'contract.deprecated',
      actor: tenant.actor,
      subject: { kind: 'contract', id: row.contractId },
      summary: `${row.name} deprecated`,
      payload: { connector: connectionId, action: row.action, connectionDeleted: true },
    });
  }
  return enabled.length;
}

// ---------------------------------------------------------------------------------------------
// Webhook calls

export interface AircallWebhookInput {
  connectionId: string;
  /** The exact body (≤ AIRCALL_LIMITS.webhookBodyMaxBytes, enforced by the api). */
  rawBody: Uint8Array;
  now: Date;
  vault: Vault;
}

export type AircallWebhookResult =
  /** No such connection, or one without a webhook: one answer, so IDs cannot be probed. */
  | { kind: 'not_found' }
  | { kind: 'unauthorized'; reason: 'missing' | 'mismatch' | 'unreadable' }
  | { kind: 'invalid' }
  /** The gateway's rate limit: Aircall retries a failed call. */
  | { kind: 'rate_limited' }
  /**
   * Handled. `event` is the Weir event published (or recognised as already published); null when
   * the call publishes nothing (paused, turned off, an event Weir does not read, or refused).
   */
  | { kind: 'ok'; event: AircallEventName | null; eventId: string | null; duplicate: boolean };

export interface AircallWebhookDeps {
  clock: { now(): Date };
  /** Gateway overrides (tests). */
  gateway?: Partial<GatewayDeps>;
}

function jsonOf(raw: Uint8Array): unknown {
  try {
    return JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(raw));
  } catch {
    return undefined;
  }
}

/**
 * Handles one call of Weir's Aircall webhook: finds the connection, checks the payload's token
 * against the sealed one in constant time, and publishes the Weir event it maps to. Throws only for
 * transient failures (the api answers 5xx and Aircall retries).
 */
export async function receiveAircallWebhook(
  input: AircallWebhookInput,
  deps: AircallWebhookDeps,
): Promise<AircallWebhookResult> {
  const target = await aircallWebhookTenant(input.connectionId);
  if (!target) return { kind: 'not_found' };
  const json = jsonOf(input.rawBody);
  const presented = (json as { token?: unknown } | null | undefined)?.token;
  if (typeof presented !== 'string' || presented.length === 0) {
    return { kind: 'unauthorized', reason: 'missing' };
  }
  const base: TenantCtx = {
    orgId: target.orgId,
    workspaceIds: [target.workspaceId],
    actor: { kind: 'integration', id: target.connectionId, label: 'Aircall' },
  };
  const [row] = await withTenant(base, (tx) =>
    tx
      .select({
        name: aircallConnections.name,
        status: aircallConnections.status,
        triggers: aircallConnections.triggers,
        webhookTokenEnc: aircallConnections.webhookTokenEnc,
      })
      .from(aircallConnections)
      .where(eq(aircallConnections.id, target.connectionId)),
  );
  if (!row?.webhookTokenEnc) return { kind: 'not_found' };
  let expected: string;
  try {
    expected = await input.vault.decrypt(
      { orgId: target.orgId, purpose: aircallWebhookTokenPurpose(target.connectionId) },
      row.webhookTokenEnc,
    );
  } catch {
    return { kind: 'unauthorized', reason: 'unreadable' };
  }
  if (!verifyAircallWebhookToken(expected, presented)) {
    return { kind: 'unauthorized', reason: 'mismatch' };
  }
  const envelope = aircallWebhookEnvelopeSchema.safeParse(json);
  if (!envelope.success) return { kind: 'invalid' };

  await withTenant(base, (tx) =>
    tx
      .update(aircallConnections)
      .set({ lastWebhookAt: input.now.toISOString() })
      .where(eq(aircallConnections.id, target.connectionId)),
  );
  const none = { kind: 'ok', event: null, eventId: null, duplicate: false } as const;
  if (row.status !== 'active') return none;
  const publication = aircallPublicationOf(envelope.data, row.triggers.filter(isAircallEvent));
  if (!publication) return none;

  return span(
    'aircall.webhook',
    {
      orgId: target.orgId,
      workspaceId: target.workspaceId,
      'weir.aircall_connection_id': target.connectionId,
    },
    async () => {
      const source = {
        kind: 'channel',
        id: target.connectionId,
        label: `Aircall · ${row.name}`.slice(0, 200),
      } as const;
      const basis = {
        kind: 'channel',
        conversationId: publication.conversationId,
        clientMessageId: publication.clientMessageId,
      } as const;
      const key = resolveIdempotencyKey({ source, basis, explicitKey: undefined, replay: false });
      if (key) {
        const [first] = await withTenant(base, (tx) =>
          tx
            .select({ id: events.id })
            .from(events)
            .where(
              and(
                eq(events.workspaceId, target.workspaceId),
                eq(events.status, 'accepted'),
                eq(events.idempotencyKey, key),
              ),
            )
            .limit(1),
        );
        if (first) {
          return { kind: 'ok', event: publication.name, eventId: first.id, duplicate: true };
        }
      }
      try {
        const result = await publish(
          { ...base, actor: { kind: 'integration', id: target.connectionId, label: row.name } },
          {
            workspaceId: target.workspaceId,
            name: publication.name,
            data: publication.data as unknown as Record<string, unknown>,
            source,
            principal: {
              kind: 'integration',
              integration: 'aircall',
              connectionId: target.connectionId,
              workspaceId: target.workspaceId,
            },
            idempotencyBasis: basis,
          },
          { ...deps.gateway, clock: deps.clock },
        );
        if (result.accepted) {
          return {
            kind: 'ok',
            event: publication.name,
            eventId: result.event.id,
            duplicate: false,
          };
        }
        if (result.duplicateOf) {
          return {
            kind: 'ok',
            event: publication.name,
            eventId: result.duplicateOf,
            duplicate: true,
          };
        }
        const failed = result.checks.find((c) => c.ok === false);
        if (failed?.k === 'Rate limit') return { kind: 'rate_limited' };
        // Blocked by a check: recorded as a blocked event; Aircall should not retry.
        return { kind: 'ok', event: null, eventId: result.event.id, duplicate: false };
      } catch (error) {
        if (error instanceof WeirError && error.httpStatus < 500) return none;
        throw error;
      }
    },
  );
}
