// Agent versions (D-261): one immutable row per saved change to an agent's configuration, with a
// version number per agent, the snapshot of everything a turn or step of the agent reads, what
// made it (a save, an access change, a restore, a duplicate), an optional change note and its
// author. Row level security, grants (insert and select only: versions are never changed or
// deleted) and the backfill that gives existing agents version 1 are hand-written in the migration
// (migrations/0047_agent_versions.sql).
//
// The snapshot is parsed with `agentSnapshotSchema` (@weir/schemas) at the service boundary
// (CONVENTIONS §6). The note may name people, so it is never copied into a ledger summary (D-95).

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
} from 'drizzle-orm/pg-core';
import type { AgentId, OrgId, UserId, WorkspaceId } from '../ids';
import { agents } from './agents';
import { users } from './auth';
import { typeIdCheck as idCheck, timestamps } from './columns';
import { organisations, workspaces } from './core';

/** What made a version (`AGENT_VERSION_CHANGES` in @weir/schemas). */
export const AGENT_VERSION_CHANGE_VALUES = [
  'initial',
  'created',
  'configuration',
  'access',
  'restored',
  'duplicated',
] as const;

const list = (values: readonly string[]) => values.map((v) => `'${v}'`).join(', ');

/** Versions of a workspace's agents. RLS: rows of `app.org_id` in `app.workspace_ids`. */
export const agentVersions = pgTable(
  'agent_versions',
  {
    agentId: text('agent_id').$type<AgentId>().notNull(),
    /** 1, 2, 3 … per agent; the highest is the agent's current configuration. */
    version: integer('version').notNull(),
    orgId: text('org_id')
      .$type<OrgId>()
      .notNull()
      .references(() => organisations.id, { onDelete: 'restrict' }),
    workspaceId: text('workspace_id').$type<WorkspaceId>().notNull(),
    /** `agentSnapshotSchema`: model settings and prompt or rules, style, knowledge, grants, events. */
    snapshot: jsonb('snapshot').$type<Record<string, unknown>>().notNull(),
    change: text('change').$type<(typeof AGENT_VERSION_CHANGE_VALUES)[number]>().notNull(),
    /** Optional change note. May name people (D-95). */
    note: text('note'),
    /** The version a `restored` version copied. */
    restoredFrom: integer('restored_from'),
    /** The agent a `duplicated` version 1 was copied from (same workspace). */
    sourceAgentId: text('source_agent_id').$type<AgentId>(),
    createdBy: text('created_by')
      .$type<UserId>()
      .references(() => users.id, { onDelete: 'set null' }),
    ...timestamps(),
  },
  (t) => [
    primaryKey({ name: 'agent_versions_pkey', columns: [t.agentId, t.version] }),
    idCheck('agent_versions_agent_id_check', 'agent_id', 'ag'),
    idCheck('agent_versions_org_id_check', 'org_id', 'org'),
    idCheck('agent_versions_workspace_id_check', 'workspace_id', 'ws'),
    idCheck('agent_versions_source_agent_id_check', 'source_agent_id', 'ag'),
    idCheck('agent_versions_created_by_check', 'created_by', 'usr'),
    // Agents are soft-deleted (D-12), so their versions keep resolving.
    foreignKey({
      name: 'agent_versions_agent_fk',
      columns: [t.agentId, t.workspaceId],
      foreignColumns: [agents.id, agents.workspaceId],
    }).onDelete('restrict'),
    foreignKey({
      name: 'agent_versions_source_agent_fk',
      columns: [t.sourceAgentId, t.workspaceId],
      foreignColumns: [agents.id, agents.workspaceId],
    }).onDelete('restrict'),
    foreignKey({
      name: 'agent_versions_workspace_fk',
      columns: [t.workspaceId, t.orgId],
      foreignColumns: [workspaces.id, workspaces.orgId],
    }).onDelete('restrict'),
    index('agent_versions_org_id_idx').on(t.orgId),
    check('agent_versions_version_check', sql`${t.version} >= 1`),
    check('agent_versions_snapshot_check', sql`jsonb_typeof(${t.snapshot}) = 'object'`),
    check(
      'agent_versions_change_check',
      sql.raw(`"change" in (${list(AGENT_VERSION_CHANGE_VALUES)})`),
    ),
    check(
      'agent_versions_note_check',
      sql`${t.note} is null or length(${t.note}) between 1 and 500`,
    ),
    // A restore names an earlier version of the same agent; only a restore does.
    check(
      'agent_versions_restored_from_check',
      sql`(${t.change} = 'restored') = (${t.restoredFrom} is not null) and (${t.restoredFrom} is null or (${t.restoredFrom} >= 1 and ${t.restoredFrom} < ${t.version}))`,
    ),
    // Only a copy names its source, another agent, and a copy starts at version 1.
    check(
      'agent_versions_source_agent_check',
      sql`(${t.change} = 'duplicated') = (${t.sourceAgentId} is not null) and (${t.sourceAgentId} is null or (${t.sourceAgentId} <> ${t.agentId} and ${t.version} = 1))`,
    ),
  ],
);
