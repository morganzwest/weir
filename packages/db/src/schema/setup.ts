// Setup guide preferences (rebrand step 3, R4, D-210): one row per member and organisation, holding
// only what the person chose (welcome seen, guide hidden, steps skipped for now). Progress itself is
// derived from real state by packages/core (onboarding/setup.ts), never stored. Row level security,
// grants and the per-member policies are hand-written in the migration
// (migrations/0038_setup_guides.sql).
//
// RLS: a row is visible and writable only to its own member (`app.user_id`) inside the tenant
// (`app.org_id`). Leaving the organisation removes it (setup_guides_member_fk).

import { sql } from 'drizzle-orm';
import { check, foreignKey, pgTable, primaryKey, text } from 'drizzle-orm/pg-core';
import type { OrgId, UserId } from '../ids';
import { typeIdCheck as idCheck, isoTimestamp } from './columns';
import { members, organisations } from './core';

/** The guide's steps (packages/schemas `SETUP_STEP_KEYS`), checked here so a typo cannot persist. */
export const SETUP_STEP_VALUES = [
  'provider',
  'knowledge',
  'systems',
  'contract',
  'agent',
  'flow',
  'try',
  'team',
] as const;

export const setupGuides = pgTable(
  'setup_guides',
  {
    orgId: text('org_id')
      .$type<OrgId>()
      .notNull()
      .references(() => organisations.id, { onDelete: 'cascade' }),
    userId: text('user_id').$type<UserId>().notNull(),
    /** When the welcome screen was answered (any of its four choices). */
    welcomeSeenAt: isoTimestamp('welcome_seen_at'),
    /** Set by "Hide guide" on Overview; cleared by Undo or Help, Setup guide. */
    guideHiddenAt: isoTimestamp('guide_hidden_at'),
    /** Steps marked "Do this later". A step that becomes done stops counting as skipped. */
    skippedSteps: text('skipped_steps').array().notNull().default(sql`'{}'::text[]`),
    updatedAt: isoTimestamp('updated_at').notNull().default(sql`now()`),
  },
  (t) => [
    primaryKey({ name: 'setup_guides_pkey', columns: [t.orgId, t.userId] }),
    idCheck('setup_guides_org_id_check', 'org_id', 'org'),
    idCheck('setup_guides_user_id_check', 'user_id', 'usr'),
    foreignKey({
      name: 'setup_guides_member_fk',
      columns: [t.orgId, t.userId],
      foreignColumns: [members.orgId, members.userId],
    }).onDelete('cascade'),
    check(
      'setup_guides_skipped_steps_check',
      sql.raw(
        `"skipped_steps" <@ array[${SETUP_STEP_VALUES.map((v) => `'${v}'`).join(', ')}]::text[]`,
      ),
    ),
  ],
);
