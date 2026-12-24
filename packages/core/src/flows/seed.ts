// Stores the reference tenant's flows in a workspace through the flow service (D-102), for
// `pnpm db:seed` (T4.6) and tests. Idempotent: flows whose name already exists are left alone,
// except one whose draft still points at an agent, contract or knowledge source that does not
// exist (a placeholder from a seed that ran before those were seeded, D-136) while every
// reference of the sample exists: its draft is replaced by the sample with the real references
// and, if it was live, published again. A sample that does not pass publish validation (for
// example its agents' provider is not connected, D-145) is kept as a draft instead of failing
// the seed.

import {
  agents,
  contracts,
  type FlowId,
  flows,
  knowledgeSources,
  type WorkspaceId,
  withTenant,
} from '@weir/db';
import { ValidationFailed } from '@weir/schemas';
import { and, eq, inArray, isNull } from 'drizzle-orm';
import { assertFlowAccess, type FlowActor } from './access';
import { createFlow, publishFlow, saveFlowDraft } from './manage';
import { type SampleFlowRefs, type SampleWorkspace, sampleFlowsFor } from './sample-flows';

export interface SeededFlow {
  /** The prototype's ID (`f_checkin`). */
  key: string;
  flowId: FlowId;
  /** Published version, or null for a draft or a flow that already existed. */
  version: number | null;
  /** False when a flow with the same name was already there. */
  created: boolean;
  /** True when an existing flow's dangling references were replaced (D-136). */
  repaired?: boolean;
}

/** Change note of a repair (D-136). */
export const SEED_REPAIR_NOTE = 'Seed: points at the seeded agents, contracts and knowledge';

const REFERENCE_ID = /^(ag|ctr|ks)_[0-9a-hjkmnp-tv-z]{26}$/;

/** Every agent, contract and knowledge source ID in a definition. */
function referencedIds(value: unknown, out: Set<string> = new Set()): Set<string> {
  if (typeof value === 'string') {
    if (REFERENCE_ID.test(value)) out.add(value);
  } else if (Array.isArray(value)) {
    for (const item of value) referencedIds(item, out);
  } else if (value && typeof value === 'object') {
    for (const item of Object.values(value)) referencedIds(item, out);
  }
  return out;
}

/** The IDs among `ids` with no row (not removed) in the workspace. */
async function danglingIds(
  actor: FlowActor,
  workspaceId: WorkspaceId,
  ids: Set<string>,
): Promise<string[]> {
  if (ids.size === 0) return [];
  const list = [...ids];
  const found = await withTenant(actor.tenant, async (tx) => [
    ...(await tx
      .select({ id: agents.id })
      .from(agents)
      .where(and(eq(agents.workspaceId, workspaceId), inArray(agents.id, list as never[])))),
    ...(await tx
      .select({ id: contracts.id })
      .from(contracts)
      .where(and(eq(contracts.workspaceId, workspaceId), inArray(contracts.id, list as never[])))),
    ...(await tx
      .select({ id: knowledgeSources.id })
      .from(knowledgeSources)
      .where(
        and(
          eq(knowledgeSources.workspaceId, workspaceId),
          isNull(knowledgeSources.deletedAt),
          inArray(knowledgeSources.id, list as never[]),
        ),
      )),
  ]);
  const present = new Set<string>(found.map((row) => row.id));
  return list.filter((id) => !present.has(id));
}

/** Publishes the draft, or returns null when validation refuses it (the flow stays a draft). */
async function publishIfValid(...args: Parameters<typeof publishFlow>): Promise<number | null> {
  try {
    return (await publishFlow(...args)).version.version;
  } catch (error) {
    if (error instanceof ValidationFailed) return null;
    throw error;
  }
}

/**
 * Creates the prototype workspace's flows in `workspaceId` and publishes the active ones once
 * (v1 with the prototype's latest change note). The actor needs `flows:write` and `flows:publish`
 * and becomes the author on the ledger.
 */
export async function seedSampleFlows(
  actor: FlowActor,
  workspaceId: WorkspaceId,
  workspace: SampleWorkspace,
  refs: SampleFlowRefs,
): Promise<SeededFlow[]> {
  assertFlowAccess(actor, workspaceId, 'flows:write');
  assertFlowAccess(actor, workspaceId, 'flows:publish');
  const samples = sampleFlowsFor(workspace, refs);
  const existing = await withTenant(actor.tenant, (tx) =>
    tx
      .select({
        id: flows.id,
        name: flows.name,
        status: flows.status,
        draft: flows.draft,
        draftRevision: flows.draftRevision,
      })
      .from(flows)
      .where(
        and(
          eq(flows.workspaceId, workspaceId),
          isNull(flows.deletedAt),
          inArray(
            flows.name,
            samples.map((s) => s.name),
          ),
        ),
      ),
  );
  const byName = new Map(existing.map((row) => [row.name, row]));

  const seeded: SeededFlow[] = [];
  for (const sample of samples) {
    const found = byName.get(sample.name);
    if (found) {
      // Repair only what the sample can fix: its own references must all exist (D-136).
      const dangling = await danglingIds(actor, workspaceId, referencedIds(found.draft));
      const fixable =
        dangling.length > 0 &&
        (await danglingIds(actor, workspaceId, referencedIds(sample.definition))).length === 0;
      if (!fixable) {
        seeded.push({ key: sample.key, flowId: found.id, version: null, created: false });
        continue;
      }
      const saved = await saveFlowDraft(actor, workspaceId, found.id, {
        expectedRevision: found.draftRevision,
        draft: sample.definition,
      });
      let version: number | null = null;
      if (found.status !== 'draft') {
        version = await publishIfValid(actor, workspaceId, found.id, {
          expectedRevision: saved.draftRevision,
          note: SEED_REPAIR_NOTE,
        });
      }
      seeded.push({ key: sample.key, flowId: found.id, version, created: false, repaired: true });
      continue;
    }
    const flow = await createFlow(actor, workspaceId, {
      name: sample.name,
      description: sample.description,
      draft: sample.definition,
    });
    let version: number | null = null;
    if (sample.status === 'active' && sample.note) {
      version = await publishIfValid(actor, workspaceId, flow.id, {
        expectedRevision: flow.draftRevision,
        note: sample.note,
      });
    }
    seeded.push({ key: sample.key, flowId: flow.id as FlowId, version, created: true });
  }
  return seeded;
}
