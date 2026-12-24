// HTTP API v1 flows, contracts and agents for API keys (D-342): what the SDK and the CLI need to
// keep flows in code (list, pull, validate, push a draft, publish) and to discover what a
// workspace offers. Each function checks the key's scope again (defence in depth) and calls the
// console's own service through the least role that holds the scope (see v1.ts), so drafts,
// optimistic concurrency, validation and the `flow.published` ledger entry follow the same rules
// as the builder. The ledger actor is the key.

import { apiKeys, contracts, contractVersions, withTenant } from '@weir/db';
import type {
  ApiAgentList,
  ApiContract,
  ApiContractList,
  ApiFlowDetail,
  ApiFlowList,
  ApiFlowSummary,
  ApiFlowValidation,
  ApiFlowVersion,
  ApiFlowVersionDetail,
  ApiPublishedFlow,
  ContractRisk,
  ContractStatus,
  CreateFlowInput,
  FlowDetail,
  FlowListFilter,
  FlowSummary,
  FlowVersionSummary,
  PublishFlowInput,
  SaveFlowDraftInput,
} from '@weir/schemas';
import { CONTRACT_LIMITS, Forbidden } from '@weir/schemas';
import { span } from '@weir/telemetry';
import { and, asc, eq } from 'drizzle-orm';
import { listAgents } from '../agents/query';
import type { ApiCaller } from '../api-keys/authenticate';
import { apiKeyRequestContext } from '../api-keys/authenticate';
import { createFlow, publishFlow, saveFlowDraft } from '../flows/manage';
import { getFlow, getFlowVersion, listFlows, listFlowVersions } from '../flows/query';
import { validateFlowDraft } from '../flows/validate';
import { apiKeyActor } from './v1';

const toFlowSummary = (flow: FlowSummary): ApiFlowSummary => ({
  id: flow.id,
  name: flow.name,
  description: flow.description,
  status: flow.status,
  currentVersion: flow.currentVersion,
  trigger: { kind: flow.trigger.kind, name: flow.trigger.name },
  hasUnpublishedChanges: flow.hasUnpublishedChanges,
  updatedAt: flow.updatedAt,
  publishedAt: flow.publishedAt,
});

const toFlowDetail = (flow: FlowDetail): ApiFlowDetail => ({
  ...toFlowSummary(flow),
  draft: flow.draft as unknown as Record<string, unknown>,
  draftRevision: flow.draftRevision,
  draftHash: flow.draftHash,
  definitionHash: flow.definitionHash,
  createdAt: flow.createdAt,
});

const toFlowVersion = (version: FlowVersionSummary): ApiFlowVersion => ({
  version: version.version,
  note: version.note,
  definitionHash: version.definitionHash,
  publishedAt: version.publishedAt,
  live: version.live,
});

// ---------------------------------------------------------------------------------------------
// Flows

/** `GET /v1/flows` (`flows:read`): the workspace's flows, most recently updated first. */
export async function listFlowsForKey(
  key: ApiCaller,
  input: { status: FlowListFilter; search?: string | undefined },
): Promise<ApiFlowList> {
  const list = await listFlows(apiKeyActor(key, 'flows:read'), key.workspaceId, {
    status: input.status,
    search: input.search ?? '',
  });
  return { items: list.flows.map(toFlowSummary) };
}

/** `GET /v1/flows/{id}` (`flows:read`): one flow with its draft and draft revision. */
export async function getFlowForKey(key: ApiCaller, id: string): Promise<ApiFlowDetail> {
  return toFlowDetail(await getFlow(apiKeyActor(key, 'flows:read'), key.workspaceId, id));
}

/** `GET /v1/flows/{id}/versions` (`flows:read`): published versions, newest first. */
export async function listFlowVersionsForKey(
  key: ApiCaller,
  id: string,
): Promise<{ items: ApiFlowVersion[] }> {
  const versions = await listFlowVersions(apiKeyActor(key, 'flows:read'), key.workspaceId, id);
  return { items: versions.map(toFlowVersion) };
}

/** `GET /v1/flows/{id}/versions/{version}` (`flows:read`): one version with its definition. */
export async function getFlowVersionForKey(
  key: ApiCaller,
  id: string,
  version: number,
): Promise<ApiFlowVersionDetail> {
  const detail = await getFlowVersion(apiKeyActor(key, 'flows:read'), key.workspaceId, id, version);
  return {
    ...toFlowVersion(detail),
    definition: detail.definition as unknown as Record<string, unknown>,
  };
}

/** `POST /v1/flows` (`flows:write`): creates a flow as a draft. */
export async function createFlowForKey(
  key: ApiCaller,
  input: CreateFlowInput,
): Promise<ApiFlowDetail> {
  return toFlowDetail(await createFlow(apiKeyActor(key, 'flows:write'), key.workspaceId, input));
}

/** `PUT /v1/flows/{id}/draft` (`flows:write`): saves the draft if `expectedRevision` is current. */
export async function saveFlowDraftForKey(
  key: ApiCaller,
  id: string,
  input: SaveFlowDraftInput,
): Promise<ApiFlowDetail> {
  return toFlowDetail(
    await saveFlowDraft(apiKeyActor(key, 'flows:write'), key.workspaceId, id, input),
  );
}

/** `POST /v1/flows/validate` (`flows:write`): checks a draft against the workspace; writes nothing. */
export async function validateFlowForKey(
  key: ApiCaller,
  input: { draft: Record<string, unknown>; flowId?: string | undefined },
): Promise<ApiFlowValidation> {
  const result = await validateFlowDraft(
    apiKeyActor(key, 'flows:write'),
    key.workspaceId,
    input.draft,
    input.flowId,
  );
  return { ok: result.ok, errors: [...result.errors], warnings: [...result.warnings] };
}

/** `POST /v1/flows/{id}/publish` (`flows:publish`): publishes the draft as the next version. */
export async function publishFlowForKey(
  key: ApiCaller,
  id: string,
  input: PublishFlowInput,
): Promise<ApiPublishedFlow> {
  const published = await publishFlow(
    apiKeyActor(key, 'flows:publish'),
    key.workspaceId,
    id,
    input,
  );
  return { flow: toFlowDetail(published.flow), version: toFlowVersion(published.version) };
}

// ---------------------------------------------------------------------------------------------
// Contracts and agents

/**
 * `GET /v1/contracts` (`flows:read` or `contracts:call`). With `flows:read` every contract of the
 * workspace, active or deprecated; with only `contracts:call` the active contracts the key may
 * call (its D-41 allow-list), as MCP `tools/list` shows them.
 */
export async function listContractsForKey(key: ApiCaller): Promise<ApiContractList> {
  const canRead = key.scopes.includes('flows:read');
  if (!canRead && !key.scopes.includes('contracts:call')) {
    throw new Forbidden('This API key needs the flows:read or contracts:call scope.');
  }
  const { tenant } = apiKeyRequestContext(key);
  const workspaceId = key.workspaceId;
  return span('api.contracts.list', { orgId: key.orgId, workspaceId }, () =>
    withTenant(tenant, async (tx) => {
      let allowList: string[] | null = null;
      if (!canRead && key.kind !== 'cli') {
        const [row] = await tx
          .select({ contractNames: apiKeys.contractNames })
          .from(apiKeys)
          .where(and(eq(apiKeys.id, key.id), eq(apiKeys.workspaceId, workspaceId)));
        if (!row) return { items: [] };
        allowList = row.contractNames;
      }
      const rows = await tx
        .select({
          id: contracts.id,
          name: contracts.name,
          title: contractVersions.title,
          description: contractVersions.description,
          risk: contracts.risk,
          status: contracts.status,
          version: contracts.currentVersion,
          jsonSchema: contractVersions.jsonSchema,
          updatedAt: contracts.updatedAt,
        })
        .from(contracts)
        .innerJoin(
          contractVersions,
          and(
            eq(contractVersions.contractId, contracts.id),
            eq(contractVersions.version, contracts.currentVersion),
          ),
        )
        .where(
          and(
            eq(contracts.workspaceId, workspaceId),
            canRead ? undefined : eq(contracts.status, 'active'),
          ),
        )
        .orderBy(asc(contracts.name))
        .limit(CONTRACT_LIMITS.listMax);
      const allowed = allowList === null ? null : new Set(allowList);
      return {
        items: rows
          .filter((row) => allowed === null || allowed.has(row.name))
          .map(
            (row): ApiContract => ({
              ...row,
              risk: row.risk as ContractRisk,
              status: row.status as ContractStatus,
              jsonSchema: row.jsonSchema as unknown as Record<string, unknown>,
            }),
          ),
      };
    }),
  );
}

/** `GET /v1/agents` (`flows:read`): agents without their prompts and settings. */
export async function listAgentsForKey(key: ApiCaller): Promise<ApiAgentList> {
  const list = await listAgents(apiKeyActor(key, 'flows:read'), key.workspaceId);
  return {
    items: list.map((agent) => ({
      id: agent.id,
      name: agent.name,
      purpose: agent.purpose,
      provider: agent.provider,
      model: agent.model,
      status: agent.status,
      contracts: agent.contracts.map((contract) => contract.name),
      subscribes: agent.subscribes,
      updatedAt: agent.updatedAt,
    })),
  };
}
