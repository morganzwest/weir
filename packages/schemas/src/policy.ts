// Workspace guardrail policy (SPEC FR-100, FR-96, §10 `policies`, D-05). The gateway reads it on
// every publish; the Guardrails and Retention forms (T6.1, T6.3) edit it with the same ranges.

import { z } from 'zod';

/** FR-100 "approval tier": which contract risks need a human approval step in flows. */
export const APPROVAL_TIERS = ['high', 'medium', 'low'] as const;
export type ApprovalTier = (typeof APPROVAL_TIERS)[number];

/** Ledger retention choices offered by the Retention tab (prototype gov-pages §1.6). */
export const LEDGER_RETENTION_YEARS = [1, 3, 6, 7, 10] as const;

/** Inclusive ranges for every numeric policy field (D-05, FR-100, FR-96). */
export const POLICY_LIMITS = {
  maxHops: { min: 2, max: 50 },
  maxAgents: { min: 1, max: 20 },
  runTokenBudget: { min: 1000, max: 10_000_000 },
  rateLimit: { min: 1, max: 6000 },
  sourceRateLimit: { min: 1, max: 6000 },
  idemWindowMin: { min: 1, max: 1440 },
  payloadDays: { min: 7, max: 3650 },
  transcriptDays: { min: 1, max: 3650 },
  piiFields: { maxCount: 100, maxLength: 100 },
} as const;

const between = (field: keyof typeof POLICY_LIMITS & string, label: string) => {
  const limit = POLICY_LIMITS[field] as { min: number; max: number };
  return z
    .number()
    .int(`${label} must be a whole number`)
    .min(limit.min, `${label} must be ${limit.min} to ${limit.max}`)
    .max(limit.max, `${label} must be ${limit.min} to ${limit.max}`);
};

export const retentionSchema = z.strictObject({
  ledgerYears: z
    .number()
    .refine(
      (v) => (LEDGER_RETENTION_YEARS as readonly number[]).includes(v),
      'Ledger retention must be 1, 3, 6, 7 or 10 years',
    ),
  payloadDays: between('payloadDays', 'Payload retention'),
  transcriptDays: between('transcriptDays', 'Transcript retention'),
});
export type Retention = z.infer<typeof retentionSchema>;

/** The editable policy values of one workspace. */
export const policySchema = z.strictObject({
  loopDetect: z.boolean(),
  maxHops: between('maxHops', 'Max hops'),
  maxAgents: between('maxAgents', 'Max agents'),
  runTokenBudget: between('runTokenBudget', 'Token budget'),
  rateLimit: between('rateLimit', 'Rate limit'),
  /** Events per minute for each API key, agent or webhook of the workspace (FR-22 #5, D-131). */
  sourceRateLimit: between('sourceRateLimit', 'Rate limit per source'),
  idemWindowMin: between('idemWindowMin', 'Idempotency window'),
  approvalTier: z.enum(APPROVAL_TIERS),
  redactPii: z.boolean(),
  piiFields: z
    .array(z.string().trim().min(1).max(POLICY_LIMITS.piiFields.maxLength))
    .max(POLICY_LIMITS.piiFields.maxCount)
    .readonly(),
  /**
   * D-268: with `redactPii` on, also mask personal data found in free text (names, addresses,
   * postcodes, dates of birth, passport and ID numbers, card numbers, IBANs) by a local detector.
   */
  piiDetect: z.boolean(),
  retention: retentionSchema,
  legalHold: z.boolean(),
});
export type Policy = z.infer<typeof policySchema>;

/**
 * D-05: the policy every new workspace starts with, inserted in the same transaction as the
 * workspace. The `policies` column defaults in the database carry the same values, and an
 * integration test keeps the two in step.
 */
export const DEFAULT_POLICY: Readonly<Policy> = Object.freeze<Policy>({
  loopDetect: true,
  maxHops: 8,
  maxAgents: 4,
  runTokenBudget: 60_000,
  rateLimit: 600,
  sourceRateLimit: 300,
  idemWindowMin: 60,
  approvalTier: 'high',
  redactPii: true,
  piiFields: Object.freeze(['name', 'guestName', 'email', 'phone']),
  piiDetect: false,
  retention: Object.freeze({ ledgerYears: 6, payloadDays: 400, transcriptDays: 90 }),
  legalHold: false,
});
