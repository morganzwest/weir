// Identity tables managed by Better Auth (SPEC §10 "users / sessions / accounts / verifications",
// FR-10, FR-15, FR-16, D-81). They hold no tenant data and have no org_id, so they carry no RLS:
// they are the documented exception to withTenant() (CONVENTIONS §6) and are reached through
// @weir/db/auth by packages/auth only. Better Auth reads and writes them with `Date` values, so
// their timestamps use Drizzle's date mode rather than ISO strings (D-82 exception to D-58).
//
// Property names follow Better Auth's field names (the Drizzle adapter maps them); column names
// are snake_case (CONVENTIONS §4).

import { sql } from 'drizzle-orm';
import {
  boolean,
  check,
  index,
  integer,
  pgTable,
  text,
  timestamp,
  uniqueIndex,
} from 'drizzle-orm/pg-core';
import type { OrgId, UserId } from '../ids';
import { typeIdCheck } from './columns';

const at = (name: string) => timestamp(name, { withTimezone: true, mode: 'date' });
const authTimestamps = () => ({
  createdAt: at('created_at').notNull().defaultNow(),
  updatedAt: at('updated_at').notNull().defaultNow(),
});

/** People who can sign in. Email is stored lower case and is unique across Weir. */
export const users = pgTable(
  'users',
  {
    id: text('id').$type<UserId>().primaryKey(),
    name: text('name').notNull(),
    email: text('email').notNull().unique('users_email_unique'),
    emailVerified: boolean('email_verified').notNull().default(false),
    image: text('image'),
    /** Better Auth two-factor plugin: a verified TOTP authenticator is set up (FR-10, D-137). */
    twoFactorEnabled: boolean('two_factor_enabled').notNull().default(false),
    ...authTimestamps(),
  },
  (t) => [
    typeIdCheck('users_id_check', 'id', 'usr'),
    check('users_email_lower_check', sql`${t.email} = lower(${t.email})`),
  ],
);

/** Signed-in sessions (FR-15: 12 hours absolute). Revoked by deleting the row. */
export const sessions = pgTable(
  'sessions',
  {
    id: text('id').primaryKey(),
    userId: text('user_id')
      .$type<UserId>()
      .notNull()
      .references(() => users.id, { onDelete: 'cascade' }),
    token: text('token').notNull().unique('sessions_token_unique'),
    expiresAt: at('expires_at').notNull(),
    ipAddress: text('ip_address'),
    userAgent: text('user_agent'),
    /** Better Auth organization plugin: the organisation last switched to (D-81). */
    activeOrganizationId: text('active_organization_id').$type<OrgId>(),
    /**
     * How the session was created: `password` (with or without the code screen), `passkey` or
     * `sso` (T7.2, D-37). Organisations that require two-factor accept passkey and SSO sessions
     * without an authenticator app. Null for sessions created before the column existed.
     */
    authMethod: text('auth_method'),
    ...authTimestamps(),
  },
  (t) => [index('sessions_user_id_idx').on(t.userId)],
);

/** Credentials per user and provider. `credential` rows hold the scrypt password hash. */
export const accounts = pgTable(
  'accounts',
  {
    id: text('id').primaryKey(),
    userId: text('user_id')
      .$type<UserId>()
      .notNull()
      .references(() => users.id, { onDelete: 'cascade' }),
    accountId: text('account_id').notNull(),
    providerId: text('provider_id').notNull(),
    accessToken: text('access_token'),
    refreshToken: text('refresh_token'),
    idToken: text('id_token'),
    accessTokenExpiresAt: at('access_token_expires_at'),
    refreshTokenExpiresAt: at('refresh_token_expires_at'),
    scope: text('scope'),
    password: text('password'),
    ...authTimestamps(),
  },
  (t) => [
    index('accounts_user_id_idx').on(t.userId),
    index('accounts_provider_account_idx').on(t.providerId, t.accountId),
  ],
);

/**
 * Single-use tokens (email verification, password reset). Identifiers are stored hashed
 * (Better Auth `storeIdentifier: 'hashed'`), so a database read does not yield a usable link.
 */
export const verifications = pgTable(
  'verifications',
  {
    id: text('id').primaryKey(),
    identifier: text('identifier').notNull(),
    value: text('value').notNull(),
    expiresAt: at('expires_at').notNull(),
    ...authTimestamps(),
  },
  (t) => [index('verifications_identifier_idx').on(t.identifier)],
);

/**
 * TOTP authenticators and recovery codes (FR-10, D-36, D-137), one row per user. Better Auth seals
 * `secret` and `backup_codes` with the auth secret (symmetric encryption), so a database read
 * yields neither the TOTP seed nor a usable recovery code. `verified` is false between setup and
 * the first correct code.
 */
export const twoFactors = pgTable(
  'two_factors',
  {
    id: text('id').primaryKey(),
    userId: text('user_id')
      .$type<UserId>()
      .notNull()
      .references(() => users.id, { onDelete: 'cascade' }),
    secret: text('secret').notNull(),
    backupCodes: text('backup_codes').notNull(),
    verified: boolean('verified').notNull().default(true),
    failedVerificationCount: integer('failed_verification_count').notNull().default(0),
    lockedUntil: at('locked_until'),
  },
  (t) => [uniqueIndex('two_factors_user_id_unique').on(t.userId)],
);

/**
 * WebAuthn passkeys (FR-11, D-37), Better Auth's passkey plugin. Only the public key is stored;
 * registered and used with user verification required. Cascade on user delete.
 */
export const passkeys = pgTable(
  'passkeys',
  {
    id: text('id').primaryKey(),
    name: text('name'),
    publicKey: text('public_key').notNull(),
    userId: text('user_id')
      .$type<UserId>()
      .notNull()
      .references(() => users.id, { onDelete: 'cascade' }),
    credentialID: text('credential_id').notNull(),
    counter: integer('counter').notNull().default(0),
    deviceType: text('device_type').notNull(),
    backedUp: boolean('backed_up').notNull().default(false),
    transports: text('transports'),
    aaguid: text('aaguid'),
    createdAt: at('created_at').notNull().defaultNow(),
  },
  (t) => [
    index('passkeys_user_id_idx').on(t.userId),
    uniqueIndex('passkeys_credential_id_unique').on(t.credentialID),
  ],
);

/**
 * Fixed-window counters for sign-in, sign-up, password reset and verification email limits
 * (D-04, D-83). Keys are HMACs of the limited subject (email, IP), never the subject itself.
 */
export const authThrottles = pgTable(
  'auth_throttles',
  {
    key: text('key').primaryKey(),
    count: integer('count').notNull().default(0),
    windowStartedAt: at('window_started_at').notNull().defaultNow(),
  },
  (t) => [index('auth_throttles_window_idx').on(t.windowStartedAt)],
);
