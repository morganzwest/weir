// Guardrails page (T6.1, SPEC FR-100..104, prototype gov-pages §2, D-144): the editable policy
// settings (the retention fields belong to the Retention tab, T6.3), the save input with the
// confirmation that turning loop detection off needs (FR-101), the agent budget edit (FR-102) and
// the copy the page and the services share.

import { z } from 'zod';
import { AGENT_LIMITS, formatPence } from './agent';
import { type Policy, policySchema } from './policy';

/** The policy keys the Policies form edits, in form order. */
export const POLICY_SETTING_KEYS = [
  'loopDetect',
  'maxHops',
  'maxAgents',
  'runTokenBudget',
  'rateLimit',
  'sourceRateLimit',
  'idemWindowMin',
  'approvalTier',
  'redactPii',
  'piiFields',
  'piiDetect',
] as const satisfies readonly (keyof Policy)[];
export type PolicySettingKey = (typeof POLICY_SETTING_KEYS)[number];

export const policySettingsSchema = policySchema.pick({
  loopDetect: true,
  maxHops: true,
  maxAgents: true,
  runTokenBudget: true,
  rateLimit: true,
  sourceRateLimit: true,
  idemWindowMin: true,
  approvalTier: true,
  redactPii: true,
  piiFields: true,
  piiDetect: true,
});
export type PolicySettings = z.infer<typeof policySettingsSchema>;

/** "Save policies": the settings, the policy version they were edited from and the FR-101 confirm. */
export const updatePoliciesSchema = z.strictObject({
  expectedUpdatedAt: z.string().min(1).max(40),
  settings: policySettingsSchema,
  /** Required when the save turns loop detection off (FR-101). */
  confirmLoopDetectOff: z.boolean().optional(),
});
export type UpdatePoliciesInput = z.infer<typeof updatePoliciesSchema>;

/** The agent budget dialog (FR-102). */
export const setAgentBudgetSchema = z.strictObject({
  dailyBudgetPence: z
    .number()
    .int()
    .min(AGENT_LIMITS.budgetPenceMin, 'Budget must be at least £1.')
    .max(AGENT_LIMITS.budgetPenceMax, 'Budget can be at most £100,000.'),
});
export type SetAgentBudgetInput = z.infer<typeof setAgentBudgetSchema>;

/** Labels of the settings, for the ledger summary and the form (prototype gov-pages §2.1). */
export const POLICY_SETTING_LABELS: Readonly<Record<PolicySettingKey, string>> = {
  loopDetect: 'Loop detection',
  maxHops: 'Max hops per chain',
  maxAgents: 'Max agents in one chain',
  runTokenBudget: 'Token budget per run',
  rateLimit: 'Events per minute (rate limit)',
  sourceRateLimit: 'Events per minute per source',
  idemWindowMin: 'Idempotency window (minutes)',
  approvalTier: 'Flows need human approval for',
  redactPii: 'Redact personal data in prompts',
  piiFields: 'Fields treated as personal data',
  piiDetect: 'Detect personal data in free text',
};

export const APPROVAL_TIER_LABELS = {
  high: 'High-risk contracts',
  medium: 'Medium and high risk',
  low: 'Every contract',
} as const;

export const GUARDRAILS_COPY = {
  title: 'Guardrails',
  description:
    'Workspace policies the gateway enforces on every event before anything runs. Changes take effect immediately and are recorded on the ledger.',
  simulate: 'Simulate a runaway loop',
  noChanges: 'No changes to save',
  saved: 'Policies saved',
  savedDetail: (n: number) =>
    `${n} setting${n === 1 ? '' : 's'} changed. Enforced from the next event.`,
  confirmOffTitle: 'Turn off loop detection?',
  confirmOffBody:
    'Agents and flows that emit events to each other could loop without limit and run up model costs. Only do this for a short investigation.',
  confirmOffAction: 'Turn off',
  confirmOffNeeded: 'Confirm that loop detection should be turned off.',
  changed: 'Someone else changed the policies. Reload to see their changes.',
  invalid: 'The policies could not be saved. Fix the fields listed and try again.',
  budgetSaved: 'Budget updated',
  budgetChanged: 'The agent changed since you opened it. Reload and try again.',
  loopStopped: 'Loop stopped by the gateway',
  loopNotStopped: 'Loop was not stopped',
  loopNotStoppedDetail: 'Loop detection is off for this workspace.',
  loopEventName: 'loop.test.ping',
  loopNote: 'Guardrail demonstration',
  interventionsEmpty: 'Nothing blocked yet.',
  budgetsEmpty: 'No agents.',
} as const;

/** Splits the comma-separated field list of the form into trimmed, distinct names. */
export function parsePiiFields(text: string): string[] {
  const seen = new Set<string>();
  for (const part of text.split(',')) {
    const name = part.trim();
    if (name) seen.add(name);
  }
  return [...seen];
}

const sameValue = (a: unknown, b: unknown) => JSON.stringify(a) === JSON.stringify(b);

/** The settings whose value differs, in form order. */
export function changedPolicyKeys(
  before: PolicySettings,
  after: PolicySettings,
): PolicySettingKey[] {
  return POLICY_SETTING_KEYS.filter((key) => !sameValue(before[key], after[key]));
}

/** `{ before, after }` restricted to the changed keys (the `policy.updated` payload, FR-100). */
export function policyDiff(
  before: PolicySettings,
  after: PolicySettings,
): { keys: PolicySettingKey[]; before: Partial<PolicySettings>; after: Partial<PolicySettings> } {
  const keys = changedPolicyKeys(before, after);
  const pick = (source: PolicySettings) =>
    Object.fromEntries(keys.map((key) => [key, source[key]])) as Partial<PolicySettings>;
  return { keys, before: pick(before), after: pick(after) };
}

/** True when the save turns loop detection off (FR-101). */
export const turnsLoopDetectionOff = (before: PolicySettings, after: PolicySettings) =>
  before.loopDetect && !after.loopDetect;

/** The `agent.updated` summary of a budget edit. Names the agent, never a person (D-95). */
export const budgetSummary = (agent: string, beforePence: number, afterPence: number) =>
  `${agent} daily budget ${formatPence(beforePence)} → ${formatPence(afterPence)}`;
