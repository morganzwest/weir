// The Policies form of the Guardrails page (T6.1, prototype gov-pages §2.1): text values for the
// inputs, conversion to the policy settings with per-field messages, and which live signals change
// the right column (agent budgets, recent interventions).

import {
  POLICY_SETTING_KEYS,
  type PolicySettingKey,
  type PolicySettings,
  parsePiiFields,
  policySettingsSchema,
} from '@weir/schemas';

const NUMBER_KEYS = [
  'maxHops',
  'maxAgents',
  'runTokenBudget',
  'rateLimit',
  'sourceRateLimit',
  'idemWindowMin',
] as const;
type NumberKey = (typeof NUMBER_KEYS)[number];

export type PolicyFormValues = Omit<PolicySettings, NumberKey | 'piiFields'> &
  Record<NumberKey, string> & { piiFields: string };

export function formOf(settings: PolicySettings): PolicyFormValues {
  return {
    ...settings,
    maxHops: String(settings.maxHops),
    maxAgents: String(settings.maxAgents),
    runTokenBudget: String(settings.runTokenBudget),
    rateLimit: String(settings.rateLimit),
    sourceRateLimit: String(settings.sourceRateLimit),
    idemWindowMin: String(settings.idemWindowMin),
    piiFields: settings.piiFields.join(', '),
  };
}

export type FormErrors = Partial<Record<PolicySettingKey, string>>;

/** The settings, or the first message per field (in form order). */
export function settingsOf(
  values: PolicyFormValues,
): { ok: true; settings: PolicySettings } | { ok: false; errors: FormErrors } {
  const errors: FormErrors = {};
  const numbers: Partial<Record<NumberKey, number>> = {};
  for (const key of NUMBER_KEYS) {
    const text = values[key].trim();
    if (!/^[0-9]{1,9}$/.test(text)) errors[key] = 'Enter a whole number.';
    else numbers[key] = Number(text);
  }
  const parsed = policySettingsSchema.safeParse({
    ...values,
    ...numbers,
    piiFields: parsePiiFields(values.piiFields),
  });
  if (!parsed.success) {
    for (const issue of parsed.error.issues) {
      const key = issue.path[0] as PolicySettingKey | undefined;
      if (key && !(key in errors)) errors[key] = `${issue.message}.`;
    }
  }
  if (Object.keys(errors).length > 0 || !parsed.success) {
    const ordered: FormErrors = {};
    for (const key of POLICY_SETTING_KEYS) if (errors[key]) ordered[key] = errors[key];
    return { ok: false, errors: ordered };
  }
  return { ok: true, settings: parsed.data };
}

interface SignalLike {
  kind: 'message' | 'touch' | 'stale';
  message?: { type: string; subject: { kind: string } };
}

const SIDE_KINDS = new Set(['agent', 'turn', 'step']);

/** Blocked events, agent changes, turns and steps (spend), and stream gaps refetch the column. */
export function changesSide(signal: SignalLike): boolean {
  if (signal.kind === 'stale') return true;
  if (signal.kind !== 'message' || !signal.message) return false;
  return signal.message.type === 'event.blocked' || SIDE_KINDS.has(signal.message.subject.kind);
}

/** "£12.50" typed into the budget dialog as integer pence, or null. */
export function penceOf(text: string): number | null {
  const trimmed = text.trim().replace(/^£/, '');
  if (!/^[0-9]{1,6}(\.[0-9]{1,2})?$/.test(trimmed)) return null;
  return Math.round(Number(trimmed) * 100);
}
