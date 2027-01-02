// Flow storage (SPEC §10 `flows`, `flow_versions`, `flow_triggers`; FR-60, FR-65, FR-66, FR-68,
// FR-69; D-12, D-101). Row level security, grants, the updated_at triggers and the immutability
// and soft-delete guards are hand-written in the migration (migrations/0005_*.sql); see
// BUILD_PLAN §3.1.
//
// - `flows` holds the editable draft (FR-65, optimistic concurrency on `draft_revision`) and the
//   pointer to the live version. Deleting a flow is a soft delete (`deleted_at`, D-12).
// - `flow_versions` is append-only: each publish stores the normalised §6.3 definition and its
//   `definition_hash` (FR-66). Runs pin `(flow_id, version)` (FR-70).
// - `flow_triggers` is the routing index (SPEC §10): one row per published flow that is not
//   deleted, copied from the live version's trigger. The router joins `flows` for the status.
//
// The JSONB columns are parsed with `flowDraftSchema` / `flowDefinitionSchema` (@weir/schemas)
// at the service boundary (CONVENTIONS §6).

import { sql } from 'drizzle-orm';
import {
  type AnyPgColumn,
  check,
  foreignKey,
  index,
  integer,
  jsonb,
  pgTable,
  primaryKey,
  text,
  unique,
} from 'drizzle-orm/pg-core';
import type { ContractId, FlowId, OrgId, UserId, WorkspaceId } from '../ids';
import { users } from './auth';
import { typeIdCheck as idCheck, isoTimestamp, timestamps } from './columns';
import { organisations, workspaces } from './core';

const HEX_SHA256 = '^[0-9a-f]{64}$';

// Declared as functions so the flows <-> flow_versions cycle does not defeat type inference.
function versionFlowIdColumn(): AnyPgColumn {
  return flowVersions.flowId;
}
function versionNumberColumn(): AnyPgColumn {
  return flowVersions.version;
}

/** Flows of a workspace (FR-60). RLS: rows of `app.org_id` in `app.workspace_ids`. */
export const flows = pgTable(
  'flows',
  {
    id: text('id').$type<FlowId>().primaryKey(),
    orgId: text('org_id')
      .$type<OrgId>()
      .notNull()
      .references(() => organisations.id, { onDelete: 'restrict' }),
    workspaceId: text('workspace_id').$type<WorkspaceId>().notNull(),
    name: text('name').notNull(),
    description: text('description').notNull().default(''),
    /** FR-60: `draft` until the first publish, then `active` or `paused`. */
    status: text('status').$type<'draft' | 'active' | 'paused'>().notNull().default('draft'),
    /** The live version; null until the first publish (D-101). */
    currentVersion: integer('current_version'),
    /** FR-65 builder draft (`flowDraftSchema`). */
    draft: jsonb('draft').$type<Record<string, unknown>>().notNull(),
    /** FR-65: bumped by every change to the draft or the flow's name and description. */
    draftRevision: integer('draft_revision').notNull().default(1),
    /** sha256_hex(JCS(draft)); equals the live `definition_hash` when nothing is unpublished. */
    draftHash: text('draft_hash').notNull(),
    createdBy: text('created_by')
      .$type<UserId>()
      .references(() => users.id, { onDelete: 'set null' }),
    /** D-12 soft delete: the row stays so runs, approvals and the ledger keep resolving. */
    deletedAt: isoTimestamp('deleted_at'),
    deletedBy: text('deleted_by')
      .$type<UserId>()
      .references(() => users.id, { onDelete: 'set null' }),
    ...timestamps(),
  },
  (t) => [
    idCheck('flows_id_check', 'id', 'flw'),
    idCheck('flows_org_id_check', 'org_id', 'org'),
    idCheck('flows_workspace_id_check', 'workspace_id', 'ws'),
    idCheck('flows_created_by_check', 'created_by', 'usr'),
    idCheck('flows_deleted_by_check', 'deleted_by', 'usr'),
    foreignKey({
      name: 'flows_workspace_fk',
      columns: [t.workspaceId, t.orgId],
      foreignColumns: [workspaces.id, workspaces.orgId],
    }).onDelete('restrict'),
    foreignKey({
      name: 'flows_current_version_fk',
      columns: [t.id, t.currentVersion],
      foreignColumns: [versionFlowIdColumn(), versionNumberColumn()],
    }).onDelete('restrict'),
    // Target of the composite foreign keys below: a version or trigger row stays in its flow's
    // workspace.
    unique('flows_id_workspace_id_unique').on(t.id, t.workspaceId),
    // D-12: lists, routing and pickers only ever read flows that are not deleted.
    index('flows_workspace_idx')
      .on(t.workspaceId, t.updatedAt.desc())
      .where(sql`${t.deletedAt} is null`),
    index('flows_org_id_idx').on(t.orgId),
    check('flows_name_check', sql`length(${t.name}) between 1 and 100`),
    check('flows_description_check', sql`length(${t.description}) <= 500`),
    check('flows_status_check', sql`${t.status} in ('draft', 'active', 'paused')`),
    // A flow is a draft exactly while nothing is published (FR-60, FR-66).
    check(
      'flows_current_version_check',
      sql`(${t.status} = 'draft') = (${t.currentVersion} is null) and coalesce(${t.currentVersion}, 1) >= 1`,
    ),
    check('flows_draft_revision_check', sql`${t.draftRevision} >= 1`),
    check('flows_draft_object_check', sql`jsonb_typeof(${t.draft}) = 'object'`),
    check('flows_draft_hash_check', sql.raw(`"draft_hash" ~ '${HEX_SHA256}'`)),
    // `deleted_by` may be null on a deleted flow (the user may be gone), never set on a live one.
    check('flows_deleted_check', sql`${t.deletedBy} is null or ${t.deletedAt} is not null`),
  ],
);

/** Immutable published versions (FR-66, FR-68). RLS: rows of `app.org_id` in `app.workspace_ids`. */
export const flowVersions = pgTable(
  'flow_versions',
  {
    flowId: text('flow_id').$type<FlowId>().notNull(),
    version: integer('version').notNull(),
    orgId: text('org_id')
      .$type<OrgId>()
      .notNull()
      .references(() => organisations.id, { onDelete: 'restrict' }),
    workspaceId: text('workspace_id').$type<WorkspaceId>().notNull(),
    /** Normalised §6.3 definition (`flowDefinitionSchema`, `normaliseFlowDefinition`). */
    definition: jsonb('definition').$type<Record<string, unknown>>().notNull(),
    /** sha256_hex(JCS(definition)) (FR-66, Appendix A build#13). */
    definitionHash: text('definition_hash').notNull(),
    /** FR-66 change note, '' when none was given. May name people, so it is never copied into a
     * ledger summary (D-95). */
    note: text('note').notNull(),
    publishedBy: text('published_by')
      .$type<UserId>()
      .references(() => users.id, { onDelete: 'set null' }),
    ...timestamps(),
  },
  (t) => [
    primaryKey({ name: 'flow_versions_pkey', columns: [t.flowId, t.version] }),
    idCheck('flow_versions_flow_id_check', 'flow_id', 'flw'),
    idCheck('flow_versions_org_id_check', 'org_id', 'org'),
    idCheck('flow_versions_workspace_id_check', 'workspace_id', 'ws'),
    idCheck('flow_versions_published_by_check', 'published_by', 'usr'),
    foreignKey({
      name: 'flow_versions_flow_fk',
      columns: [t.flowId, t.workspaceId],
      foreignColumns: [flows.id, flows.workspaceId],
    }).onDelete('restrict'),
    foreignKey({
      name: 'flow_versions_workspace_fk',
      columns: [t.workspaceId, t.orgId],
      foreignColumns: [workspaces.id, workspaces.orgId],
    }).onDelete('restrict'),
    index('flow_versions_workspace_idx').on(t.workspaceId, t.createdAt.desc()),
    index('flow_versions_org_id_idx').on(t.orgId),
    check('flow_versions_version_check', sql`${t.version} >= 1`),
    check('flow_versions_definition_object_check', sql`jsonb_typeof(${t.definition}) = 'object'`),
    check('flow_versions_definition_hash_check', sql.raw(`"definition_hash" ~ '${HEX_SHA256}'`)),
    check('flow_versions_note_check', sql`length(${t.note}) <= 500`),
  ],
);

/**
 * Routing index (SPEC §10 `flow_triggers`, D-13, D-14): the live version's trigger of every
 * published flow that is not deleted. RLS: rows of `app.org_id` in `app.workspace_ids`.
 */
export const flowTriggers = pgTable(
  'flow_triggers',
  {
    flowId: text('flow_id').$type<FlowId>().primaryKey(),
    orgId: text('org_id')
      .$type<OrgId>()
      .notNull()
      .references(() => organisations.id, { onDelete: 'restrict' }),
    workspaceId: text('workspace_id').$type<WorkspaceId>().notNull(),
    /** The version this trigger was copied from (the flow's `current_version`). */
    version: integer('version').notNull(),
    /** D-245: `flow` is "Called by a flow", started only by a Run flow or For each step. */
    kind: text('kind').$type<'contract' | 'event' | 'webhook' | 'schedule' | 'flow'>().notNull(),
    /** Event name: the contract name, event name, webhook event name or `schedule.<slug>`. */
    name: text('name').notNull(),
    contractId: text('contract_id').$type<ContractId>(),
    cron: text('cron'),
    /** D-14 filter, evaluated by the router; null when the trigger has none. */
    filter: text('filter'),
    /** ADR 0010: the schedule's times up to here are dealt with. Only kind `schedule` uses it. */
    scheduledThrough: isoTimestamp('scheduled_through').notNull().default(sql`now()`),
    ...timestamps(),
  },
  (t) => [
    idCheck('flow_triggers_flow_id_check', 'flow_id', 'flw'),
    idCheck('flow_triggers_org_id_check', 'org_id', 'org'),
    idCheck('flow_triggers_workspace_id_check', 'workspace_id', 'ws'),
    idCheck('flow_triggers_contract_id_check', 'contract_id', 'ctr'),
    foreignKey({
      name: 'flow_triggers_flow_fk',
      columns: [t.flowId, t.workspaceId],
      foreignColumns: [flows.id, flows.workspaceId],
    }).onDelete('cascade'),
    foreignKey({
      name: 'flow_triggers_version_fk',
      columns: [t.flowId, t.version],
      foreignColumns: [flowVersions.flowId, flowVersions.version],
    }).onDelete('restrict'),
    foreignKey({
      name: 'flow_triggers_workspace_fk',
      columns: [t.workspaceId, t.orgId],
      foreignColumns: [workspaces.id, workspaces.orgId],
    }).onDelete('restrict'),
    // Router lookups (T2.3): accepted event name, and contract calls by contract.
    index('flow_triggers_workspace_name_idx').on(t.workspaceId, t.name),
    index('flow_triggers_workspace_contract_idx')
      .on(t.workspaceId, t.contractId)
      .where(sql`${t.contractId} is not null`),
    // schedule.tick (§7.3) scans schedule triggers only.
    index('flow_triggers_schedule_idx')
      .on(t.orgId, t.workspaceId)
      .where(sql`${t.kind} = 'schedule'`),
    check('flow_triggers_version_check', sql`${t.version} >= 1`),
    check(
      'flow_triggers_kind_check',
      sql`${t.kind} in ('contract', 'event', 'webhook', 'schedule', 'flow')`,
    ),
    check('flow_triggers_name_check', sql`length(${t.name}) between 1 and 200`),
    check(
      'flow_triggers_contract_check',
      sql`(${t.kind} = 'contract') = (${t.contractId} is not null)`,
    ),
    check('flow_triggers_cron_check', sql`(${t.kind} = 'schedule') = (${t.cron} is not null)`),
    check(
      'flow_triggers_filter_check',
      sql`${t.filter} is null or length(${t.filter}) between 1 and 2000`,
    ),
  ],
);
