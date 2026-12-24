// What the Contracts list and the Contract page show (BUILD_PLAN T3.2, prototype agents-pages §4,
// §5, D-115, D-119): list rows with their grants, flows and 24-hour call counts; the page's
// versions with who published them, who may call it (agents and API keys) and the workspace's
// approval tier; and the newest calls. Every member reads contracts; calls need `events:read`.
// Every read runs in withTenant() (golden rule 1).

import { authorize } from '@weir/auth/authz';
import {
  agents,
  apiKeys,
  type ContractId,
  flows,
  flowTriggers,
  schema,
  type Tx,
  type WorkspaceId,
  withTenant,
} from '@weir/db';
import { getPolicy } from '@weir/gateway';
import {
  type ApprovalTier,
  CONTRACT_COPY,
  type ContractDetail,
  type ContractSummary,
  type ContractVersionView,
  contractCallKeyFields,
  type EventSource,
  type EventStatus,
  NotFound,
} from '@weir/schemas';
import { span } from '@weir/telemetry';
import { and, asc, desc, eq, gte, inArray, isNull, or, sql } from 'drizzle-orm';
import { assertContractAccess, assertContractId, type ContractActor } from './access';
import { listContracts, listContractVersions, loadContractDetail } from './query';

const { events, members, users } = schema;

/** Calls counted on the list: the last 24 hours (agents-pages §4). */
const CONTRACT_CALL_WINDOW_MS = 24 * 60 * 60 * 1000;
/** Recent calls tab: the newest 50 events with the contract's name (agents-pages §5). */
const CONTRACT_RECENT_CALLS = 50;

export interface ContractPageDeps {
  /** Defaults to the system clock; the 24-hour window is measured from it. */
  now?: () => Date;
}

/** An agent granted a contract (D-120). `name` is null only for a grant made by ID before T3.5. */
export interface ContractAgentRef {
  id: string;
  name: string | null;
}

/** A published flow whose live trigger is this contract (FR-60, `flow_triggers`). */
export interface ContractFlowRef {
  id: string;
  name: string;
  version: number;
}

/** One row of the Contracts table. */
export interface ContractListRow extends ContractSummary {
  agents: ContractAgentRef[];
  flows: ContractFlowRef[];
  /** Non-test calls with the contract's name in the last 24 hours, accepted or blocked. */
  calls24h: number;
  blocked24h: number;
}

/** A row of the Access tab's agents card. */
export interface ContractAgentAccess extends ContractAgentRef {
  model: string | null;
  granted: boolean;
}

/** A row of the Access tab's API keys card: an active key with the `contracts:call` scope. */
export interface ContractKeyAccess {
  id: string;
  name: string;
  prefix: string;
  /** The key has no allow-list, so it may call every active contract (D-41). */
  allContracts: boolean;
  granted: boolean;
  /** Every contract on the key's list, when it has one. */
  contractNames: string[] | null;
}

/** A version with its publisher's name; null once they left the organisation. */
export interface ContractVersionItem extends ContractVersionView {
  publishedByName: string | null;
}

export interface ContractPage {
  contract: ContractDetail;
  /** Newest first. */
  versions: ContractVersionItem[];
  flows: ContractFlowRef[];
  agents: ContractAgentAccess[];
  apiKeys: ContractKeyAccess[];
  /** Guardrails tier at or above which flows need a human approval step (FR-34). */
  approvalTier: ApprovalTier;
}

/** One row of the Recent calls tab. */
export interface ContractCall {
  id: string;
  ts: string;
  source: EventSource;
  status: EventStatus;
  reason: string | null;
  /** The payload's first two properties as `k=v` (agents-pages §5). */
  keyFields: string;
  test: boolean;
}

async function flowsByContract(
  tx: Tx,
  workspaceId: WorkspaceId,
  contractIds: ContractId[],
): Promise<Map<string, ContractFlowRef[]>> {
  const byContract = new Map<string, ContractFlowRef[]>();
  if (contractIds.length === 0) return byContract;
  const rows = await tx
    .select({
      contractId: flowTriggers.contractId,
      id: flowTriggers.flowId,
      name: flows.name,
      version: flowTriggers.version,
    })
    .from(flowTriggers)
    .innerJoin(flows, eq(flows.id, flowTriggers.flowId))
    .where(
      and(
        eq(flowTriggers.workspaceId, workspaceId),
        inArray(flowTriggers.contractId, contractIds),
        isNull(flows.deletedAt),
      ),
    )
    .orderBy(asc(flows.name), asc(flowTriggers.flowId));
  for (const row of rows) {
    if (!row.contractId) continue;
    const list = byContract.get(row.contractId) ?? [];
    list.push({ id: row.id, name: row.name, version: row.version });
    byContract.set(row.contractId, list);
  }
  return byContract;
}

/**
 * The Contracts table (agents-pages §4): every contract of the workspace by name, with its agents,
 * the flows it starts and its calls in the last 24 hours. Needs `events:read` for the counts.
 */
export async function listContractRows(
  reader: ContractActor,
  workspaceId: WorkspaceId,
  deps: ContractPageDeps = {},
): Promise<ContractListRow[]> {
  authorize(reader, 'events:read');
  const summaries = await listContracts(reader, workspaceId);
  if (summaries.length === 0) return [];
  const since = new Date((deps.now?.() ?? new Date()).getTime() - CONTRACT_CALL_WINDOW_MS);
  const { tenant } = reader;
  return span('contract.list_rows', { orgId: tenant.orgId, workspaceId }, () =>
    withTenant(tenant, async (tx) => {
      const ids = summaries.map((s) => s.id as ContractId);
      const flowMap = await flowsByContract(tx, workspaceId, ids);
      const counts = await tx
        .select({
          name: events.name,
          calls: sql<number>`count(*)::int`,
          blocked: sql<number>`(count(*) filter (where ${events.status} = 'blocked'))::int`,
        })
        .from(events)
        .where(
          and(
            eq(events.workspaceId, workspaceId),
            inArray(
              events.name,
              summaries.map((s) => s.name),
            ),
            gte(events.ts, since.toISOString()),
            eq(events.test, false),
          ),
        )
        .groupBy(events.name);
      const countMap = new Map(counts.map((c) => [c.name, c]));
      const names = await agentNames(tx, workspaceId);
      return summaries.map((summary) => ({
        ...summary,
        agents: summary.agentIds.flatMap((id) => {
          const agent = names.get(id);
          return agent ? [{ id, name: agent.name }] : [];
        }),
        flows: flowMap.get(summary.id) ?? [],
        calls24h: countMap.get(summary.name)?.calls ?? 0,
        blocked24h: countMap.get(summary.name)?.blocked ?? 0,
      }));
    }),
  );
}

/** The workspace's agents that are not deleted (D-12), by ID, with name and model (D-120). */
async function agentNames(
  tx: Tx,
  workspaceId: WorkspaceId,
): Promise<Map<string, { name: string; model: string }>> {
  const rows = await tx
    // D-257: a Jev has no model; it shows as "Jev".
    .select({
      id: agents.id,
      name: agents.name,
      model: sql<string>`coalesce(${agents.model}, 'Jev')`,
    })
    .from(agents)
    .where(and(eq(agents.workspaceId, workspaceId), isNull(agents.deletedAt)))
    .orderBy(asc(sql`lower(${agents.name})`), asc(agents.id));
  return new Map(rows.map((row) => [row.id, { name: row.name, model: row.model }]));
}

/** Publisher names for these user IDs, limited to members of the caller's organisation (RLS). */
async function memberNames(tx: Tx, userIds: string[]): Promise<Map<string, string>> {
  if (userIds.length === 0) return new Map();
  const rows = await tx
    .selectDistinct({ id: users.id, name: users.name })
    .from(members)
    .innerJoin(users, eq(users.id, members.userId))
    .where(inArray(members.userId, userIds as never[]));
  return new Map(rows.map((row) => [row.id, row.name]));
}

/**
 * Everything the Contract page shows besides recent calls (agents-pages §5). NotFound for a
 * contract of another workspace or a malformed ID.
 */
export async function getContractPage(
  reader: ContractActor,
  workspaceId: WorkspaceId,
  contractId: string,
  deps: ContractPageDeps = {},
): Promise<ContractPage> {
  assertContractAccess(reader, workspaceId);
  assertContractId(contractId);
  const versions = await listContractVersions(reader, workspaceId, contractId);
  const now = (deps.now?.() ?? new Date()).toISOString();
  const { tenant } = reader;
  return span('contract.page', { orgId: tenant.orgId, workspaceId }, () =>
    withTenant(tenant, async (tx) => {
      const contract = await loadContractDetail(tx, workspaceId, contractId);
      if (!contract) throw new NotFound(CONTRACT_COPY.notFound);
      const publishers = [
        ...new Set(versions.flatMap((v) => (v.publishedBy ? [v.publishedBy] : []))),
      ];
      const names = await memberNames(tx, publishers);
      const flowMap = await flowsByContract(tx, workspaceId, [contractId]);
      const keys = await tx
        .select({
          id: apiKeys.id,
          name: apiKeys.name,
          prefix: apiKeys.prefix,
          contractNames: apiKeys.contractNames,
        })
        .from(apiKeys)
        .where(
          and(
            eq(apiKeys.workspaceId, workspaceId),
            eq(apiKeys.status, 'active'),
            sql`'contracts:call' = any(${apiKeys.scopes})`,
            or(isNull(apiKeys.expiresAt), gte(apiKeys.expiresAt, now)),
          ),
        )
        .orderBy(asc(apiKeys.name), asc(apiKeys.id));
      const policy = await getPolicy(tx, workspaceId);
      return {
        contract,
        versions: versions.map((v) => ({
          ...v,
          publishedByName: v.publishedBy ? (names.get(v.publishedBy) ?? null) : null,
        })),
        flows: flowMap.get(contractId) ?? [],
        // Every agent of the workspace, granted or not (D-119 follow-up, D-120).
        agents: [...(await agentNames(tx, workspaceId))].map(([id, agent]) => ({
          id,
          name: agent.name,
          model: agent.model,
          granted: contract.agentIds.includes(id),
        })),
        apiKeys: keys.map((key) => ({
          id: key.id,
          name: key.name,
          prefix: key.prefix,
          allContracts: key.contractNames === null,
          granted: key.contractNames === null || key.contractNames.includes(contract.name),
          contractNames: key.contractNames,
        })),
        approvalTier: policy.approvalTier,
      };
    }),
  );
}

/** The Recent calls tab: the newest 50 events with the contract's name. Needs `events:read`. */
export async function listContractCalls(
  reader: ContractActor,
  workspaceId: WorkspaceId,
  contractId: string,
): Promise<ContractCall[]> {
  assertContractAccess(reader, workspaceId, 'events:read');
  assertContractId(contractId);
  const { tenant } = reader;
  return span('contract.calls', { orgId: tenant.orgId, workspaceId }, () =>
    withTenant(tenant, async (tx) => {
      const contract = await loadContractDetail(tx, workspaceId, contractId);
      if (!contract) throw new NotFound(CONTRACT_COPY.notFound);
      const fieldOrder = contract.current.fields.map((field) => field.name);
      const rows = await tx
        .select({
          id: events.id,
          ts: events.ts,
          source: events.source,
          status: events.status,
          reason: events.reason,
          data: events.data,
          test: events.test,
        })
        .from(events)
        .where(and(eq(events.workspaceId, workspaceId), eq(events.name, contract.name)))
        .orderBy(desc(events.ts), desc(events.id))
        .limit(CONTRACT_RECENT_CALLS);
      return rows.map(({ data, ...row }) => ({
        ...row,
        source: row.source as EventSource,
        keyFields: contractCallKeyFields(data, fieldOrder),
      }));
    }),
  );
}
