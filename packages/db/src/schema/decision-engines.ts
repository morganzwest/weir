// Decision engines an organisation has set up (D-307). Row level security, grants and the
// updated_at trigger are hand-written in the migration (migrations/0059_decision_engines.sql); see
// BUILD_PLAN §3.1. Organisation-scoped: RLS on `app.org_id`, no workspace.
//
// A row means the engine is set up: its decision agents show on the Agents page and may be
// created and activated. Turning it off deletes the row (and pauses its agents); setting it up
// again inserts a new one. The history is the ledger (`decision_engine.enabled`, `.disabled`).
//
// D-309 (migration 0060): Jev is an external service with an API key. The key is sealed by the
// vault for `decision_engine:{engine}` (`encrypted_key`), with its last four characters as the
// hint; `model` is the model Jev answers with. Rows from the 0059 backfill have no key: Jev reads
// as "Needs an API key" and decision agents skip their turns until one is added. Adding or
// rotating the key and changing the model update the row (column grants only on those columns).

import { sql } from 'drizzle-orm';
import { check, pgTable, primaryKey, text } from 'drizzle-orm/pg-core';
import type { OrgId, UserId } from '../ids';
import { users } from './auth';
import { typeIdCheck as idCheck, isoTimestamp, timestamps } from './columns';
import { organisations } from './core';

/** `DECISION_ENGINE_IDS` in @weir/schemas; each is also an `agents.kind`. Never a provider. */
export const DECISION_ENGINE_VALUES = ['jev'] as const;
const list = (values: readonly string[]) => values.map((v) => `'${v}'`).join(', ');

/** The decision engines of an organisation that are set up (D-307). RLS: rows of `app.org_id`. */
export const decisionEngines = pgTable(
  'decision_engines',
  {
    orgId: text('org_id')
      .$type<OrgId>()
      .notNull()
      .references(() => organisations.id, { onDelete: 'cascade' }),
    engine: text('engine').$type<(typeof DECISION_ENGINE_VALUES)[number]>().notNull(),
    enabledAt: isoTimestamp('enabled_at').notNull().default(sql`now()`),
    enabledBy: text('enabled_by')
      .$type<UserId>()
      .references(() => users.id, { onDelete: 'set null' }),
    /** D-309: the vault-sealed API key (never returned), or null before a key is added. */
    encryptedKey: text('encrypted_key'),
    /** D-309: `…` and the key's last four characters. */
    keyHint: text('key_hint'),
    /** D-309: when the key was last added or rotated. */
    keySetAt: isoTimestamp('key_set_at'),
    /** D-309: the model the engine answers with (`jev-latest` or a pinned `jev-1.14.0`). */
    model: text('model').notNull().default('jev-latest'),
    ...timestamps(),
  },
  (t) => [
    primaryKey({ name: 'decision_engines_pkey', columns: [t.orgId, t.engine] }),
    idCheck('decision_engines_org_id_check', 'org_id', 'org'),
    idCheck('decision_engines_enabled_by_check', 'enabled_by', 'usr'),
    check(
      'decision_engines_engine_check',
      sql.raw(`"engine" in (${list(DECISION_ENGINE_VALUES)})`),
    ),
    // A key always has its hint and its time, and only then.
    check(
      'decision_engines_key_check',
      sql`(${t.encryptedKey} is null) = (${t.keyHint} is null) and (${t.encryptedKey} is null) = (${t.keySetAt} is null)`,
    ),
    check(
      'decision_engines_key_hint_check',
      sql`${t.keyHint} is null or length(${t.keyHint}) between 1 and 8`,
    ),
    check(
      'decision_engines_model_check',
      sql.raw(`"model" ~ '^jev-(latest|preview|[0-9]{1,3}[.][0-9]{1,3}[.][0-9]{1,3})$'`),
    ),
  ],
);
