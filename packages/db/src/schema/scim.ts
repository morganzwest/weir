// SCIM 2.0 provisioning (FR-13, ADR 0003, D-158, T7.4). One organisation's bearer tokens, the
// SCIM identity of each provisioned membership, and the IdP's groups with their role mapping.
// RLS (tenant on `app.org_id`), grants and the pre-authentication lookup function
// `scim_token_lookup(prefix)` are hand-written in the migration.

import { sql } from 'drizzle-orm';
import { boolean, check, index, pgTable, primaryKey, text, uniqueIndex } from 'drizzle-orm/pg-core';
import type { MemberId, OrgId, ScimGroupId, ScimTokenId, UserId } from '../ids';
import { users } from './auth';
import { typeIdCheck as idCheck, isoTimestamp, timestamps } from './columns';
import { members, organisations } from './core';

/**
 * Bearer tokens of the organisation's SCIM client (at most two active: one more during rotation).
 * The secret is never stored: only its SHA-256 (hex) and its first 12 characters for lookup.
 */
export const scimTokens = pgTable(
  'scim_tokens',
  {
    id: text('id').$type<ScimTokenId>().primaryKey(),
    orgId: text('org_id')
      .$type<OrgId>()
      .notNull()
      .references(() => organisations.id, { onDelete: 'cascade' }),
    /** `scim_` + 7 characters of the secret, unique across Weir. */
    prefix: text('prefix').notNull(),
    secretHash: text('secret_hash').notNull(),
    status: text('status').$type<'active' | 'revoked'>().notNull().default('active'),
    /** Null means the token never expires. */
    expiresAt: isoTimestamp('expires_at'),
    /** Updated at most once a minute (as API keys, D-86). */
    lastUsedAt: isoTimestamp('last_used_at'),
    createdBy: text('created_by')
      .$type<UserId>()
      .references(() => users.id, { onDelete: 'set null' }),
    revokedAt: isoTimestamp('revoked_at'),
    ...timestamps(),
  },
  (t) => [
    idCheck('scim_tokens_id_check', 'id', 'sct'),
    idCheck('scim_tokens_org_id_check', 'org_id', 'org'),
    uniqueIndex('scim_tokens_prefix_unique').on(t.prefix),
    index('scim_tokens_org_id_idx').on(t.orgId, t.createdAt),
    check('scim_tokens_prefix_check', sql.raw(`"prefix" ~ '^scim_[A-Za-z0-9_-]{7}$'`)),
    check('scim_tokens_secret_hash_check', sql.raw(`"secret_hash" ~ '^[0-9a-f]{64}$'`)),
    check('scim_tokens_status_check', sql`${t.status} in ('active', 'revoked')`),
    check(
      'scim_tokens_revoked_check',
      sql`(${t.status} = 'revoked') = (${t.revokedAt} is not null)`,
    ),
  ],
);

/** The SCIM identity of a membership: its `externalId` and `userName` in this organisation. */
export const scimIdentities = pgTable(
  'scim_identities',
  {
    memberId: text('member_id')
      .$type<MemberId>()
      .primaryKey()
      .references(() => members.id, { onDelete: 'cascade' }),
    orgId: text('org_id')
      .$type<OrgId>()
      .notNull()
      .references(() => organisations.id, { onDelete: 'cascade' }),
    externalId: text('external_id'),
    /** Lower-case email, as `users.email`. */
    userName: text('user_name').notNull(),
    /** SCIM created the membership (role falls back to the JIT default without a mapped group). */
    provisioned: boolean('provisioned').notNull().default(true),
    /** SCIM created the user account too (only then may SCIM rename it). */
    userCreated: boolean('user_created').notNull().default(false),
    ...timestamps(),
  },
  (t) => [
    idCheck('scim_identities_member_id_check', 'member_id', 'mem'),
    idCheck('scim_identities_org_id_check', 'org_id', 'org'),
    uniqueIndex('scim_identities_user_name_unique').on(t.orgId, t.userName),
    uniqueIndex('scim_identities_external_id_unique')
      .on(t.orgId, t.externalId)
      .where(sql`${t.externalId} is not null`),
    check('scim_identities_external_id_check', sql`length(${t.externalId}) between 1 and 255`),
  ],
);

/** The identity provider's groups. `role` maps the group to an organisation role (never Owner). */
export const scimGroups = pgTable(
  'scim_groups',
  {
    id: text('id').$type<ScimGroupId>().primaryKey(),
    orgId: text('org_id')
      .$type<OrgId>()
      .notNull()
      .references(() => organisations.id, { onDelete: 'cascade' }),
    displayName: text('display_name').notNull(),
    externalId: text('external_id'),
    role: text('role'),
    ...timestamps(),
  },
  (t) => [
    idCheck('scim_groups_id_check', 'id', 'grp'),
    idCheck('scim_groups_org_id_check', 'org_id', 'org'),
    uniqueIndex('scim_groups_display_name_unique').on(t.orgId, sql`lower(${t.displayName})`),
    uniqueIndex('scim_groups_external_id_unique')
      .on(t.orgId, t.externalId)
      .where(sql`${t.externalId} is not null`),
    check('scim_groups_display_name_check', sql`length(${t.displayName}) between 1 and 255`),
    check('scim_groups_external_id_check', sql`length(${t.externalId}) between 1 and 255`),
    check(
      'scim_groups_role_check',
      sql`${t.role} is null or ${t.role} in ('admin', 'builder', 'approver', 'viewer')`,
    ),
  ],
);

/** Group membership as the identity provider sends it. */
export const scimGroupMembers = pgTable(
  'scim_group_members',
  {
    groupId: text('group_id')
      .$type<ScimGroupId>()
      .notNull()
      .references(() => scimGroups.id, { onDelete: 'cascade' }),
    memberId: text('member_id')
      .$type<MemberId>()
      .notNull()
      .references(() => members.id, { onDelete: 'cascade' }),
    orgId: text('org_id')
      .$type<OrgId>()
      .notNull()
      .references(() => organisations.id, { onDelete: 'cascade' }),
    createdAt: isoTimestamp('created_at').notNull().default(sql`now()`),
  },
  (t) => [
    primaryKey({ name: 'scim_group_members_pkey', columns: [t.groupId, t.memberId] }),
    idCheck('scim_group_members_org_id_check', 'org_id', 'org'),
    index('scim_group_members_member_idx').on(t.memberId),
  ],
);
