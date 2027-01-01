// SAML single sign-on (FR-12, D-03, D-38, D-158, ADR 0003). One connection per organisation and
// its DNS-verified email domains. RLS (tenant on `app.org_id`), grants and the SECURITY DEFINER
// discovery function `sso_discover(domain)` are hand-written in the migration. Enforcement is the
// existing `organisations.sso_enforced` column.

import { sql } from 'drizzle-orm';
import {
  boolean,
  check,
  index,
  jsonb,
  pgTable,
  primaryKey,
  text,
  uniqueIndex,
} from 'drizzle-orm/pg-core';
import type { OrgId, UserId } from '../ids';
import { users } from './auth';
import { typeIdCheck as idCheck, isoTimestamp, timestamps } from './columns';
import { organisations } from './core';

/** Assertion attribute names for each profile field (D-158). Empty means "not mapped". */
export interface SsoAttributeMapJson {
  email: string;
  firstName: string;
  lastName: string;
  displayName: string;
}

/** The organisation's SAML identity provider. Keyed by organisation: one connection in v1. */
export const ssoConnections = pgTable(
  'sso_connections',
  {
    orgId: text('org_id')
      .$type<OrgId>()
      .primaryKey()
      .references(() => organisations.id, { onDelete: 'cascade' }),
    /** Sign-in with this connection works only when enabled. */
    enabled: boolean('enabled').notNull().default(false),
    idpEntityId: text('idp_entity_id').notNull(),
    idpSsoUrl: text('idp_sso_url').notNull(),
    /** One to three PEM X.509 signing certificates (several during rotation). */
    idpCertificates: text('idp_certificates').array().notNull(),
    /** Where the metadata came from, when it came from a URL. */
    metadataUrl: text('metadata_url'),
    attributeMap: jsonb('attribute_map').$type<SsoAttributeMapJson>().notNull(),
    jitEnabled: boolean('jit_enabled').notNull().default(true),
    /** D-38: never admin or owner. */
    jitDefaultRole: text('jit_default_role').notNull().default('viewer'),
    /** The one Owner who may still sign in without SSO while it is enforced (D-158). */
    breakGlassUserId: text('break_glass_user_id')
      .$type<UserId>()
      .references(() => users.id, { onDelete: 'set null' }),
    ...timestamps(),
  },
  (t) => [
    idCheck('sso_connections_org_id_check', 'org_id', 'org'),
    check(
      'sso_connections_jit_role_check',
      sql`${t.jitDefaultRole} in ('viewer', 'approver', 'builder')`,
    ),
    check(
      'sso_connections_certificates_check',
      sql`cardinality(${t.idpCertificates}) between 1 and 3`,
    ),
  ],
);

/** Email domains an organisation claims for SSO; only verified ones are used (D-03). */
export const ssoDomains = pgTable(
  'sso_domains',
  {
    orgId: text('org_id')
      .$type<OrgId>()
      .notNull()
      .references(() => organisations.id, { onDelete: 'cascade' }),
    /** Lower case, no trailing dot. */
    domain: text('domain').notNull(),
    /** Published as the TXT record `weir-verification=<token>`. */
    verificationToken: text('verification_token').notNull(),
    verifiedAt: isoTimestamp('verified_at'),
    lastCheckedAt: isoTimestamp('last_checked_at'),
    ...timestamps(),
  },
  (t) => [
    primaryKey({ name: 'sso_domains_pkey', columns: [t.orgId, t.domain] }),
    idCheck('sso_domains_org_id_check', 'org_id', 'org'),
    check(
      'sso_domains_domain_check',
      sql`${t.domain} ~ '^([a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?\\.)+[a-z]{2,63}$'`,
    ),
    // A verified domain belongs to one organisation only.
    uniqueIndex('sso_domains_verified_unique').on(t.domain).where(sql`${t.verifiedAt} is not null`),
    index('sso_domains_domain_idx').on(t.domain),
  ],
);
