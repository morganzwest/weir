// Core tenancy tables (SPEC §10, FR-01, FR-02). Row level security, grants and the updated_at
// trigger are hand-written in the migrations (migrations/0000_*.sql, 0002_*.sql); see BUILD_PLAN
// §3.1. Timestamps are ISO 8601 strings in UTC (D-58).

import { sql } from 'drizzle-orm';
import {
  type AnyPgColumn,
  boolean,
  check,
  foreignKey,
  index,
  pgTable,
  text,
  unique,
  uniqueIndex,
} from 'drizzle-orm/pg-core';
import type { InvitationId, MemberId, OrgId, UserId, WorkspaceId } from '../ids';
import { users } from './auth';
import { typeIdCheck as idCheck, isoTimestamp, timestamps } from './columns';

/** Tenant root. RLS: the organisation in `app.org_id`, plus read access for its members (D-81). */
export const organisations = pgTable(
  'organisations',
  {
    id: text('id').$type<OrgId>().primaryKey(),
    name: text('name').notNull(),
    slug: text('slug').notNull().unique('organisations_slug_unique'),
    // D-01: one region for now; the check constraint widens when a region ships.
    region: text('region').notNull().default('uk'),
    // D-42: trial | team | business | enterprise.
    plan: text('plan').notNull().default('trial'),
    timeZone: text('time_zone').notNull().default('Europe/London'),
    // FR-10: two-factor is required by default.
    requireMfa: boolean('require_mfa').notNull().default(true),
    ssoEnforced: boolean('sso_enforced').notNull().default(false),
    /**
     * D-09: the workspace whose ledger chain holds organisation-level entries ("Production" at
     * sign-up). Null only inside the sign-up transaction, between the organisation and workspace
     * inserts. The composite foreign key keeps it inside the same organisation and stops the
     * workspace being deleted while it is primary.
     */
    primaryWorkspaceId: text('primary_workspace_id').$type<WorkspaceId>(),
    /** Better Auth organization plugin fields (D-81). Unused by the console in v1. */
    logo: text('logo'),
    metadata: text('metadata'),
    ...timestamps(),
  },
  (t) => [
    idCheck('organisations_id_check', 'id', 'org'),
    check('organisations_region_check', sql`${t.region} in ('uk')`),
    check(
      'organisations_plan_check',
      sql`${t.plan} in ('trial', 'team', 'business', 'enterprise')`,
    ),
    foreignKey({
      name: 'organisations_primary_workspace_fk',
      columns: [t.primaryWorkspaceId, t.id],
      foreignColumns: [workspaceIdColumn(), workspaceOrgIdColumn()],
    }).onDelete('restrict'),
  ],
);

// Declared as functions so the organisations ↔ workspaces cycle does not defeat type inference.
function workspaceIdColumn(): AnyPgColumn {
  return workspaces.id;
}
function workspaceOrgIdColumn(): AnyPgColumn {
  return workspaces.orgId;
}

/** Workspaces of an organisation (FR-02). RLS: every workspace of the organisation in `app.org_id`. */
export const workspaces = pgTable(
  'workspaces',
  {
    id: text('id').$type<WorkspaceId>().primaryKey(),
    orgId: text('org_id')
      .$type<OrgId>()
      .notNull()
      .references((): AnyPgColumn => organisations.id, { onDelete: 'restrict' }),
    name: text('name').notNull(),
    description: text('description'),
    /**
     * T7.9: set when the workspace is archived (D-159). An archived workspace leaves the switcher
     * and the console, and the gateway refuses its events; its data stays. Never the primary one.
     */
    archivedAt: isoTimestamp('archived_at'),
    ...timestamps(),
  },
  (t) => [
    idCheck('workspaces_id_check', 'id', 'ws'),
    idCheck('workspaces_org_id_check', 'org_id', 'org'),
    index('workspaces_org_id_idx').on(t.orgId, t.createdAt),
    // Target of organisations_primary_workspace_fk (workspace and organisation must match).
    unique('workspaces_id_org_id_unique').on(t.id, t.orgId),
  ],
);

/**
 * Organisation memberships (SPEC §10 `members`, FR-01, FR-14). Also the Better Auth organization
 * plugin's `member` model (D-81). RLS: rows of `app.org_id`, plus a user's own rows in any
 * organisation (`app.user_id`) so the switcher can list them (FR-03).
 */
export const members = pgTable(
  'members',
  {
    id: text('id').$type<MemberId>().primaryKey(),
    orgId: text('org_id')
      .$type<OrgId>()
      .notNull()
      .references(() => organisations.id, { onDelete: 'cascade' }),
    userId: text('user_id')
      .$type<UserId>()
      .notNull()
      .references(() => users.id, { onDelete: 'cascade' }),
    /** One of ORG_ROLES in @weir/schemas. */
    role: text('role').notNull(),
    /** One of MEMBER_STATUSES in @weir/schemas. */
    status: text('status').notNull().default('active'),
    invitedBy: text('invited_by')
      .$type<UserId>()
      .references(() => users.id, { onDelete: 'set null' }),
    ...timestamps(),
  },
  (t) => [
    idCheck('members_id_check', 'id', 'mem'),
    idCheck('members_org_id_check', 'org_id', 'org'),
    check(
      'members_role_check',
      sql`${t.role} in ('owner', 'admin', 'builder', 'approver', 'viewer')`,
    ),
    check('members_status_check', sql`${t.status} in ('active', 'invited', 'suspended')`),
    uniqueIndex('members_org_id_user_id_unique').on(t.orgId, t.userId),
    index('members_user_id_idx').on(t.userId),
  ],
);

/**
 * Invitations (FR-14; the Better Auth organization plugin's `invitation` model, D-81), written by
 * the members service (T7.5). RLS on `app.org_id`; the anonymous accept page finds its row through
 * invitation_lookup() (migration 0032, D-163).
 */
export const invitations = pgTable(
  'invitations',
  {
    id: text('id').$type<InvitationId>().primaryKey(),
    orgId: text('org_id')
      .$type<OrgId>()
      .notNull()
      .references(() => organisations.id, { onDelete: 'cascade' }),
    email: text('email').notNull(),
    role: text('role').notNull(),
    status: text('status').notNull().default('pending'),
    inviterId: text('inviter_id')
      .$type<UserId>()
      .notNull()
      .references(() => users.id, { onDelete: 'cascade' }),
    expiresAt: isoTimestamp('expires_at').notNull(),
    /**
     * SHA-256 (hex) of the link's secret (T7.5, D-163). Null until the invite email is sent: the
     * sign-up wizard's invitations wait for the owner to verify their email. A resend replaces it.
     */
    tokenHash: text('token_hash'),
    /** When the last invite email was sent (resend cool-down, D-163). Null until sent. */
    sentAt: isoTimestamp('sent_at'),
    ...timestamps(),
  },
  (t) => [
    idCheck('invitations_id_check', 'id', 'inv'),
    uniqueIndex('invitations_token_hash_unique').on(t.tokenHash),
    check('invitations_token_hash_check', sql`${t.tokenHash} ~ '^[0-9a-f]{64}$'`),
    idCheck('invitations_org_id_check', 'org_id', 'org'),
    check(
      'invitations_role_check',
      sql`${t.role} in ('owner', 'admin', 'builder', 'approver', 'viewer')`,
    ),
    check(
      'invitations_status_check',
      sql`${t.status} in ('pending', 'accepted', 'rejected', 'canceled')`,
    ),
    index('invitations_org_id_idx').on(t.orgId, t.createdAt),
  ],
);
