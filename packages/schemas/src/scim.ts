// SCIM 2.0 provisioning (T7.4, FR-13, ADR 0003): the Settings > Members "Provisioning (SCIM)"
// card's inputs and copy, shared by the server actions and core. The protocol itself (filters,
// PATCH operations, resources) lives in @weir/core because only the api speaks it.

import * as z from 'zod';

/** Roles a SCIM group may map to (D-38, ADR 0003): never Owner. Highest first. */
export const SCIM_GROUP_ROLES = ['admin', 'builder', 'approver', 'viewer'] as const;
export type ScimGroupRole = (typeof SCIM_GROUP_ROLES)[number];

/** At most two active tokens: the current one and one more while rotating (ADR 0003). */
export const SCIM_MAX_ACTIVE_TOKENS = 2;

/** Token lifetimes offered when generating one; null is "never". */
export const SCIM_TOKEN_EXPIRY_DAYS = [30, 90, 365] as const;

export const createScimTokenSchema = z.strictObject({
  expiresInDays: z
    .union([z.literal(30), z.literal(90), z.literal(365)])
    .nullable()
    .default(null),
});
export type CreateScimTokenInput = z.input<typeof createScimTokenSchema>;

export const scimTokenRefSchema = z.strictObject({
  tokenId: z.string().regex(/^sct_[0-7][0-9a-hjkmnp-tv-z]{25}$/),
});

export const scimGroupRoleSchema = z.strictObject({
  groupId: z.string().regex(/^grp_[0-7][0-9a-hjkmnp-tv-z]{25}$/),
  /** Null removes the mapping. */
  role: z.enum(SCIM_GROUP_ROLES).nullable(),
});
export type ScimGroupRoleInput = z.infer<typeof scimGroupRoleSchema>;

export const SCIM_COPY = {
  tooManyTokens:
    'Two tokens are already active. Revoke the one your identity provider no longer uses first.',
  tokenNotFound: 'This token no longer exists or is already revoked.',
  groupNotFound: 'This group no longer exists. Your identity provider may have deleted it.',
  ownersManaged: 'Owners are managed in Weir.',
} as const;
