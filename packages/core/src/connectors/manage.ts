// MCP connections (T7.10, outbound MCP connectors): connect a workspace to another system's MCP
// server, test it (initialize + tools/list), enable individual tools as connector contracts
// (golden rule 5: agents and flows only ever call a tool through its contract), and grant a
// connection's read-only tools to an agent in one go.
//
// Managing connections needs Owner or Admin (`api_keys:manage`, like HTTP connections); granting
// tools to an agent needs `contracts:write`. Every change writes its ledger entry in the same
// transaction (golden rule 3). Credentials are sealed by the vault before they reach the database
// and never returned or logged; the server's own words never reach the ledger or the console.

import { authorize, type Permission } from '@weir/auth/authz';
import {
  type AgentId,
  agentContracts,
  agents,
  aircallActions,
  type ContractId,
  contracts,
  contractVersions,
  hubspotActions,
  isId,
  mcpSyncTargets as listMcpSyncTargets,
  type McpConnectionId,
  mcpConnections,
  mcpTools,
  newId,
  type OrgId,
  schema,
  stripeActions,
  type TenantCtx,
  type Tx,
  type WorkspaceId,
  withTenant,
} from '@weir/db';
import { contractSchemaHash, contractValidator } from '@weir/gateway';
import { append } from '@weir/ledger';
import {
  checkMcpUrl,
  connectorContractName,
  contractFieldsFromInputSchema,
  createMcpTransport,
  isMcpError,
  listMcpTools,
  type McpAuth,
  type McpToolDefinition,
  type McpTransport,
  mcpAllowPrivateFromEnv,
  riskFromAnnotations,
  stableJson,
} from '@weir/mcp-client';
import {
  CONTRACT_APPROVAL_NONE,
  CONTRACT_APPROVAL_PERSON,
  CONTRACT_COPY,
  Conflict,
  type ContractField,
  type ContractRisk,
  type CreateMcpConnectionInput,
  contractJsonSchema,
  createMcpConnectionSchema,
  MCP_CONNECTION_COPY,
  type McpConnectionView,
  type McpCredentials,
  type McpSyncTrigger,
  type McpTestResult,
  NotFound,
  type UpdateMcpConnectionInput,
  type UpdateMcpToolInput,
  updateMcpConnectionSchema,
  updateMcpToolSchema,
  ValidationFailed,
} from '@weir/schemas';
import { span } from '@weir/telemetry';
import type { Vault } from '@weir/vault';
import { and, eq, inArray, isNull, sql } from 'drizzle-orm';
import { recordAgentVersion } from '../agents/versions';
import { parseInput } from '../flows/access';
import { openMcpCredentials, sealMcpCredentials } from './credentials';
import { connectionAuth, mcpAuthOfPlain } from './oauth-store';
import { contractInputSchema, loadConnectionView } from './query';

export { openMcpCredentials } from './credentials';

/** Who manages connections: their tenant context and the role read from their membership. */
export interface McpConnectionActor {
  tenant: TenantCtx;
  role: string;
}

export interface McpConnectionDeps {
  /** Seals and opens the credentials (SEC-03). */
  vault: Vault;
  /** WEIR_MCP_ALLOW_PRIVATE (development only); default read from the environment. */
  allowPrivate?: boolean;
  /** How the test reaches the server; default the SSRF-guarded transport. */
  transport?: McpTransport;
  /** Longest a test may take; default 20 s. */
  testTimeoutMs?: number;
}

const TEST_TIMEOUT_MS = 20_000;

function assertAccess(actor: McpConnectionActor, workspaceId: WorkspaceId, permission: Permission) {
  authorize(actor, permission);
  if (!actor.tenant.workspaceIds.includes(workspaceId)) throw new NotFound('Workspace not found.');
}

function assertConnectionId(id: string): asserts id is McpConnectionId {
  if (!isId('mcp', id)) throw new NotFound(MCP_CONNECTION_COPY.notFound);
}

const allowPrivateOf = (deps: McpConnectionDeps) => deps.allowPrivate ?? mcpAllowPrivateFromEnv();

function urlProblem(path: string, url: string, deps: McpConnectionDeps): void {
  const problem = checkMcpUrl(url, { allowPrivate: allowPrivateOf(deps) });
  if (problem) throw new ValidationFailed(problem.message, [{ path, message: problem.message }]);
}

/**
 * The MCP client's view of stored credentials. OAuth (sign in) gets the stored access token only;
 * syncs and the engine use a token source that refreshes it (D-301).
 */
export function mcpAuthOf(credentials: McpCredentials): McpAuth {
  return mcpAuthOfPlain(credentials);
}

function seal(
  deps: McpConnectionDeps,
  tenant: TenantCtx,
  id: McpConnectionId,
  credentials: McpCredentials,
): Promise<string> {
  return sealMcpCredentials(deps.vault, tenant, id, credentials);
}

async function viewOrThrow(tx: Tx, workspaceId: WorkspaceId, id: McpConnectionId) {
  const view = await loadConnectionView(tx, workspaceId, id);
  if (!view) throw new NotFound(MCP_CONNECTION_COPY.notFound);
  return view;
}

async function lockConnection(tx: Tx, workspaceId: WorkspaceId, id: McpConnectionId) {
  const [row] = await tx
    .select()
    .from(mcpConnections)
    .where(and(eq(mcpConnections.id, id), eq(mcpConnections.workspaceId, workspaceId)))
    .for('update');
  if (!row) throw new NotFound(MCP_CONNECTION_COPY.notFound);
  return row;
}

const hostOf = (url: string) => new URL(url).host;

/**
 * Adds a remote MCP server to `workspaceId` (untested until `testMcpConnection`). Throws
 * Forbidden unless owner or admin, ValidationFailed for a bad input or a URL the SSRF guard
 * refuses, and Conflict for a prefix already in use.
 */
export async function createMcpConnection(
  actor: McpConnectionActor,
  workspaceId: WorkspaceId,
  input: CreateMcpConnectionInput,
  deps: McpConnectionDeps,
): Promise<McpConnectionView> {
  assertAccess(actor, workspaceId, 'api_keys:manage');
  const parsed = parseInput(
    createMcpConnectionSchema,
    input,
    'The connection could not be added. Fix the fields listed in errors and try again.',
  );
  urlProblem('url', parsed.url, deps);
  if (parsed.auth.kind === 'oauth_client_credentials') {
    urlProblem('auth.tokenUrl', parsed.auth.tokenUrl, deps);
  }
  const url = new URL(parsed.url).toString();
  const { tenant } = actor;
  const id = newId('mcp');
  const configEnc = await seal(deps, tenant, id, parsed.auth);
  return span('mcp_connection.create', { orgId: tenant.orgId, workspaceId }, () =>
    withTenant(tenant, async (tx) => {
      const [taken] = await tx
        .select({ id: mcpConnections.id })
        .from(mcpConnections)
        .where(
          and(
            eq(mcpConnections.workspaceId, workspaceId),
            eq(mcpConnections.prefix, parsed.prefix),
          ),
        );
      if (taken) throw new Conflict(MCP_CONNECTION_COPY.prefixTaken);
      await tx.insert(mcpConnections).values({
        id,
        orgId: tenant.orgId,
        workspaceId,
        name: parsed.name,
        prefix: parsed.prefix,
        url,
        authKind: parsed.auth.kind,
        configEnc,
        createdBy: tenant.userId ?? null,
      });
      await append(tx, tenant, {
        workspaceId,
        type: 'connection.created',
        actor: tenant.actor,
        subject: { kind: 'mcp_connection', id },
        summary: `MCP connection “${parsed.name}” added`,
        payload: {
          kind: 'mcp',
          name: parsed.name,
          prefix: parsed.prefix,
          host: hostOf(url),
          authKind: parsed.auth.kind,
        },
      });
      return viewOrThrow(tx, workspaceId, id);
    }),
  );
}

/** Renames a connection and/or replaces its credentials (same kind or another). */
export async function updateMcpConnection(
  actor: McpConnectionActor,
  workspaceId: WorkspaceId,
  connectionId: string,
  input: UpdateMcpConnectionInput,
  deps: McpConnectionDeps,
): Promise<McpConnectionView> {
  assertAccess(actor, workspaceId, 'api_keys:manage');
  assertConnectionId(connectionId);
  const parsed = parseInput(updateMcpConnectionSchema, input, 'The connection is not valid.');
  if (parsed.auth?.kind === 'oauth_client_credentials') {
    urlProblem('auth.tokenUrl', parsed.auth.tokenUrl, deps);
  }
  const { tenant } = actor;
  const configEnc = parsed.auth ? await seal(deps, tenant, connectionId, parsed.auth) : undefined;
  return withTenant(tenant, async (tx) => {
    const row = await lockConnection(tx, workspaceId, connectionId);
    if (parsed.auth && parsed.auth.kind !== row.authKind) {
      throw new ValidationFailed('Add a new connection to use another kind of authentication.', [
        { path: 'auth.kind', message: 'The authentication kind of a connection is fixed.' },
      ]);
    }
    await tx
      .update(mcpConnections)
      .set({
        ...(parsed.name ? { name: parsed.name } : {}),
        ...(configEnc ? { configEnc, status: 'untested' as const, lastError: null } : {}),
        // New client details for OAuth (sign in) need a new sign-in (D-300).
        ...(configEnc && parsed.auth?.kind === 'oauth_authorization_code'
          ? { signedInAt: null }
          : {}),
      })
      .where(eq(mcpConnections.id, connectionId));
    await append(tx, tenant, {
      workspaceId,
      type: 'connection.updated',
      actor: tenant.actor,
      subject: { kind: 'mcp_connection', id: connectionId },
      summary: `MCP connection “${parsed.name ?? row.name}” updated`,
      payload: { renamed: parsed.name !== undefined, credentialsReplaced: configEnc !== undefined },
    });
    return viewOrThrow(tx, workspaceId, connectionId);
  });
}

/** The contract fields of a tool's arguments without the locked ones (D-225), or null. */
function fieldsOrNull(
  tool: Pick<McpToolDefinition, 'inputSchema'>,
  policy: unknown,
): ContractField[] | null {
  const mapped = contractFieldsFromInputSchema(
    contractInputSchema({ inputSchema: tool.inputSchema, policy }),
  );
  return mapped.ok ? mapped.fields : null;
}

/** Fields (and nested fields) by name, so the order a schema listed them in does not matter. */
function fieldsByName(value: unknown): unknown {
  if (Array.isArray(value)) {
    const items = value.map(fieldsByName);
    const named = items.every(
      (item) =>
        typeof item === 'object' && item !== null && typeof Reflect.get(item, 'name') === 'string',
    );
    return named
      ? items.sort((x, y) =>
          String(Reflect.get(x as object, 'name')).localeCompare(
            String(Reflect.get(y as object, 'name')),
          ),
        )
      : items;
  }
  if (typeof value === 'object' && value !== null) {
    return Object.fromEntries(Object.entries(value).map(([k, v]) => [k, fieldsByName(v)]));
  }
  return value;
}

/**
 * Whether two field lists describe the same contract. A tool's input schema read back from jsonb
 * lists its properties (and every object's keys) in another order than the server sent, so the
 * fields are compared by name with keys sorted, never as plain JSON text.
 */
export const sameFields = (a: unknown, b: unknown) =>
  stableJson(fieldsByName(a)) === stableJson(fieldsByName(b));

export function buildSchema(name: string, fields: ContractField[]) {
  const jsonSchema = contractJsonSchema(name, fields);
  const schemaHash = contractSchemaHash(jsonSchema);
  contractValidator(schemaHash, jsonSchema);
  return { jsonSchema, schemaHash };
}

export const contractTitle = (title: string) => {
  const trimmed = title.trim().slice(0, 120);
  return trimmed.length >= 3 ? trimmed : `${trimmed} tool`.slice(0, 120);
};

/**
 * Publishes the next contract version when the tool's arguments changed on the server (or, for a
 * HubSpot action, D-243, in Weir's catalogue: `note` says so).
 */
export async function syncContractVersion(
  tx: Tx,
  tenant: TenantCtx,
  workspaceId: WorkspaceId,
  contractId: ContractId,
  tool: { title: string; description: string; fields: ContractField[]; note?: string },
): Promise<void> {
  const [current] = await tx
    .select({
      name: contracts.name,
      version: contracts.currentVersion,
      fields: contractVersions.fields,
    })
    .from(contracts)
    .innerJoin(
      contractVersions,
      and(
        eq(contractVersions.contractId, contracts.id),
        eq(contractVersions.version, contracts.currentVersion),
      ),
    )
    .where(eq(contracts.id, contractId))
    .for('update', { of: contracts });
  if (!current || sameFields(current.fields, tool.fields)) return;
  const version = current.version + 1;
  const { jsonSchema, schemaHash } = buildSchema(current.name, tool.fields);
  const note = tool.note ?? 'The tool’s arguments changed on the MCP server.';
  await tx.insert(contractVersions).values({
    contractId,
    version,
    orgId: tenant.orgId,
    workspaceId,
    title: contractTitle(tool.title),
    description: tool.description.slice(0, 1000),
    fields: tool.fields,
    jsonSchema: jsonSchema as unknown as Record<string, unknown>,
    schemaHash,
    note,
    publishedBy: tenant.userId ?? null,
  });
  await tx.update(contracts).set({ currentVersion: version }).where(eq(contracts.id, contractId));
  await append(tx, tenant, {
    workspaceId,
    type: 'contract.published',
    actor: tenant.actor,
    subject: { kind: 'contract', id: contractId },
    summary: `${current.name} v${version} published`,
    payload: { version, schemaHash, fields: tool.fields.map((f) => f.name), note },
  });
}

/** How a sync was started, and who it acts as: the person for "Sync now", the system otherwise. */
type SyncTrigger = McpSyncTrigger;

/** A sync's outcome: the connection was deleted, skipped (not connected), or synced. */
type SyncOutcome =
  | { kind: 'gone' }
  | { kind: 'skipped' }
  | { kind: 'synced'; result: McpTestResult; changed: boolean };

/** The tool row values a server's definition gives. */
function toolValues(tool: McpToolDefinition) {
  return {
    title: (tool.title ?? tool.annotations?.title ?? tool.name).trim().slice(0, 200) || tool.name,
    description: (tool.description ?? '').trim().slice(0, 2000),
    inputSchema: tool.inputSchema,
    outputSchema: tool.outputSchema ?? null,
    annotations: { ...(tool.annotations ?? {}) } as Record<string, unknown>,
    available: true,
  };
}

/** Whether a stored tool already says what the server lists now. */
function sameTool(
  known: typeof mcpTools.$inferSelect,
  values: ReturnType<typeof toolValues>,
): boolean {
  return (
    known.available &&
    known.title === values.title &&
    known.description === values.description &&
    stableJson(known.inputSchema) === stableJson(values.inputSchema) &&
    stableJson(known.outputSchema ?? null) === stableJson(values.outputSchema) &&
    stableJson(known.annotations ?? {}) === stableJson(values.annotations)
  );
}

/**
 * Syncs a connection's tools: initialize + tools/list, then new tools are added disabled, missing
 * ones marked "No longer listed", changed arguments of an enabled tool published as its next
 * contract version and its risk follows the annotations (D-172). `connection.updated` is written
 * only when something changed (D-302). An automatic sync that could not reach the server leaves
 * the connection as it was; the next one tries again.
 */
async function syncConnection(
  tenant: TenantCtx,
  workspaceId: WorkspaceId,
  connectionId: McpConnectionId,
  deps: McpConnectionDeps,
  trigger: SyncTrigger,
): Promise<SyncOutcome> {
  const [row] = await withTenant(tenant, (tx) =>
    tx
      .select()
      .from(mcpConnections)
      .where(and(eq(mcpConnections.id, connectionId), eq(mcpConnections.workspaceId, workspaceId))),
  );
  if (!row) return { kind: 'gone' };
  if (trigger !== 'manual' && row.status !== 'connected') return { kind: 'skipped' };
  const credentials = await openMcpCredentials(deps.vault, tenant, row.id, row.configEnc);
  const allowPrivate = allowPrivateOf(deps);
  const transport = deps.transport ?? createMcpTransport({ allowPrivate });

  let listed: Awaited<ReturnType<typeof listMcpTools>> | null = null;
  let failure: { message: string; code: string; retryable: boolean } | null = null;
  if (credentials.kind === 'oauth_authorization_code' && !credentials.grant) {
    failure = { message: MCP_CONNECTION_COPY.signInNeeded, code: 'auth', retryable: false };
  } else {
    try {
      listed = await span(
        'mcp_connection.test',
        {
          orgId: tenant.orgId,
          workspaceId,
          'weir.mcp_connection.id': row.id,
          'weir.mcp_sync.trigger': trigger,
        },
        () =>
          listMcpTools(
            {
              url: row.url,
              auth: connectionAuth(credentials, {
                tenant,
                workspaceId,
                connectionId: row.id,
                vault: deps.vault,
                transport,
                allowPrivate,
              }),
            },
            // A cached OAuth token is reused only by this connection with these credentials.
            { transport, tokenScope: row.id },
            AbortSignal.timeout(deps.testTimeoutMs ?? TEST_TIMEOUT_MS),
          ),
      );
    } catch (error) {
      if (!isMcpError(error)) {
        if (error instanceof Error && error.name === 'TimeoutError') {
          failure = {
            message: 'The MCP server did not answer in time.',
            code: 'timeout',
            retryable: true,
          };
        } else throw error;
      } else {
        failure = {
          message: error.message.slice(0, 300),
          code: error.code,
          retryable: error.retryable,
        };
      }
    }
  }
  const syncedAt = new Date().toISOString();
  const synced = trigger === 'manual' ? 'tested' : 'synced';

  return withTenant(tenant, async (tx) => {
    const [locked] = await tx
      .select()
      .from(mcpConnections)
      .where(and(eq(mcpConnections.id, row.id), eq(mcpConnections.workspaceId, workspaceId)))
      .for('update');
    if (!locked) return { kind: 'gone' };
    if (!listed || failure) {
      const message = failure?.message ?? 'The test failed.';
      if (trigger !== 'manual' && failure?.retryable) {
        // Not reachable this time: nothing changes until the next sync (D-302).
        return {
          kind: 'synced',
          changed: false,
          result: { ok: false, message, connection: await viewOrThrow(tx, workspaceId, row.id) },
        };
      }
      const changed = locked.status !== 'failed' || locked.lastError !== message;
      await tx
        .update(mcpConnections)
        .set({ status: 'failed', lastTestedAt: syncedAt, lastError: message })
        .where(eq(mcpConnections.id, row.id));
      if (changed) {
        await append(tx, tenant, {
          workspaceId,
          type: 'connection.updated',
          actor: tenant.actor,
          subject: { kind: 'mcp_connection', id: row.id },
          summary: `MCP connection “${row.name}” ${trigger === 'manual' ? 'test' : 'sync'} failed`,
          payload: { tested: true, ok: false, code: failure?.code ?? 'unknown', trigger },
        });
      }
      return {
        kind: 'synced',
        changed,
        result: { ok: false, message, connection: await viewOrThrow(tx, workspaceId, row.id) },
      };
    }
    const server = {
      serverName: listed.server.name || null,
      serverVersion: listed.server.version || null,
      protocolVersion: listed.server.protocolVersion,
    };
    let changed =
      locked.status !== 'connected' ||
      locked.lastError !== null ||
      locked.serverName !== server.serverName ||
      locked.serverVersion !== server.serverVersion ||
      locked.protocolVersion !== server.protocolVersion;
    await tx
      .update(mcpConnections)
      .set({ status: 'connected', ...server, lastTestedAt: syncedAt, lastError: null })
      .where(eq(mcpConnections.id, row.id));
    const existing = await tx
      .select()
      .from(mcpTools)
      .where(eq(mcpTools.connectionId, row.id))
      .for('update');
    const byName = new Map(existing.map((t) => [t.name, t]));
    const seen = new Set<string>();
    let added = 0;
    let updated = 0;
    for (const tool of listed.tools) {
      if (seen.has(tool.name)) continue;
      seen.add(tool.name);
      const values = toolValues(tool);
      const known = byName.get(tool.name);
      if (!known) {
        await tx.insert(mcpTools).values({
          connectionId: row.id,
          name: tool.name,
          orgId: tenant.orgId,
          workspaceId,
          ...values,
        });
        added += 1;
        continue;
      }
      if (!sameTool(known, values)) {
        await tx
          .update(mcpTools)
          .set(values)
          .where(and(eq(mcpTools.connectionId, row.id), eq(mcpTools.name, tool.name)));
        updated += 1;
      }
      const fields = fieldsOrNull(tool, known.policy);
      if (known.enabled && known.contractId && fields) {
        await syncContractVersion(tx, tenant, workspaceId, known.contractId, {
          title: values.title,
          description: values.description,
          fields,
        });
      }
      if (known.enabled && known.contractId && known.riskOverride === null) {
        // D-172: the contract follows the tier the server's annotations now suggest, so FR-34
        // validation and agents' approval see what the Connections table shows.
        await followSuggestedRisk(tx, tenant, workspaceId, {
          connectionId: row.id,
          contractId: known.contractId,
          contractName: connectorContractName(row.prefix, tool.name),
          tool: tool.name,
          risk: riskFromAnnotations(values.annotations),
        });
      }
    }
    const gone = existing.filter((t) => !seen.has(t.name) && t.available).map((t) => t.name);
    if (gone.length > 0) {
      await tx
        .update(mcpTools)
        .set({ available: false })
        .where(and(eq(mcpTools.connectionId, row.id), inArray(mcpTools.name, gone)));
    }
    changed ||= added > 0 || updated > 0 || gone.length > 0;
    if (changed) {
      await append(tx, tenant, {
        workspaceId,
        type: 'connection.updated',
        actor: tenant.actor,
        subject: { kind: 'mcp_connection', id: row.id },
        summary: `MCP connection “${row.name}” ${synced}`,
        payload: {
          tested: true,
          ok: true,
          trigger,
          tools: listed.tools.length,
          added,
          updated,
          skipped: listed.skipped,
          unavailable: gone.length,
          protocolVersion: listed.server.protocolVersion,
        },
      });
    }
    return {
      kind: 'synced',
      changed,
      result: {
        ok: true,
        message: MCP_CONNECTION_COPY.connected(listed.tools.length),
        connection: await viewOrThrow(tx, workspaceId, row.id),
      },
    };
  });
}

/**
 * Tests a connection ("Sync now"): initialize + tools/list. On success the connection is
 * `connected` and its tools are refreshed (new ones added disabled, missing ones marked
 * unavailable, changed arguments of an enabled tool published as a new contract version). On
 * failure it is `failed` with the fixed-copy reason. Never throws for a server or network failure.
 */
export async function testMcpConnection(
  actor: McpConnectionActor,
  workspaceId: WorkspaceId,
  connectionId: string,
  deps: McpConnectionDeps,
): Promise<McpTestResult> {
  assertAccess(actor, workspaceId, 'api_keys:manage');
  assertConnectionId(connectionId);
  const outcome = await syncConnection(actor.tenant, workspaceId, connectionId, deps, 'manual');
  if (outcome.kind !== 'synced') throw new NotFound(MCP_CONNECTION_COPY.notFound);
  return outcome.result;
}

/** Internal: a sync as `tenant` (the sign-in callback runs one straight after signing in). */
export async function syncMcpConnectionAs(
  tenant: TenantCtx,
  workspaceId: WorkspaceId,
  connectionId: McpConnectionId,
  deps: McpConnectionDeps,
): Promise<McpTestResult | null> {
  const outcome = await syncConnection(tenant, workspaceId, connectionId, deps, 'manual');
  return outcome.kind === 'synced' ? outcome.result : null;
}

/** One connection the `mcp.sync` cron re-syncs (IDs only). */
export interface McpSyncTargetRef {
  orgId: string;
  workspaceId: string;
  connectionId: string;
}

/** Connected MCP connections for the cron fan-out (IDs only, D-302). */
export async function mcpSyncTargets(): Promise<McpSyncTargetRef[]> {
  return listMcpSyncTargets();
}

const SYNC_ACTOR = { kind: 'system', id: 'mcp.sync', label: 'MCP sync' } as const;

/** What an automatic sync did. */
export interface McpSyncResult {
  /**
   * `gone`: deleted; `skipped`: not connected; `unreachable`: the server could not be reached and
   * nothing changed; else the connection's status afterwards.
   */
  status: 'gone' | 'skipped' | 'unreachable' | 'connected' | 'failed';
  /** Whether anything changed (and `connection.updated` was written). */
  changed: boolean;
}

/**
 * Re-syncs one connected connection for the `mcp.sync_connection` worker (D-302), as the system:
 * on the schedule, or because the server said its tools changed. A connection that is not
 * connected is skipped; one that could not be reached is left as it was.
 */
export async function syncMcpConnection(
  target: McpSyncTargetRef & { trigger: Exclude<McpSyncTrigger, 'manual'> },
  deps: McpConnectionDeps,
): Promise<McpSyncResult> {
  if (
    !isId('org', target.orgId) ||
    !isId('ws', target.workspaceId) ||
    !isId('mcp', target.connectionId)
  ) {
    return { status: 'gone', changed: false };
  }
  const workspaceId = target.workspaceId as WorkspaceId;
  const tenant: TenantCtx = {
    orgId: target.orgId as OrgId,
    workspaceIds: [workspaceId],
    actor: SYNC_ACTOR,
  };
  const outcome = await syncConnection(
    tenant,
    workspaceId,
    target.connectionId as McpConnectionId,
    deps,
    target.trigger,
  );
  if (outcome.kind !== 'synced') return { status: outcome.kind, changed: false };
  const { ok, connection } = outcome.result;
  const status = ok ? 'connected' : connection.status === 'failed' ? 'failed' : 'unreachable';
  return { status, changed: outcome.changed };
}

async function lockTool(tx: Tx, connectionId: McpConnectionId, name: string) {
  const [tool] = await tx
    .select()
    .from(mcpTools)
    .where(and(eq(mcpTools.connectionId, connectionId), eq(mcpTools.name, name)))
    .for('update');
  if (!tool) throw new NotFound(MCP_CONNECTION_COPY.toolNotFound);
  return tool;
}

/** Sets an enabled tool's contract risk to `risk` when it differs, with a ledger entry. */
async function followSuggestedRisk(
  tx: Tx,
  tenant: TenantCtx,
  workspaceId: WorkspaceId,
  change: {
    connectionId: McpConnectionId;
    contractId: ContractId;
    contractName: string;
    tool: string;
    risk: ContractRisk;
  },
) {
  const [contract] = await tx
    .select({ risk: contracts.risk })
    .from(contracts)
    .where(eq(contracts.id, change.contractId));
  if (!contract || contract.risk === change.risk) return;
  await tx.update(contracts).set({ risk: change.risk }).where(eq(contracts.id, change.contractId));
  await append(tx, tenant, {
    workspaceId,
    type: 'connection.updated',
    actor: tenant.actor,
    subject: { kind: 'mcp_connection', id: change.connectionId },
    summary: `MCP tool ${change.contractName} risk changed from ${contract.risk} to ${change.risk}`,
    payload: {
      tool: change.tool,
      contractId: change.contractId,
      risk: change.risk,
      previousRisk: contract.risk,
      reason: 'annotations',
    },
  });
}

/**
 * A deprecated contract that a connector tool created (its `contract.published` entry names the
 * connector) and that no tool of any connection owns now: one left by a deleted connection.
 * A plain contract, or one another connection still owns, is never taken over. D-243: HubSpot
 * actions are connector tools too.
 */
export async function isOrphanConnectorContract(
  tx: Tx,
  workspaceId: WorkspaceId,
  contract: { id: ContractId; status: string },
): Promise<boolean> {
  if (contract.status !== 'deprecated') return false;
  const [owned] = await tx
    .select({ name: mcpTools.name })
    .from(mcpTools)
    .where(eq(mcpTools.contractId, contract.id))
    .limit(1);
  if (owned) return false;
  const [ownedByHubspot] = await tx
    .select({ action: hubspotActions.action })
    .from(hubspotActions)
    .where(eq(hubspotActions.contractId, contract.id))
    .limit(1);
  if (ownedByHubspot) return false;
  // D-350: Stripe actions too.
  const [ownedByStripe] = await tx
    .select({ action: stripeActions.action })
    .from(stripeActions)
    .where(eq(stripeActions.contractId, contract.id))
    .limit(1);
  if (ownedByStripe) return false;
  // D-351: Aircall actions are connector tools too.
  const [ownedByAircall] = await tx
    .select({ action: aircallActions.action })
    .from(aircallActions)
    .where(eq(aircallActions.contractId, contract.id))
    .limit(1);
  if (ownedByAircall) return false;
  const { ledgerEntries } = schema;
  const [created] = await tx
    .select({ seq: ledgerEntries.seq })
    .from(ledgerEntries)
    .where(
      and(
        eq(ledgerEntries.workspaceId, workspaceId),
        eq(ledgerEntries.type, 'contract.published'),
        sql`${ledgerEntries.subject}->>'id' = ${contract.id}`,
        sql`${ledgerEntries.payload}->>'connector' is not null`,
      ),
    )
    .limit(1);
  return created !== undefined;
}

export const approvalPolicyOf = (requireApproval: boolean) =>
  requireApproval ? CONTRACT_APPROVAL_PERSON : CONTRACT_APPROVAL_NONE;

/**
 * Changes one tool: enable (creates or reactivates its connector contract), disable (deprecates
 * it), override its risk tier, or require approval for agents' calls. Owner or admin.
 */
export async function updateMcpTool(
  actor: McpConnectionActor,
  workspaceId: WorkspaceId,
  connectionId: string,
  toolName: string,
  input: UpdateMcpToolInput,
): Promise<McpConnectionView> {
  assertAccess(actor, workspaceId, 'api_keys:manage');
  assertConnectionId(connectionId);
  const parsed = parseInput(updateMcpToolSchema, input, 'The change is not valid.');
  const { tenant } = actor;
  return span('mcp_tool.update', { orgId: tenant.orgId, workspaceId }, () =>
    withTenant(tenant, async (tx) => {
      const connection = await lockConnection(tx, workspaceId, connectionId);
      const tool = await lockTool(tx, connectionId, toolName);
      const suggested = riskFromAnnotations(tool.annotations);
      const riskOverride =
        parsed.riskOverride === undefined ? tool.riskOverride : parsed.riskOverride;
      const risk: ContractRisk = riskOverride ?? suggested;
      const requireApproval = parsed.requireApproval ?? tool.requireApproval;
      const enabled = parsed.enabled ?? tool.enabled;
      let contractId = tool.contractId;

      if (enabled && !tool.enabled) {
        if (!tool.available) throw new Conflict(MCP_CONNECTION_COPY.toolUnavailable);
        const mapped = contractFieldsFromInputSchema(contractInputSchema(tool));
        if (!mapped.ok) {
          throw new ValidationFailed(mapped.problem, [
            { path: 'enabled', message: mapped.problem },
          ]);
        }
        const name = connectorContractName(connection.prefix, tool.name);
        if (!contractId) {
          const [taken] = await tx
            .select({ id: contracts.id, status: contracts.status })
            .from(contracts)
            .where(and(eq(contracts.workspaceId, workspaceId), eq(contracts.name, name)));
          if (taken) {
            // D-171: a connection deleted and added again with the same prefix takes back its
            // old connector contract, so flows and grants that name it keep working.
            if (!(await isOrphanConnectorContract(tx, workspaceId, taken))) {
              throw new Conflict(MCP_CONNECTION_COPY.contractTaken(name));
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
            payload: { connector: connection.id, tool: tool.name },
          });
          await syncContractVersion(tx, tenant, workspaceId, contractId, {
            title: tool.title,
            description: tool.description,
            fields: mapped.fields,
          });
        } else {
          const id = newId('ctr');
          const { jsonSchema, schemaHash } = buildSchema(name, mapped.fields);
          await tx.insert(contracts).values({
            id,
            orgId: tenant.orgId,
            workspaceId,
            name,
            currentVersion: 1,
            risk,
            approvalPolicy: approvalPolicyOf(requireApproval),
            createdBy: tenant.userId ?? null,
          });
          await tx.insert(contractVersions).values({
            contractId: id,
            version: 1,
            orgId: tenant.orgId,
            workspaceId,
            title: contractTitle(tool.title),
            description: tool.description.slice(0, 1000),
            fields: mapped.fields,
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
              fields: mapped.fields.map((f) => f.name),
              risk,
              approvalPolicy: approvalPolicyOf(requireApproval),
              connector: connection.id,
              tool: tool.name,
            },
          });
          contractId = id;
        }
      } else if (!enabled && tool.enabled && contractId) {
        await tx
          .update(contracts)
          .set({ status: 'deprecated' })
          .where(eq(contracts.id, contractId));
        await append(tx, tenant, {
          workspaceId,
          type: 'contract.deprecated',
          actor: tenant.actor,
          subject: { kind: 'contract', id: contractId },
          summary: `${connectorContractName(connection.prefix, tool.name)} deprecated`,
          payload: { connector: connection.id, tool: tool.name },
        });
      }
      if (contractId) {
        await tx
          .update(contracts)
          .set({ risk, approvalPolicy: approvalPolicyOf(requireApproval) })
          .where(eq(contracts.id, contractId));
      }
      await tx
        .update(mcpTools)
        .set({ enabled, contractId, riskOverride, requireApproval })
        .where(and(eq(mcpTools.connectionId, connectionId), eq(mcpTools.name, tool.name)));
      await append(tx, tenant, {
        workspaceId,
        type: 'connection.updated',
        actor: tenant.actor,
        subject: { kind: 'mcp_connection', id: connectionId },
        summary: `MCP tool ${connectorContractName(connection.prefix, tool.name)} ${
          enabled ? 'enabled' : 'disabled'
        }`,
        payload: {
          tool: tool.name,
          enabled,
          risk,
          riskOverridden: riskOverride !== null,
          requireApproval,
          ...(contractId ? { contractId } : {}),
        },
      });
      return viewOrThrow(tx, workspaceId, connectionId);
    }),
  );
}

/**
 * Removes a connection: its enabled tools' contracts are deprecated (contracts are never
 * deleted), its tools and credentials go. Owner or admin.
 */
export async function deleteMcpConnection(
  actor: McpConnectionActor,
  workspaceId: WorkspaceId,
  connectionId: string,
): Promise<void> {
  assertAccess(actor, workspaceId, 'api_keys:manage');
  assertConnectionId(connectionId);
  const { tenant } = actor;
  await withTenant(tenant, async (tx) => {
    const connection = await lockConnection(tx, workspaceId, connectionId);
    const enabled = await tx
      .select({ contractId: mcpTools.contractId, name: mcpTools.name })
      .from(mcpTools)
      .where(and(eq(mcpTools.connectionId, connectionId), eq(mcpTools.enabled, true)));
    for (const tool of enabled) {
      if (!tool.contractId) continue;
      await tx
        .update(contracts)
        .set({ status: 'deprecated' })
        .where(eq(contracts.id, tool.contractId));
      await append(tx, tenant, {
        workspaceId,
        type: 'contract.deprecated',
        actor: tenant.actor,
        subject: { kind: 'contract', id: tool.contractId },
        summary: `${connectorContractName(connection.prefix, tool.name)} deprecated`,
        payload: { connector: connection.id, tool: tool.name, connectionDeleted: true },
      });
    }
    await tx.delete(mcpConnections).where(eq(mcpConnections.id, connectionId));
    await append(tx, tenant, {
      workspaceId,
      type: 'connection.deleted',
      actor: tenant.actor,
      subject: { kind: 'mcp_connection', id: connectionId },
      summary: `MCP connection “${connection.name}” deleted`,
      payload: { prefix: connection.prefix, host: hostOf(connection.url), tools: enabled.length },
    });
  });
}

/**
 * Grants every enabled read-only tool of a connection (annotation `readOnlyHint` and an effective
 * low risk) to an agent: the "Grant all read-only tools of this connection" action. Tools the
 * agent already has are skipped. Returns the contract names newly granted. `contracts:write`.
 */
export async function grantReadOnlyTools(
  actor: McpConnectionActor,
  workspaceId: WorkspaceId,
  connectionId: string,
  agentId: string,
): Promise<string[]> {
  assertAccess(actor, workspaceId, 'contracts:write');
  assertConnectionId(connectionId);
  if (!isId('ag', agentId)) throw new NotFound(CONTRACT_COPY.agentInvalid);
  const { tenant } = actor;
  return withTenant(tenant, async (tx) => {
    const connection = await lockConnection(tx, workspaceId, connectionId);
    const [agent] = await tx
      .select({ id: agents.id, status: agents.status })
      .from(agents)
      .where(
        and(
          eq(agents.id, agentId as AgentId),
          eq(agents.workspaceId, workspaceId),
          isNull(agents.deletedAt),
        ),
      );
    if (!agent) throw new NotFound(CONTRACT_COPY.agentInvalid);
    const tools = await tx
      .select({
        name: mcpTools.name,
        annotations: mcpTools.annotations,
        contractId: contracts.id,
        contractName: contracts.name,
        risk: contracts.risk,
      })
      .from(mcpTools)
      .innerJoin(contracts, eq(contracts.id, mcpTools.contractId))
      .where(
        and(
          eq(mcpTools.connectionId, connection.id),
          eq(mcpTools.enabled, true),
          eq(contracts.status, 'active'),
        ),
      );
    const granted: string[] = [];
    for (const tool of tools) {
      if (tool.annotations.readOnlyHint !== true || tool.risk !== 'low') continue;
      const inserted = await tx
        .insert(agentContracts)
        .values({
          agentId: agent.id,
          contractId: tool.contractId,
          orgId: tenant.orgId,
          workspaceId,
          grantedBy: tenant.userId ?? null,
        })
        .onConflictDoNothing()
        .returning({ agentId: agentContracts.agentId });
      if (inserted.length === 0) continue;
      granted.push(tool.contractName);
      await append(tx, tenant, {
        workspaceId,
        type: 'contract.access',
        actor: tenant.actor,
        subject: { kind: 'contract', id: tool.contractId },
        summary: `${tool.contractName} granted to an agent`,
        payload: {
          grantee: { kind: 'agent', id: agent.id },
          granted: true,
          risk: tool.risk,
          via: 'connection_read_only',
        },
      });
    }
    // Touches the agent (updated_at trigger) so an open Access tab reloads its grants.
    if (granted.length > 0) {
      await tx.update(agents).set({ status: agent.status }).where(eq(agents.id, agent.id));
      await recordAgentVersion(tx, tenant, { workspaceId, agentId: agent.id, change: 'access' });
    }
    return granted;
  });
}
