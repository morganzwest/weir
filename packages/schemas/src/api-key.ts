// API keys (SPEC FR-110, SEC-04, §8, D-39, D-41, D-86): scopes, the secret format and the create
// form. Shared by the core service, the api's key authentication and the console (T7.6).

import { z } from 'zod';
import { eventNameSchema, typeIdString } from './event';

/** FR-110 scopes plus `runs:write` (D-39) and the flow scopes (D-342), in display order. */
export const API_KEY_SCOPES = [
  'events:write',
  'contracts:call',
  'runs:read',
  'runs:write',
  'approvals:write',
  'ledger:read',
  'flows:read',
  'flows:write',
  'flows:publish',
] as const;
export type ApiKeyScope = (typeof API_KEY_SCOPES)[number];

/** Checkbox labels in the create dialog (prototype gov 3.1, D-39). */
export const API_KEY_SCOPE_LABELS: Readonly<Record<ApiKeyScope, string>> = {
  'events:write': 'Send events',
  'contracts:call': 'Call contracts (MCP and API)',
  'runs:read': 'Read runs',
  'runs:write': 'Retry and cancel runs',
  'approvals:write': 'Decide approvals',
  'ledger:read': 'Read the ledger',
  'flows:read': 'Read flows, contracts and agents',
  'flows:write': 'Create flows and save drafts',
  'flows:publish': 'Publish flows',
};

export const isApiKeyScope = (value: unknown): value is ApiKeyScope =>
  typeof value === 'string' && (API_KEY_SCOPES as readonly string[]).includes(value);

export const API_KEY_STATUSES = ['active', 'revoked'] as const;
export type ApiKeyStatus = (typeof API_KEY_STATUSES)[number];

/** Expiry choices in days; `null` is "Never (not recommended)" (FR-110). */
export const API_KEY_EXPIRY_DAYS = [30, 90, 365] as const;
export type ApiKeyExpiryDays = (typeof API_KEY_EXPIRY_DAYS)[number] | null;
export const DEFAULT_API_KEY_EXPIRY_DAYS = 90 satisfies ApiKeyExpiryDays;

/** Every secret starts with this tag, so secret scanners can recognise leaked keys (D-86). */
export const API_KEY_TAG = 'cdt_';
/** Characters after the tag: lower-case Crockford base32 (no i, l, o, u). */
export const API_KEY_ALPHABET = '0123456789abcdefghjkmnpqrstvwxyz';
export const API_KEY_RANDOM_LENGTH = 40;
/** SEC-04: the first 12 characters identify the key and are shown as "{prefix}…". */
export const API_KEY_PREFIX_LENGTH = 12;

/** A whole secret: `cdt_` + 40 base32 characters (200 random bits). */
export const API_KEY_PATTERN = /^cdt_[0-9a-hjkmnp-tv-z]{40}$/;
/** A stored prefix: `cdt_` + 8 base32 characters. Same pattern as the database check. */
export const API_KEY_PREFIX_PATTERN = /^cdt_[0-9a-hjkmnp-tv-z]{8}$/;

/** The lookup prefix of a secret. Does not validate it. */
export const apiKeyPrefix = (secret: string): string => secret.slice(0, API_KEY_PREFIX_LENGTH);

export const API_KEY_NAME_MIN_LENGTH = 3;
export const API_KEY_NAME_MAX_LENGTH = 100;

export const apiKeyNameSchema = z
  .string()
  .trim()
  .min(API_KEY_NAME_MIN_LENGTH, 'Name the key so you know where it is used.')
  .max(API_KEY_NAME_MAX_LENGTH, `Use at most ${API_KEY_NAME_MAX_LENGTH} characters.`);

/** At least one scope; stored de-duplicated and in {@link API_KEY_SCOPES} order. */
export const apiKeyScopesSchema = z
  .array(z.enum(API_KEY_SCOPES, 'Choose scopes from the list.'))
  .min(1, 'Choose at least one scope.')
  .transform((scopes) => API_KEY_SCOPES.filter((scope) => scopes.includes(scope)));

const expiryDaysSchema = z.union(
  [z.literal(30), z.literal(90), z.literal(365), z.null()],
  'Choose 30, 90 or 365 days, or never.',
);

/** Most contracts one key's allow-list may name (D-41, D-161). */
export const API_KEY_CONTRACTS_MAX = 200;

/**
 * "Contracts this key can call" (D-41): null for every active contract, otherwise a non-empty
 * list of names, stored de-duplicated and sorted. Only meaningful with `contracts:call`.
 */
export const apiKeyContractNamesSchema = z
  .array(eventNameSchema)
  .min(1, 'Choose at least one contract, or allow all active contracts.')
  .max(API_KEY_CONTRACTS_MAX, `Choose at most ${API_KEY_CONTRACTS_MAX} contracts.`)
  .transform((names) => [...new Set(names)].sort())
  .nullable();

/** The create dialog (T7.6) and the admin script: what a key is for and how long it lives. */
export const createApiKeySchema = z
  .strictObject({
    name: apiKeyNameSchema,
    scopes: apiKeyScopesSchema,
    expiresInDays: expiryDaysSchema.default(DEFAULT_API_KEY_EXPIRY_DAYS),
    contractNames: apiKeyContractNamesSchema.default(null),
  })
  .superRefine((input, ctx) => {
    if (input.contractNames !== null && !input.scopes.includes('contracts:call')) {
      ctx.addIssue({
        code: 'custom',
        path: ['contractNames'],
        message: 'Only keys with the contracts:call scope can be limited to contracts.',
      });
    }
  });
export type CreateApiKeyInput = z.input<typeof createApiKeySchema>;
export type CreateApiKey = z.output<typeof createApiKeySchema>;

const DAY_MS = 86_400_000;

/** When a key created at `now` expires: whole days later, or null for never. ISO 8601 UTC. */
export function apiKeyExpiresAt(now: Date, days: ApiKeyExpiryDays): string | null {
  return days === null ? null : new Date(now.getTime() + days * DAY_MS).toISOString();
}

/** A key as the console and API show it. Never includes the secret or its hash. */
export const apiKeySummarySchema = z.object({
  id: typeIdString('key'),
  workspaceId: typeIdString('ws'),
  name: z.string(),
  prefix: z.string().regex(API_KEY_PREFIX_PATTERN),
  scopes: z.array(z.enum(API_KEY_SCOPES)),
  contractNames: z.array(z.string()).nullable(),
  status: z.enum(API_KEY_STATUSES),
  expiresAt: z.string().nullable(),
  lastUsedAt: z.string().nullable(),
  createdAt: z.string(),
  createdBy: typeIdString('usr').nullable(),
  revokedAt: z.string().nullable(),
  revokedBy: typeIdString('usr').nullable(),
});
export type ApiKeySummary = z.infer<typeof apiKeySummarySchema>;
