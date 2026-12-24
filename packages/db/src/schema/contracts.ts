// Contracts (SPEC §10 `contracts`, `contract_versions`, `agent_contracts`; FR-30..32, D-115).
// Row level security, grants, the updated_at triggers, the deferred current-version foreign key
// and the immutability guards are hand-written in the migration (migrations/0009_*.sql); see
// BUILD_PLAN §3.1.
//
// - `contracts` holds the immutable name, the live version and the unversioned risk tier,
//   approval policy and status (agents#18). Contracts are deprecated, never deleted.
// - `contract_versions` is append-only (FR-31): fields, the generated JSON Schema and its hash.
//   Earlier versions stay readable so callers that pin a version keep validating (D-115).
// - `agent_contracts` is the FR-32 grant list; its grantee is an agent of the same workspace
//   (foreign key added by T3.5, D-120).
//
// The JSONB columns are parsed with `contractFieldsSchema` (@weir/schemas) at the service
// boundary (CONVENTIONS §6).

import { sql } from 'drizzle-orm';
import {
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
import type { AgentId, ContractId, OrgId, UserId, WorkspaceId } from '../ids';
import { agents } from './agents';
import { users } from './auth';
import { typeIdCheck as idCheck, timestamps } from './columns';
import { organisations, workspaces } from './core';

const HEX_SHA256 = '^[0-9a-f]{64}$';
/** FR-21 event names; a contract is called by publishing an event of its name. */
const EVENT_NAME = '^[a-z0-9_]+(\\.[a-z0-9_]+)+$';

/** Contracts of a workspace (FR-30). RLS: rows of `app.org_id` in `app.workspace_ids`. */
export const contracts = pgTable(
  'contracts',
  {
    id: text('id').$type<ContractId>().primaryKey(),
    orgId: text('org_id')
      .$type<OrgId>()
      .notNull()
      .references(() => organisations.id, { onDelete: 'restrict' }),
    workspaceId: text('workspace_id').$type<WorkspaceId>().notNull(),
    /** FR-30: immutable (weir_app has no UPDATE on it). */
    name: text('name').notNull(),
    /** The live version; the migration adds a deferred foreign key to `contract_versions`. */
    currentVersion: integer('current_version').notNull(),
    risk: text('risk').$type<'low' | 'medium' | 'high'>().notNull(),
    approvalPolicy: text('approval_policy').notNull(),
    status: text('status').$type<'active' | 'deprecated'>().notNull().default('active'),
    createdBy: text('created_by')
      .$type<UserId>()
      .references(() => users.id, { onDelete: 'set null' }),
    ...timestamps(),
  },
  (t) => [
    idCheck('contracts_id_check', 'id', 'ctr'),
    idCheck('contracts_org_id_check', 'org_id', 'org'),
    idCheck('contracts_workspace_id_check', 'workspace_id', 'ws'),
    idCheck('contracts_created_by_check', 'created_by', 'usr'),
    foreignKey({
      name: 'contracts_workspace_fk',
      columns: [t.workspaceId, t.orgId],
      foreignColumns: [workspaces.id, workspaces.orgId],
    }).onDelete('restrict'),
    // SPEC §10: unique workspace_id + name. Also the gateway's lookup by event name.
    unique('contracts_workspace_name_unique').on(t.workspaceId, t.name),
    // Target of the composite foreign keys below: versions and grants stay in the workspace.
    unique('contracts_id_workspace_id_unique').on(t.id, t.workspaceId),
    index('contracts_org_id_idx').on(t.orgId),
    check('contracts_name_check', sql.raw(`length("name") <= 200 and "name" ~ '${EVENT_NAME}'`)),
    check('contracts_current_version_check', sql`${t.currentVersion} >= 1`),
    check('contracts_risk_check', sql`${t.risk} in ('low', 'medium', 'high')`),
    check('contracts_approval_policy_check', sql`length(${t.approvalPolicy}) between 1 and 200`),
    check('contracts_status_check', sql`${t.status} in ('active', 'deprecated')`),
  ],
);

/** Immutable published versions (FR-31). RLS: rows of `app.org_id` in `app.workspace_ids`. */
export const contractVersions = pgTable(
  'contract_versions',
  {
    contractId: text('contract_id').$type<ContractId>().notNull(),
    version: integer('version').notNull(),
    orgId: text('org_id')
      .$type<OrgId>()
      .notNull()
      .references(() => organisations.id, { onDelete: 'restrict' }),
    workspaceId: text('workspace_id').$type<WorkspaceId>().notNull(),
    title: text('title').notNull(),
    description: text('description').notNull().default(''),
    /** FR-30 fields (`contractFieldsSchema`). */
    fields: jsonb('fields').$type<unknown[]>().notNull(),
    /** `contractJsonSchema(name, fields)` (FR-22 #2, FR-33). */
    jsonSchema: jsonb('json_schema').$type<Record<string, unknown>>().notNull(),
    /** sha256_hex(JCS(json_schema)): the gateway's Ajv compile cache key (D-115). */
    schemaHash: text('schema_hash').notNull(),
    /** FR-31 change note. May name people, so it is never copied into a ledger summary (D-95). */
    note: text('note').notNull(),
    publishedBy: text('published_by')
      .$type<UserId>()
      .references(() => users.id, { onDelete: 'set null' }),
    ...timestamps(),
  },
  (t) => [
    primaryKey({ name: 'contract_versions_pkey', columns: [t.contractId, t.version] }),
    idCheck('contract_versions_contract_id_check', 'contract_id', 'ctr'),
    idCheck('contract_versions_org_id_check', 'org_id', 'org'),
    idCheck('contract_versions_workspace_id_check', 'workspace_id', 'ws'),
    idCheck('contract_versions_published_by_check', 'published_by', 'usr'),
    foreignKey({
      name: 'contract_versions_contract_fk',
      columns: [t.contractId, t.workspaceId],
      foreignColumns: [contracts.id, contracts.workspaceId],
    }).onDelete('restrict'),
    foreignKey({
      name: 'contract_versions_workspace_fk',
      columns: [t.workspaceId, t.orgId],
      foreignColumns: [workspaces.id, workspaces.orgId],
    }).onDelete('restrict'),
    index('contract_versions_org_id_idx').on(t.orgId),
    check('contract_versions_version_check', sql`${t.version} >= 1`),
    check('contract_versions_title_check', sql`length(${t.title}) between 1 and 120`),
    check('contract_versions_description_check', sql`length(${t.description}) <= 1000`),
    check(
      'contract_versions_fields_check',
      sql`jsonb_typeof(${t.fields}) = 'array' and jsonb_array_length(${t.fields}) between 1 and 50`,
    ),
    check('contract_versions_json_schema_check', sql`jsonb_typeof(${t.jsonSchema}) = 'object'`),
    check('contract_versions_schema_hash_check', sql.raw(`"schema_hash" ~ '${HEX_SHA256}'`)),
    check('contract_versions_note_check', sql`length(${t.note}) between 1 and 500`),
  ],
);

/**
 * FR-32 grants: the agents that may call a contract. RLS: rows of `app.org_id` in
 * `app.workspace_ids`. Rows are inserted and deleted, never updated.
 */
export const agentContracts = pgTable(
  'agent_contracts',
  {
    agentId: text('agent_id').$type<AgentId>().notNull(),
    contractId: text('contract_id').$type<ContractId>().notNull(),
    orgId: text('org_id')
      .$type<OrgId>()
      .notNull()
      .references(() => organisations.id, { onDelete: 'restrict' }),
    workspaceId: text('workspace_id').$type<WorkspaceId>().notNull(),
    grantedBy: text('granted_by')
      .$type<UserId>()
      .references(() => users.id, { onDelete: 'set null' }),
    ...timestamps(),
  },
  (t) => [
    primaryKey({ name: 'agent_contracts_pkey', columns: [t.agentId, t.contractId] }),
    idCheck('agent_contracts_agent_id_check', 'agent_id', 'ag'),
    idCheck('agent_contracts_contract_id_check', 'contract_id', 'ctr'),
    idCheck('agent_contracts_org_id_check', 'org_id', 'org'),
    idCheck('agent_contracts_workspace_id_check', 'workspace_id', 'ws'),
    idCheck('agent_contracts_granted_by_check', 'granted_by', 'usr'),
    foreignKey({
      name: 'agent_contracts_contract_fk',
      columns: [t.contractId, t.workspaceId],
      foreignColumns: [contracts.id, contracts.workspaceId],
    }).onDelete('restrict'),
    foreignKey({
      name: 'agent_contracts_workspace_fk',
      columns: [t.workspaceId, t.orgId],
      foreignColumns: [workspaces.id, workspaces.orgId],
    }).onDelete('restrict'),
    // T3.5 (D-120): the grantee is an agent of the same workspace. Added NOT VALID by migration
    // 0012, because grants made by ID before agents existed cannot be checked by an owner without
    // BYPASSRLS (D-55); new and changed rows are checked.
    foreignKey({
      name: 'agent_contracts_agent_fk',
      columns: [t.agentId, t.workspaceId],
      foreignColumns: [agents.id, agents.workspaceId],
    }).onDelete('restrict'),
    // The Access tab lists a contract's agents.
    index('agent_contracts_contract_idx').on(t.contractId),
    index('agent_contracts_org_id_idx').on(t.orgId),
  ],
);
