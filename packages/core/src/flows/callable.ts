// Flows a Run flow or For each step may call (D-244, D-245, D-248): each flow of the workspace with
// its trigger (the live one once published, else the draft's) and the inputs it takes: the fields
// of a "Called by a flow" trigger, or the live fields of a contract trigger's contract. Read inside
// the caller's tenant transaction; names, IDs and field definitions only.

import {
  contracts,
  contractVersions,
  type FlowId,
  flows,
  flowTriggers,
  flowVersions,
  type Tx,
  type WorkspaceId,
  withTenant,
} from '@weir/db';
import {
  type ContractField,
  contractFieldsSchema,
  type FlowStatus,
  type TriggerKind,
} from '@weir/schemas';
import { span } from '@weir/telemetry';
import { and, eq, inArray, isNull } from 'drizzle-orm';
import { assertFlowAccess, type FlowActor } from './access';

export interface CallableFlow {
  id: FlowId;
  name: string;
  status: FlowStatus;
  /** True when the flow has a live version. */
  published: boolean;
  /** The live trigger once published, else the draft's. */
  triggerKind: TriggerKind;
  triggerName: string;
  contractId: string | null;
  /**
   * The inputs a call gives it: a flow trigger's fields (none is `[]`), or its contract's live
   * fields; null for triggers that cannot be called or a contract that is gone.
   */
  fields: ContractField[] | null;
}

interface TriggerLike {
  kind?: unknown;
  name?: unknown;
  contractId?: unknown;
  fields?: unknown;
}

const triggerOf = (value: unknown): TriggerLike =>
  value !== null && typeof value === 'object' && 'trigger' in value
    ? (((value as { trigger?: unknown }).trigger ?? {}) as TriggerLike)
    : {};

/** A flow trigger's stored fields; anything that does not parse reads as none. */
function flowFields(raw: unknown): ContractField[] {
  if (!Array.isArray(raw) || raw.length === 0) return [];
  const parsed = contractFieldsSchema.safeParse(raw);
  return parsed.success ? parsed.data : [];
}

/**
 * The workspace's flows that are not deleted, as call targets; only `ids` when given. One query
 * for the flows and one for the contracts their triggers name.
 */
export async function loadCallableFlows(
  tx: Tx,
  workspaceId: WorkspaceId,
  ids?: readonly string[],
): Promise<CallableFlow[]> {
  if (ids && ids.length === 0) return [];
  const rows = await tx
    .select({
      id: flows.id,
      name: flows.name,
      status: flows.status,
      currentVersion: flows.currentVersion,
      draft: flows.draft,
      liveKind: flowTriggers.kind,
      liveName: flowTriggers.name,
      liveContractId: flowTriggers.contractId,
      definition: flowVersions.definition,
    })
    .from(flows)
    .leftJoin(flowTriggers, eq(flowTriggers.flowId, flows.id))
    .leftJoin(
      flowVersions,
      and(eq(flowVersions.flowId, flows.id), eq(flowVersions.version, flows.currentVersion)),
    )
    .where(
      and(
        eq(flows.workspaceId, workspaceId),
        isNull(flows.deletedAt),
        ...(ids ? [inArray(flows.id, ids as FlowId[])] : []),
      ),
    )
    .orderBy(flows.name);

  const targets = rows.map((row) => {
    const published = row.currentVersion !== null && row.liveKind !== null;
    const trigger = triggerOf(published ? row.definition : row.draft);
    const kind = (published ? row.liveKind : trigger.kind) as TriggerKind;
    const contractId = published
      ? (row.liveContractId ?? null)
      : typeof trigger.contractId === 'string' && trigger.contractId !== ''
        ? trigger.contractId
        : null;
    return {
      id: row.id,
      name: row.name,
      status: row.status as FlowStatus,
      published,
      triggerKind: kind,
      triggerName: (published ? row.liveName : String(trigger.name ?? '')) ?? '',
      contractId,
      fields: kind === 'flow' ? flowFields(trigger.fields) : null,
    } satisfies CallableFlow;
  });

  const contractIds = [
    ...new Set(
      targets.flatMap((t) => (t.triggerKind === 'contract' && t.contractId ? [t.contractId] : [])),
    ),
  ];
  if (contractIds.length > 0) {
    const live = await tx
      .select({ id: contracts.id, fields: contractVersions.fields })
      .from(contracts)
      .innerJoin(
        contractVersions,
        and(
          eq(contractVersions.contractId, contracts.id),
          eq(contractVersions.version, contracts.currentVersion),
        ),
      )
      .where(
        and(eq(contracts.workspaceId, workspaceId), inArray(contracts.id, contractIds as never[])),
      );
    const byId = new Map(live.map((c) => [c.id as string, c.fields as ContractField[]]));
    for (const target of targets) {
      if (target.triggerKind === 'contract' && target.contractId) {
        target.fields = byId.get(target.contractId) ?? null;
      }
    }
  }
  return targets;
}

/**
 * The flows a Run flow or For each step may pick from, for the builder (D-245). Every member who
 * may read flows may list them.
 */
export async function listCallableFlows(
  reader: FlowActor,
  workspaceId: WorkspaceId,
): Promise<CallableFlow[]> {
  assertFlowAccess(reader, workspaceId);
  const { tenant } = reader;
  return span('flow.callable', { orgId: tenant.orgId, workspaceId }, () =>
    withTenant(tenant, (tx) => loadCallableFlows(tx, workspaceId)),
  );
}
