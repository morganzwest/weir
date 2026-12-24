// Model provider credentials, organisation settings and organisation data keys (SPEC §10
// `provider_credentials`, `org_settings`; FR-48, FR-121, SEC-03, ADR 0002 §4, D-21, D-116, D-117).
// Row level security, grants, triggers and the data key sweep function are hand-written in the
// migration (migrations/0010_*.sql); see BUILD_PLAN §3.1. All three are organisation-scoped: RLS
// on `app.org_id`, no workspace.
//
// - `provider_credentials`: one row per organisation and provider, created on first connect and
//   kept on disconnect (the key is cleared). The key exists only in `encrypted_key`, sealed by the
//   vault for the purpose `provider:{provider}`; the console sees `key_hint`.
// - `org_settings`: one row per organisation (keyed by it), created on first save.
// - `org_data_keys`: the organisation's data keys, wrapped by the KEK (never plaintext). Exactly one
//   active version; retired versions stay so older values open. No delete grant: deleting them is
//   crypto-shredding, an owner-only operation with the organisation's deletion.

import { sql } from 'drizzle-orm';
import { check, index, integer, pgTable, text, uniqueIndex } from 'drizzle-orm/pg-core';
import type { DataKeyId, OrgId, ProviderCredentialId, UserId } from '../ids';
import { users } from './auth';
import { typeIdCheck as idCheck, isoTimestamp, timestamps } from './columns';
import { organisations } from './core';

const PROVIDERS = `'anthropic', 'openai', 'google', 'mistral', 'azure'`;
// Sealed vault text only (`cv<version>.`): a plaintext key cannot be stored by mistake.
const SEALED = `'^cv[0-9]+\\.[A-Za-z0-9_-]+$'`;

/** Provider API keys of an organisation (FR-121). RLS: rows of `app.org_id`. */
export const providerCredentials = pgTable(
  'provider_credentials',
  {
    id: text('id').$type<ProviderCredentialId>().primaryKey(),
    orgId: text('org_id')
      .$type<OrgId>()
      .notNull()
      .references(() => organisations.id, { onDelete: 'cascade' }),
    /** PROVIDER_IDS in @weir/schemas. */
    provider: text('provider').notNull(),
    /** PROVIDER_STATUSES: `connected` while a key is stored. */
    status: text('status').notNull().default('disconnected'),
    /** The key sealed by the vault (SEC-03). Never selected for display; null when disconnected. */
    encryptedKey: text('encrypted_key'),
    /** `{first 6}…{last 4}` of the key, for display. Null when disconnected. */
    keyHint: text('key_hint'),
    /** PROVIDER_ROUTINGS: the data routing the organisation declared. */
    routing: text('routing'),
    /** Azure OpenAI resource endpoint (`https://{resource}.openai.azure.com`). */
    endpoint: text('endpoint'),
    connectedBy: text('connected_by')
      .$type<UserId>()
      .references(() => users.id, { onDelete: 'set null' }),
    connectedAt: isoTimestamp('connected_at'),
    disconnectedAt: isoTimestamp('disconnected_at'),
    ...timestamps(),
  },
  (t) => [
    idCheck('provider_credentials_id_check', 'id', 'pcr'),
    idCheck('provider_credentials_org_id_check', 'org_id', 'org'),
    idCheck('provider_credentials_connected_by_check', 'connected_by', 'usr'),
    uniqueIndex('provider_credentials_org_provider_unique').on(t.orgId, t.provider),
    check('provider_credentials_provider_check', sql.raw(`"provider" in (${PROVIDERS})`)),
    check('provider_credentials_status_check', sql`${t.status} in ('connected', 'disconnected')`),
    check(
      'provider_credentials_routing_check',
      sql`${t.routing} is null or ${t.routing} in ('eu', 'uk', 'default')`,
    ),
    check(
      'provider_credentials_encrypted_key_check',
      sql.raw(
        `"encrypted_key" is null or ("encrypted_key" ~ ${SEALED} and length("encrypted_key") <= 8192)`,
      ),
    ),
    check(
      'provider_credentials_key_hint_check',
      sql`${t.keyHint} is null or length(${t.keyHint}) between 1 and 20`,
    ),
    // Connected means a sealed key, a hint and a routing; disconnected means none of them.
    check(
      'provider_credentials_connected_check',
      sql.raw(`("status" = 'connected') = ("encrypted_key" is not null)
        and ("encrypted_key" is null) = ("key_hint" is null)
        and ("encrypted_key" is null) = ("routing" is null)`),
    ),
    // Only Azure OpenAI has an endpoint, on Azure's own hosts, and needs one while connected.
    check(
      'provider_credentials_endpoint_check',
      sql.raw(`case when "provider" = 'azure'
        then ("status" = 'disconnected' or "endpoint" is not null)
          and ("endpoint" is null or "endpoint" ~ '^https://[a-z0-9]([a-z0-9-]{0,62}[a-z0-9])?\\.(openai|cognitiveservices)\\.azure\\.com$')
        else "endpoint" is null end`),
    ),
  ],
);

/** Organisation-wide settings (SPEC §10 `org_settings`, D-21). RLS: the row of `app.org_id`. */
export const orgSettings = pgTable(
  'org_settings',
  {
    orgId: text('org_id')
      .$type<OrgId>()
      .primaryKey()
      .references(() => organisations.id, { onDelete: 'cascade' }),
    /** FR-48 fallback: both null means "no fallback: retry, then fail the step" (D-21). */
    fallbackProvider: text('fallback_provider'),
    fallbackModel: text('fallback_model'),
    /** Knowledge embedding model (D-121): both null means "automatic". */
    embeddingProvider: text('embedding_provider'),
    embeddingModel: text('embedding_model'),
    currency: text('currency').notNull().default('GBP'),
    updatedBy: text('updated_by')
      .$type<UserId>()
      .references(() => users.id, { onDelete: 'set null' }),
    ...timestamps(),
  },
  (t) => [
    idCheck('org_settings_org_id_check', 'org_id', 'org'),
    idCheck('org_settings_updated_by_check', 'updated_by', 'usr'),
    check(
      'org_settings_fallback_check',
      sql.raw(`("fallback_provider" is null) = ("fallback_model" is null)
        and ("fallback_provider" is null or "fallback_provider" in (${PROVIDERS}))
        and ("fallback_model" is null or length("fallback_model") between 1 and 100)`),
    ),
    check('org_settings_currency_check', sql`${t.currency} in ('GBP')`),
    check(
      'org_settings_embedding_check',
      sql.raw(`("embedding_provider" is null) = ("embedding_model" is null)
        and ("embedding_provider" is null or "embedding_provider" in ('local', 'openai', 'azure', 'google', 'mistral'))
        and ("embedding_model" is null or length("embedding_model") between 1 and 100)`),
    ),
  ],
);

/** Data keys of an organisation, wrapped by the KEK (SEC-03, D-116). RLS: rows of `app.org_id`. */
export const orgDataKeys = pgTable(
  'org_data_keys',
  {
    id: text('id').$type<DataKeyId>().primaryKey(),
    orgId: text('org_id')
      .$type<OrgId>()
      .notNull()
      .references(() => organisations.id, { onDelete: 'cascade' }),
    version: integer('version').notNull(),
    /** KEK_PROVIDER_IDS in @weir/vault, the key reference and (if any) its version. */
    kekProvider: text('kek_provider').notNull(),
    kekKeyRef: text('kek_key_ref').notNull(),
    kekKeyVersion: text('kek_key_version'),
    /** The wrapped data key, base64. Useless without the KEK. */
    wrappedKey: text('wrapped_key').notNull(),
    status: text('status').notNull().default('active'),
    retiredAt: isoTimestamp('retired_at'),
    ...timestamps(),
  },
  (t) => [
    idCheck('org_data_keys_id_check', 'id', 'dek'),
    idCheck('org_data_keys_org_id_check', 'org_id', 'org'),
    uniqueIndex('org_data_keys_org_version_unique').on(t.orgId, t.version),
    uniqueIndex('org_data_keys_one_active').on(t.orgId).where(sql`${t.status} = 'active'`),
    index('org_data_keys_kek_idx').on(t.kekProvider, t.kekKeyRef),
    check('org_data_keys_version_check', sql`${t.version} between 1 and 1000000`),
    check(
      'org_data_keys_kek_provider_check',
      sql`${t.kekProvider} in ('local-file', 'aws-kms', 'gcp-kms', 'azure-keyvault', 'vault-transit')`,
    ),
    check('org_data_keys_kek_key_ref_check', sql`length(${t.kekKeyRef}) between 1 and 2048`),
    check(
      'org_data_keys_wrapped_key_check',
      sql.raw(`"wrapped_key" ~ '^[A-Za-z0-9+/]+={0,2}$' and length("wrapped_key") <= 8192`),
    ),
    check('org_data_keys_status_check', sql`${t.status} in ('active', 'retired')`),
    check(
      'org_data_keys_retired_check',
      sql`(${t.status} = 'retired') = (${t.retiredAt} is not null)`,
    ),
  ],
);
