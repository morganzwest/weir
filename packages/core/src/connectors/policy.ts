// MCP tool policies (D-223 to D-227): an Owner or Admin sets, per enabled connector tool, response
// redaction (with a preview), locked arguments, a cache time for read-only tools and call limits.
// The whole policy is saved at once to `mcp_tools.policy`, with a `connection.updated` ledger
// entry that records it before and after (lock values only as digests, never values from
// results). Locked arguments leave the connector contract's fields, so a change of locks
// publishes the contract's next version. The engine applies the policy (ConnectorTools.call).
//
// The redaction preview runs the draft rules on a pasted sample or, for a read-only tool, on a
// live test call; the raw result is returned to the admin and never stored or logged.

import { createHash, randomBytes, randomUUID } from 'node:crypto';
import { authorize } from '@weir/auth/authz';
import {
  type ContractId,
  contracts,
  contractVersions,
  isId,
  type McpConnectionId,
  mcpConnections,
  mcpTools,
  redactionKeys,
  type TenantCtx,
  type Tx,
  type WorkspaceId,
  withTenant,
} from '@weir/db';
import { contractSchemaHash, contractValidator } from '@weir/gateway';
import { append } from '@weir/ledger';
import {
  applyPlan,
  callMcpTool,
  compileRedaction,
  connectorContractName,
  contractFieldsFromInputSchema,
  createMcpTransport,
  isMcpError,
  type McpTransport,
  mcpAllowPrivateFromEnv,
  normaliseToolResult,
  redactionHasher,
  redactionUsesHash,
  stableJson,
  TOOL_SCHEMA_COPY,
  unavailableHasher,
} from '@weir/mcp-client';
import {
  Conflict,
  type ContractField,
  contractJsonSchema,
  lockValueProblem,
  MCP_CONNECTION_COPY,
  MCP_TOOL_POLICY_COPY,
  type McpConnectionView,
  type McpRedactionPreview,
  type McpToolPolicy,
  mcpToolPolicySchema,
  NotFound,
  type PreviewMcpToolRedactionInput,
  previewMcpToolRedactionSchema,
  readMcpToolPolicy,
  redactionKeySecretPurpose,
  type ToolRedaction,
  type UpdateMcpToolPolicyInput,
  unlockedInputSchema,
  ValidationFailed,
} from '@weir/schemas';
import { span } from '@weir/telemetry';
import type { Vault } from '@weir/vault';
import { and, eq } from 'drizzle-orm';
import { parseInput } from '../flows/access';
import { openMcpCredentials, sameFields } from './manage';
import { connectionAuth } from './oauth-store';
import { loadConnectionView } from './query';

export interface McpToolPolicyActor {
  tenant: TenantCtx;
  role: string;
}

export interface McpToolPolicyDeps {
  vault: Vault;
  /** WEIR_MCP_ALLOW_PRIVATE (development only); default read from the environment. */
  allowPrivate?: boolean;
  /** How a preview's test call reaches the server; default the SSRF-guarded transport. */
  transport?: McpTransport;
  /** Longest a preview's test call may take; default 20 s. */
  previewTimeoutMs?: number;
}

export const MCP_TOOL_POLICY_SERVICE_COPY = {
  notEnabled: 'Enable the tool before setting its policies.',
  saved: 'Policies saved.',
  lockNote: 'Locked arguments changed.',
  callFailed: 'The test call failed.',
  tooLarge: 'These policies are too large to save. Remove some rules, paths or locked values.',
} as const;

const PREVIEW_TIMEOUT_MS = 20_000;

/**
 * Whether `error` (or a cause) is the `mcp_tools_policy_check` violation: a policy whose rules
 * and locks are each within their limits can still be more than the column's 64 KB.
 */
function isPolicyTooLarge(error: unknown): boolean {
  let current: unknown = error;
  while (current instanceof Error) {
    const { code, constraint } = current as { code?: unknown; constraint?: unknown };
    if (code === '23514' && constraint === 'mcp_tools_policy_check') return true;
    current = current.cause;
  }
  return false;
}

function assertAccess(actor: McpToolPolicyActor, workspaceId: WorkspaceId) {
  authorize(actor, 'api_keys:manage');
  if (!actor.tenant.workspaceIds.includes(workspaceId)) throw new NotFound('Workspace not found.');
}

function connectionIdOf(id: string): McpConnectionId {
  if (!isId('mcp', id)) throw new NotFound(MCP_CONNECTION_COPY.notFound);
  return id;
}

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === 'object' && value !== null && !Array.isArray(value);

// ---------------------------------------------------------------------------------------------
// The workspace key

/**
 * The workspace's redaction key (D-223), created on first use: 32 random bytes sealed by the
 * vault. Concurrent first uses keep whichever key was inserted first.
 */
export async function ensureRedactionKey(
  tenant: TenantCtx,
  workspaceId: WorkspaceId,
  vault: Vault,
): Promise<Uint8Array> {
  if (!tenant.workspaceIds.includes(workspaceId)) throw new NotFound('Workspace not found.');
  const scope = { orgId: tenant.orgId, purpose: redactionKeySecretPurpose(workspaceId) };
  const read = () =>
    withTenant(tenant, (tx) =>
      tx
        .select({ keyEnc: redactionKeys.keyEnc })
        .from(redactionKeys)
        .where(eq(redactionKeys.workspaceId, workspaceId)),
    );
  let [row] = await read();
  if (!row) {
    const sealed = await vault.encrypt(scope, randomBytes(32).toString('base64url'));
    await withTenant(tenant, (tx) =>
      tx
        .insert(redactionKeys)
        .values({ workspaceId, orgId: tenant.orgId, keyEnc: sealed })
        .onConflictDoNothing(),
    );
    [row] = await read();
  }
  if (!row) throw new Error('The redaction key could not be created.');
  return Uint8Array.from(Buffer.from(await vault.decrypt(scope, row.keyEnc), 'base64url'));
}

// ---------------------------------------------------------------------------------------------
// Saving

/** Empty parts dropped, so `{}` means no policy and the ledger shows only what is set. */
function normalise(policy: McpToolPolicy): McpToolPolicy {
  const out: McpToolPolicy = {};
  const r = policy.redaction;
  if (r && (r.allow || r.fields.length > 0 || r.patterns.length > 0)) out.redaction = r;
  if (policy.locks && Object.keys(policy.locks).length > 0) out.locks = policy.locks;
  if (policy.cacheSeconds !== undefined) out.cacheSeconds = policy.cacheSeconds;
  const limits = policy.limits;
  if (limits && (limits.perMinute !== undefined || limits.perDay !== undefined)) {
    out.limits = {
      ...(limits.perMinute !== undefined ? { perMinute: limits.perMinute } : {}),
      ...(limits.perDay !== undefined ? { perDay: limits.perDay } : {}),
    };
  }
  return out;
}

const digest = (value: unknown) =>
  createHash('sha256').update(stableJson(value), 'utf8').digest('hex').slice(0, 16);

/**
 * A policy as the ledger records it: rules as set (paths, actions, audiences, pattern sources),
 * locked arguments by name with a digest of the value (a value can be checked, not read), cache
 * time and limits. Never a value from a result.
 */
function policyLedgerView(policy: McpToolPolicy | null): Record<string, unknown> | null {
  if (!policy) return null;
  const redaction = policy.redaction;
  return {
    redaction: redaction
      ? {
          allow: redaction.allow ?? null,
          fields: redaction.fields,
          patterns: redaction.patterns,
        }
      : null,
    locks: Object.fromEntries(
      Object.entries(policy.locks ?? {}).map(([name, value]) => [name, digest(value)]),
    ),
    cacheSeconds: policy.cacheSeconds ?? null,
    limits: policy.limits ?? null,
  };
}

/** Checks the locks against the tool's arguments; the tool must keep one argument for agents. */
function checkLocks(inputSchema: Record<string, unknown>, locks: McpToolPolicy['locks']) {
  const issues: { path: string; message: string }[] = [];
  for (const [name, value] of Object.entries(locks ?? {})) {
    const problem = lockValueProblem(inputSchema, name, value);
    if (problem) issues.push({ path: `locks.${name}`, message: problem });
  }
  if (issues.length > 0) {
    throw new ValidationFailed(issues[0]?.message ?? MCP_TOOL_POLICY_COPY.lockAll, issues);
  }
  const mapped = contractFieldsFromInputSchema(
    unlockedInputSchema(inputSchema, Object.keys(locks ?? {})),
  );
  if (!mapped.ok) {
    const message =
      mapped.problem === TOOL_SCHEMA_COPY.noArguments
        ? MCP_TOOL_POLICY_COPY.lockAll
        : mapped.problem;
    throw new ValidationFailed(message, [{ path: 'locks', message }]);
  }
  return mapped.fields;
}

/** Publishes the contract's next version when its fields changed (a change of locks). */
async function publishFields(
  tx: Tx,
  tenant: TenantCtx,
  workspaceId: WorkspaceId,
  contractId: ContractId,
  fields: ContractField[],
): Promise<number | null> {
  const [current] = await tx
    .select({
      name: contracts.name,
      version: contracts.currentVersion,
      fields: contractVersions.fields,
      title: contractVersions.title,
      description: contractVersions.description,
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
  if (!current || sameFields(current.fields, fields)) return null;
  const version = current.version + 1;
  const jsonSchema = contractJsonSchema(current.name, fields);
  const schemaHash = contractSchemaHash(jsonSchema);
  contractValidator(schemaHash, jsonSchema);
  const note = MCP_TOOL_POLICY_SERVICE_COPY.lockNote;
  await tx.insert(contractVersions).values({
    contractId,
    version,
    orgId: tenant.orgId,
    workspaceId,
    title: current.title,
    description: current.description,
    fields,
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
    payload: { version, schemaHash, fields: fields.map((f) => f.name), note },
  });
  return version;
}

/**
 * Saves the whole policy of an enabled tool (D-223 to D-227). Throws Forbidden unless owner or
 * admin, NotFound, Conflict when the tool is not enabled, and ValidationFailed for a rule, lock,
 * cache time or limit that is not allowed (field paths such as `redaction.fields.0.path`).
 */
export async function updateMcpToolPolicy(
  actor: McpToolPolicyActor,
  workspaceId: WorkspaceId,
  connectionId: string,
  toolName: string,
  input: UpdateMcpToolPolicyInput,
  deps: McpToolPolicyDeps,
): Promise<McpConnectionView> {
  assertAccess(actor, workspaceId);
  const id = connectionIdOf(connectionId);
  const policy = normalise(
    parseInput(
      mcpToolPolicySchema,
      input,
      'The policies are not valid. Fix the fields listed in errors and try again.',
    ),
  );
  const { tenant } = actor;
  // The key exists before any result is hashed; the engine only ever reads it.
  if (redactionUsesHash(policy.redaction))
    await ensureRedactionKey(tenant, workspaceId, deps.vault);
  try {
    return await savePolicy(tenant, workspaceId, id, toolName, policy);
  } catch (error) {
    if (!isPolicyTooLarge(error)) throw error;
    const message = MCP_TOOL_POLICY_SERVICE_COPY.tooLarge;
    throw new ValidationFailed(message, [{ path: '', message }]);
  }
}

function savePolicy(
  tenant: TenantCtx,
  workspaceId: WorkspaceId,
  id: McpConnectionId,
  toolName: string,
  policy: McpToolPolicy,
): Promise<McpConnectionView> {
  return span('mcp_tool.policy', { orgId: tenant.orgId, workspaceId }, () =>
    withTenant(tenant, async (tx) => {
      const [connection] = await tx
        .select()
        .from(mcpConnections)
        .where(and(eq(mcpConnections.id, id), eq(mcpConnections.workspaceId, workspaceId)))
        .for('update');
      if (!connection) throw new NotFound(MCP_CONNECTION_COPY.notFound);
      const [tool] = await tx
        .select()
        .from(mcpTools)
        .where(and(eq(mcpTools.connectionId, id), eq(mcpTools.name, toolName)))
        .for('update');
      if (!tool) throw new NotFound(MCP_CONNECTION_COPY.toolNotFound);
      if (!tool.enabled || !tool.contractId) {
        throw new Conflict(MCP_TOOL_POLICY_SERVICE_COPY.notEnabled);
      }
      const fields = checkLocks(tool.inputSchema, policy.locks);
      if (policy.cacheSeconds !== undefined && tool.annotations.readOnlyHint !== true) {
        throw new ValidationFailed(MCP_TOOL_POLICY_COPY.cacheReadOnly, [
          { path: 'cacheSeconds', message: MCP_TOOL_POLICY_COPY.cacheReadOnly },
        ]);
      }
      const before = readMcpToolPolicy(tool.policy);
      await tx
        .update(mcpTools)
        .set({ policy: policy as Record<string, unknown> })
        .where(and(eq(mcpTools.connectionId, id), eq(mcpTools.name, tool.name)));
      const locksChanged = stableJson(before?.locks ?? {}) !== stableJson(policy.locks ?? {});
      const version = locksChanged
        ? await publishFields(tx, tenant, workspaceId, tool.contractId, fields)
        : null;
      const contract = connectorContractName(connection.prefix, tool.name);
      await append(tx, tenant, {
        workspaceId,
        type: 'connection.updated',
        actor: tenant.actor,
        subject: { kind: 'mcp_connection', id },
        summary: `MCP tool ${contract} policies updated`,
        payload: {
          tool: tool.name,
          contractId: tool.contractId,
          policy: { before: policyLedgerView(before), after: policyLedgerView(policy) },
          ...(version !== null ? { contractVersion: version } : {}),
        },
      });
      const view = await loadConnectionView(tx, workspaceId, id);
      if (!view) throw new NotFound(MCP_CONNECTION_COPY.notFound);
      return view;
    }),
  );
}

// ---------------------------------------------------------------------------------------------
// Preview

export type McpRedactionPreviewResult =
  | { ok: true; preview: McpRedactionPreview }
  | { ok: false; message: string };

function parseJsonObject(text: string, path: string, message: string): Record<string, unknown> {
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch {
    throw new ValidationFailed(message, [{ path, message }]);
  }
  if (!isRecord(parsed)) throw new ValidationFailed(message, [{ path, message }]);
  return parsed;
}

/** Runs the draft redaction on `raw`, as the engine would: everyone first, then the agent. */
async function previewOf(
  tenant: TenantCtx,
  workspaceId: WorkspaceId,
  redaction: ToolRedaction,
  raw: Record<string, unknown>,
  live: boolean,
  vault: Vault,
): Promise<McpRedactionPreview> {
  const hash = redactionUsesHash(redaction)
    ? redactionHasher(await ensureRedactionKey(tenant, workspaceId, vault))
    : unavailableHasher;
  const plans = compileRedaction(redaction, hash);
  const everyone = applyPlan(plans.everyone, raw);
  const agent = applyPlan(plans.agent, everyone.output);
  return {
    raw,
    everyone: everyone.output,
    agent: agent.output,
    redactions: { everyone: everyone.count, agent: agent.count },
    live,
  };
}

/**
 * Shows what a draft redaction does: on a pasted sample result, or on a live test call of a
 * read-only tool with sample arguments (the draft locks merged in). Nothing is saved; the raw
 * result goes back to the admin only. Owner or admin.
 */
export async function previewMcpToolRedaction(
  actor: McpToolPolicyActor,
  workspaceId: WorkspaceId,
  connectionId: string,
  toolName: string,
  input: PreviewMcpToolRedactionInput,
  deps: McpToolPolicyDeps,
): Promise<McpRedactionPreviewResult> {
  assertAccess(actor, workspaceId);
  const id = connectionIdOf(connectionId);
  const parsed = parseInput(previewMcpToolRedactionSchema, input, 'The preview is not valid.');
  const { tenant } = actor;
  const [row] = await withTenant(tenant, (tx) =>
    tx
      .select({
        url: mcpConnections.url,
        configEnc: mcpConnections.configEnc,
        tool: mcpTools.name,
        inputSchema: mcpTools.inputSchema,
        annotations: mcpTools.annotations,
      })
      .from(mcpTools)
      .innerJoin(mcpConnections, eq(mcpConnections.id, mcpTools.connectionId))
      .where(
        and(
          eq(mcpTools.connectionId, id),
          eq(mcpTools.name, toolName),
          eq(mcpConnections.workspaceId, workspaceId),
        ),
      ),
  );
  if (!row) throw new NotFound(MCP_CONNECTION_COPY.toolNotFound);

  const sample = parsed.sample?.trim() ?? '';
  if (sample !== '') {
    const raw = parseJsonObject(sample, 'sample', MCP_TOOL_POLICY_COPY.sampleJson);
    return {
      ok: true,
      preview: await previewOf(tenant, workspaceId, parsed.redaction, raw, false, deps.vault),
    };
  }

  if (row.annotations.readOnlyHint !== true) {
    throw new ValidationFailed(MCP_TOOL_POLICY_COPY.previewReadOnly, [
      { path: 'args', message: MCP_TOOL_POLICY_COPY.previewReadOnly },
    ]);
  }
  const given = parseJsonObject(parsed.args?.trim() || '{}', 'args', MCP_TOOL_POLICY_COPY.argsJson);
  const properties = isRecord(row.inputSchema.properties) ? row.inputSchema.properties : {};
  const locks = Object.fromEntries(
    Object.entries(parsed.locks ?? {}).filter(([name]) => Object.hasOwn(properties, name)),
  );
  const credentials = await openMcpCredentials(deps.vault, tenant, id, row.configEnc);
  const allowPrivate = deps.allowPrivate ?? mcpAllowPrivateFromEnv();
  const transport = deps.transport ?? createMcpTransport({ allowPrivate });
  let raw: Record<string, unknown>;
  try {
    const result = await span(
      'mcp_tool.preview',
      { orgId: tenant.orgId, workspaceId, 'weir.mcp_connection.id': id },
      () =>
        callMcpTool(
          {
            url: row.url,
            // OAuth (sign in): an expired access token is refreshed and saved (D-301).
            auth: connectionAuth(credentials, {
              tenant,
              workspaceId,
              connectionId: id,
              vault: deps.vault,
              transport,
              allowPrivate,
            }),
          },
          { transport, tokenScope: id },
          {
            name: row.tool,
            args: { ...given, ...locks },
            idempotencyKey: `preview:${randomUUID()}`,
            signal: AbortSignal.timeout(deps.previewTimeoutMs ?? PREVIEW_TIMEOUT_MS),
          },
        ),
    );
    raw = normaliseToolResult(row.tool, result);
  } catch (error) {
    if (isMcpError(error)) return { ok: false, message: error.message };
    if (error instanceof Error && error.name === 'TimeoutError') {
      return { ok: false, message: 'The MCP server did not answer in time.' };
    }
    throw error;
  }
  return {
    ok: true,
    preview: await previewOf(tenant, workspaceId, parsed.redaction, raw, true, deps.vault),
  };
}
