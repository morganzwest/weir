// Flow storage service (SPEC FR-60, FR-65, FR-66, FR-68, FR-69; D-12, D-30, D-95, D-101).
//
// Drafts are saved with optimistic concurrency on `draft_revision`; publishing validates the draft
// with `validateFlow()` against the workspace (FR-64, FR-34), stores the normalised definition as
// an immutable version with its `definition_hash`, rewrites the `flow_triggers` routing row and writes `flow.published`, all in
// one transaction. Every read and write goes through withTenant() (golden rule 1).

import {
  type FlowId,
  flows,
  flowTriggers,
  flowVersions,
  newId,
  parseId,
  type TenantCtx,
  type Tx,
  type UserId,
  type WorkspaceId,
  withTenant,
} from '@weir/db';
import { append, CanonicalizeError } from '@weir/ledger';
import {
  Conflict,
  type CreateFlowInput,
  createFlowSchema,
  type DeleteFlowInput,
  deleteFlowSchema,
  FLOW_STORAGE_COPY,
  FLOW_STORAGE_LIMITS,
  type FlowDefinition,
  type FlowDetail,
  type FlowDraft,
  type FlowVersionSummary,
  flowErrorsAsFieldIssues,
  NotFound,
  normaliseFlowDefinition,
  type PublishFlowInput,
  publishFlowSchema,
  type RestoreFlowVersionInput,
  restoreFlowVersionSchema,
  type SaveFlowDraftInput,
  saveFlowDraftSchema,
  ValidationFailed,
  validateFlow,
} from '@weir/schemas';
import { span } from '@weir/telemetry';
import { and, eq, isNull, sql } from 'drizzle-orm';
import { assertFlowAccess, assertFlowId, type FlowActor, flowJsonHash, parseInput } from './access';
import { loadFlowDetail, toVersionSummary } from './query';
import { restartSchedules } from './schedule-tick';
import { loadFlowValidationContext } from './validate';

export interface FlowDeps {
  /** Defaults to the system clock. Used for `deleted_at`. */
  now?: () => Date;
}

export interface PublishedFlow {
  flow: FlowDetail;
  version: FlowVersionSummary;
}

/** Hash of a draft; a value JCS cannot represent is a validation failure, not a crash. */
function draftHash(draft: FlowDraft): string {
  try {
    return flowJsonHash(draft);
  } catch (error) {
    if (error instanceof CanonicalizeError) {
      throw new ValidationFailed(FLOW_STORAGE_COPY.draftInvalid, [
        { path: 'draft', message: 'The draft contains a value that cannot be stored.' },
      ]);
    }
    throw error;
  }
}

interface LockedFlow {
  id: FlowId;
  name: string;
  status: 'draft' | 'active' | 'paused';
  currentVersion: number | null;
  draft: Record<string, unknown>;
  draftRevision: number;
  draftHash: string;
}

/** The live (not deleted) flow, locked for the rest of the transaction. */
async function lockFlow(tx: Tx, workspaceId: WorkspaceId, flowId: FlowId): Promise<LockedFlow> {
  const [row] = await tx
    .select({
      id: flows.id,
      name: flows.name,
      status: flows.status,
      currentVersion: flows.currentVersion,
      draft: flows.draft,
      draftRevision: flows.draftRevision,
      draftHash: flows.draftHash,
    })
    .from(flows)
    .where(and(eq(flows.id, flowId), eq(flows.workspaceId, workspaceId), isNull(flows.deletedAt)))
    .for('update');
  if (!row) throw new NotFound(FLOW_STORAGE_COPY.notFound);
  return row;
}

function assertRevision(flow: LockedFlow, expectedRevision: number): void {
  if (flow.draftRevision !== expectedRevision) throw new Conflict(FLOW_STORAGE_COPY.draftConflict);
}

async function detailOrThrow(tx: Tx, workspaceId: WorkspaceId, flowId: FlowId) {
  const detail = await loadFlowDetail(tx, workspaceId, flowId);
  if (!detail) throw new NotFound(FLOW_STORAGE_COPY.notFound);
  return detail;
}

const userOf = (tenant: TenantCtx): UserId | null => tenant.userId ?? null;

/**
 * Creates a flow as a draft (FR-60, build-pages §2.1). The builder sends the starting draft, for
 * example `blankFlowDraft(trigger)`. Needs `flows:write`.
 */
export async function createFlow(
  actor: FlowActor,
  workspaceId: WorkspaceId,
  input: CreateFlowInput,
): Promise<FlowDetail> {
  assertFlowAccess(actor, workspaceId, 'flows:write');
  const { name, description, draft } = parseInput(
    createFlowSchema,
    input,
    'The flow could not be created. Fix the fields listed in errors and try again.',
  );
  const hash = draftHash(draft);
  const { tenant } = actor;
  return span('flow.create', { orgId: tenant.orgId, workspaceId }, () =>
    withTenant(tenant, async (tx) => {
      const id = newId('flw');
      await tx.insert(flows).values({
        id,
        orgId: tenant.orgId,
        workspaceId,
        name,
        description: description ?? '',
        draft,
        draftHash: hash,
        createdBy: userOf(tenant),
      });
      return detailOrThrow(tx, workspaceId, id);
    }),
  );
}

/**
 * Saves the builder draft (FR-65) and, when given, the name and description. Succeeds only if
 * `expectedRevision` is the stored revision; otherwise Conflict with the D-30 copy, so the editor
 * reloads instead of overwriting someone else's work. Needs `flows:write`.
 */
export async function saveFlowDraft(
  actor: FlowActor,
  workspaceId: WorkspaceId,
  flowId: string,
  input: SaveFlowDraftInput,
): Promise<FlowDetail> {
  assertFlowAccess(actor, workspaceId, 'flows:write');
  assertFlowId(flowId);
  const { expectedRevision, draft, name, description } = parseInput(
    saveFlowDraftSchema,
    input,
    FLOW_STORAGE_COPY.draftInvalid,
  );
  const hash = draftHash(draft);
  const { tenant } = actor;
  return span('flow.save_draft', { orgId: tenant.orgId, workspaceId }, () =>
    withTenant(tenant, async (tx) => {
      const updated = await tx
        .update(flows)
        .set({
          draft,
          draftHash: hash,
          draftRevision: sql`${flows.draftRevision} + 1`,
          ...(name === undefined ? {} : { name }),
          ...(description === undefined ? {} : { description }),
        })
        .where(
          and(
            eq(flows.id, flowId),
            eq(flows.workspaceId, workspaceId),
            isNull(flows.deletedAt),
            eq(flows.draftRevision, expectedRevision),
          ),
        )
        .returning({ id: flows.id });
      if (updated.length === 0) {
        // Either the flow is gone or someone saved first: tell them apart for the editor.
        await lockFlow(tx, workspaceId, flowId);
        throw new Conflict(FLOW_STORAGE_COPY.draftConflict);
      }
      return detailOrThrow(tx, workspaceId, flowId);
    }),
  );
}

/**
 * Publishes the draft as the next version (FR-66): validates it, stores the normalised definition
 * with its hash, updates the routing index and writes `flow.published`. A draft flow becomes
 * active; a paused flow stays paused. Runs in flight keep their pinned version. Needs
 * `flows:publish`.
 */
export async function publishFlow(
  actor: FlowActor,
  workspaceId: WorkspaceId,
  flowId: string,
  input: PublishFlowInput,
): Promise<PublishedFlow> {
  assertFlowAccess(actor, workspaceId, 'flows:publish');
  assertFlowId(flowId);
  const { expectedRevision, note } = parseInput(
    publishFlowSchema,
    input,
    'The flow could not be published. Fix the fields listed in errors and try again.',
  );
  const { tenant } = actor;
  return span('flow.publish', { orgId: tenant.orgId, workspaceId }, () =>
    withTenant(tenant, async (tx) => {
      const flow = await lockFlow(tx, workspaceId, flowId);
      assertRevision(flow, expectedRevision);

      // FR-64 and FR-34 against the workspace: errors block publish, warnings do not (D-145).
      const context = await loadFlowValidationContext(
        tx,
        tenant.orgId,
        workspaceId,
        flow.draft,
        flowId,
      );
      const validation = validateFlow(flow.draft, context);
      if (!validation.ok || !validation.definition) {
        throw new ValidationFailed(
          FLOW_STORAGE_COPY.publishInvalid,
          flowErrorsAsFieldIssues(validation),
        );
      }
      const definition: FlowDefinition = normaliseFlowDefinition(validation.definition);
      const definitionHash = flowJsonHash(definition);

      if (flow.currentVersion !== null) {
        const [live] = await tx
          .select({ hash: flowVersions.definitionHash })
          .from(flowVersions)
          .where(
            and(eq(flowVersions.flowId, flowId), eq(flowVersions.version, flow.currentVersion)),
          );
        if (live?.hash === definitionHash) {
          throw new Conflict(FLOW_STORAGE_COPY.nothingToPublish(flow.currentVersion));
        }
      }

      const version = (flow.currentVersion ?? 0) + 1;
      const [stored] = await tx
        .insert(flowVersions)
        .values({
          flowId,
          version,
          orgId: tenant.orgId,
          workspaceId,
          definition,
          definitionHash,
          note,
          publishedBy: userOf(tenant),
        })
        .returning();
      if (!stored) throw new Error('Inserting the flow version returned no row.');

      const { trigger } = definition;
      const routing = {
        version,
        kind: trigger.kind,
        name: trigger.name,
        contractId: trigger.contractId === undefined ? null : parseId('ctr', trigger.contractId),
        cron: trigger.cron ?? null,
        filter: trigger.filter?.trim() ? trigger.filter : null,
      } as const;
      await tx
        .insert(flowTriggers)
        .values({ flowId, orgId: tenant.orgId, workspaceId, ...routing })
        .onConflictDoUpdate({
          target: flowTriggers.flowId,
          // ADR 0010: a new or changed schedule starts now; an unchanged one keeps its place.
          set: {
            ...routing,
            scheduledThrough: sql`case when ${flowTriggers.cron} = ${routing.cron} then ${flowTriggers.scheduledThrough} else now() end`,
          },
        });

      // The draft becomes the stored (normalised) definition, so "Unpublished changes" clears.
      const draftChanged = definitionHash !== flow.draftHash;
      await tx
        .update(flows)
        .set({
          currentVersion: version,
          status: flow.status === 'draft' ? 'active' : flow.status,
          ...(draftChanged
            ? {
                draft: definition,
                draftHash: definitionHash,
                draftRevision: flow.draftRevision + 1,
              }
            : {}),
        })
        .where(eq(flows.id, flowId));

      await append(tx, tenant, {
        workspaceId,
        type: 'flow.published',
        actor: tenant.actor,
        subject: { kind: 'flow', id: flowId },
        // D-95: the note may name people, so it stays in the (redactable) payload.
        summary: `${flow.name} v${version} published`,
        payload: { version, nodes: definition.nodes.length, definitionHash, note },
      });

      const detail = await detailOrThrow(tx, workspaceId, flowId);
      return { flow: detail, version: toVersionSummary(stored, version) };
    }),
  );
}

/**
 * Restores a published version into the draft (FR-68). The flow stays on its live version until
 * the draft is published again. Needs `flows:write` and the current draft revision.
 */
export async function restoreFlowVersion(
  actor: FlowActor,
  workspaceId: WorkspaceId,
  flowId: string,
  input: RestoreFlowVersionInput,
): Promise<FlowDetail> {
  assertFlowAccess(actor, workspaceId, 'flows:write');
  assertFlowId(flowId);
  const { expectedRevision, version } = parseInput(
    restoreFlowVersionSchema,
    input,
    'The version could not be restored. Fix the fields listed in errors and try again.',
  );
  const { tenant } = actor;
  return span('flow.restore_version', { orgId: tenant.orgId, workspaceId }, () =>
    withTenant(tenant, async (tx) => {
      const flow = await lockFlow(tx, workspaceId, flowId);
      assertRevision(flow, expectedRevision);
      const [stored] = await tx
        .select({ definition: flowVersions.definition, hash: flowVersions.definitionHash })
        .from(flowVersions)
        .where(and(eq(flowVersions.flowId, flowId), eq(flowVersions.version, version)));
      if (!stored) throw new NotFound(FLOW_STORAGE_COPY.versionNotFound);
      await tx
        .update(flows)
        .set({
          draft: stored.definition,
          draftHash: stored.hash,
          draftRevision: flow.draftRevision + 1,
        })
        .where(eq(flows.id, flowId));
      return detailOrThrow(tx, workspaceId, flowId);
    }),
  );
}

/** Pauses (`paused: true`) or resumes an active or paused flow (FR-69); writes the ledger. */
async function setPaused(
  actor: FlowActor,
  workspaceId: WorkspaceId,
  flowId: string,
  paused: boolean,
): Promise<FlowDetail> {
  assertFlowAccess(actor, workspaceId, 'flows:write');
  assertFlowId(flowId);
  const { tenant } = actor;
  return span(paused ? 'flow.pause' : 'flow.resume', { orgId: tenant.orgId, workspaceId }, () =>
    withTenant(tenant, async (tx) => {
      const flow = await lockFlow(tx, workspaceId, flowId);
      if (flow.status === 'draft') throw new Conflict(FLOW_STORAGE_COPY.pauseDraft);
      if (paused && flow.status === 'paused') throw new Conflict(FLOW_STORAGE_COPY.alreadyPaused);
      if (!paused && flow.status === 'active') throw new Conflict(FLOW_STORAGE_COPY.notPaused);
      await tx
        .update(flows)
        .set({ status: paused ? 'paused' : 'active' })
        .where(eq(flows.id, flowId));
      // ADR 0010: times that passed while the flow was paused are not caught up.
      if (!paused) await restartSchedules(tx, eq(flowTriggers.flowId, flow.id));
      await append(tx, tenant, {
        workspaceId,
        type: paused ? 'flow.paused' : 'flow.resumed',
        actor: tenant.actor,
        subject: { kind: 'flow', id: flowId },
        summary: `${flow.name} ${paused ? 'paused' : 'resumed'}`,
        payload: { version: flow.currentVersion },
      });
      return detailOrThrow(tx, workspaceId, flowId);
    }),
  );
}

/** New events stop starting runs; runs in flight carry on (build-pages §2.2). `flows:write`. */
export function pauseFlow(
  actor: FlowActor,
  workspaceId: WorkspaceId,
  flowId: string,
): Promise<FlowDetail> {
  return setPaused(actor, workspaceId, flowId, true);
}

/** Matching events start runs again (build-pages §2.2). `flows:write`. */
export function resumeFlow(
  actor: FlowActor,
  workspaceId: WorkspaceId,
  flowId: string,
): Promise<FlowDetail> {
  return setPaused(actor, workspaceId, flowId, false);
}

const COPY_SUFFIX = ' (copy)';

/**
 * Copies a flow as a new draft named "{name} (copy)" with the source's draft, settings and
 * description and no versions (FR-69, build-pages §2.3). No ledger entry. Needs `flows:write`.
 */
export async function duplicateFlow(
  actor: FlowActor,
  workspaceId: WorkspaceId,
  flowId: string,
): Promise<FlowDetail> {
  assertFlowAccess(actor, workspaceId, 'flows:write');
  assertFlowId(flowId);
  const { tenant } = actor;
  return span('flow.duplicate', { orgId: tenant.orgId, workspaceId }, () =>
    withTenant(tenant, async (tx) => {
      const [source] = await tx
        .select({
          name: flows.name,
          description: flows.description,
          draft: flows.draft,
          draftHash: flows.draftHash,
        })
        .from(flows)
        .where(
          and(eq(flows.id, flowId), eq(flows.workspaceId, workspaceId), isNull(flows.deletedAt)),
        );
      if (!source) throw new NotFound(FLOW_STORAGE_COPY.notFound);
      const base = source.name.slice(0, FLOW_STORAGE_LIMITS.nameMax - COPY_SUFFIX.length).trim();
      const id = newId('flw');
      await tx.insert(flows).values({
        id,
        orgId: tenant.orgId,
        workspaceId,
        name: `${base}${COPY_SUFFIX}`,
        description: source.description,
        draft: source.draft,
        draftHash: source.draftHash,
        createdBy: userOf(tenant),
      });
      return detailOrThrow(tx, workspaceId, id);
    }),
  );
}

/**
 * Deletes a flow (FR-69, D-12): a soft delete that keeps its versions, runs and ledger entries
 * and removes it from lists and routing. The caller must repeat the flow name (typed
 * confirmation). Writes `flow.deleted`. Needs `flows:write`.
 */
export async function deleteFlow(
  actor: FlowActor,
  workspaceId: WorkspaceId,
  flowId: string,
  input: DeleteFlowInput,
  deps: FlowDeps = {},
): Promise<void> {
  assertFlowAccess(actor, workspaceId, 'flows:write');
  assertFlowId(flowId);
  const { confirmName } = parseInput(deleteFlowSchema, input, FLOW_STORAGE_COPY.confirmName);
  const now = (deps.now ?? (() => new Date()))();
  const { tenant } = actor;
  await span('flow.delete', { orgId: tenant.orgId, workspaceId }, () =>
    withTenant(tenant, async (tx) => {
      const flow = await lockFlow(tx, workspaceId, flowId);
      if (confirmName.trim() !== flow.name) {
        throw new ValidationFailed(FLOW_STORAGE_COPY.confirmName, [
          { path: 'confirmName', message: FLOW_STORAGE_COPY.confirmName },
        ]);
      }
      await tx.delete(flowTriggers).where(eq(flowTriggers.flowId, flowId));
      await tx
        .update(flows)
        .set({ deletedAt: now.toISOString(), deletedBy: userOf(tenant) })
        .where(eq(flows.id, flowId));
      await append(tx, tenant, {
        workspaceId,
        type: 'flow.deleted',
        actor: tenant.actor,
        subject: { kind: 'flow', id: flowId },
        summary: `${flow.name} deleted`,
        payload: { version: flow.currentVersion },
      });
    }),
  );
}
