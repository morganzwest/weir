// The inspector's "Advanced" disclosure (per-step retries, keep from agent): collapsed by default,
// open whenever something inside it is set or wrong, so nothing that matters is hidden.

/** The form fields the Advanced section holds; absent ones are not in that step's form. */
export interface AdvancedValues {
  retries?: string | undefined;
  keepFromAgent?: boolean | undefined;
}

const ADVANCED_FIELDS = ['retries', 'keepFromAgent'] as const;

/** Whether any Advanced field has a non-default value or an error. */
export function advancedNeedsOpen(
  values: AdvancedValues,
  errors: Readonly<Partial<Record<string, unknown>>>,
): boolean {
  if ((values.retries ?? '').trim() !== '') return true;
  if (values.keepFromAgent === true) return true;
  return ADVANCED_FIELDS.some((field) => errors[field] !== undefined && errors[field] !== null);
}

/** The muted summary beside the heading, naming what is inside. */
export function advancedSummary(fields: { keepFromAgent?: boolean }): string {
  return fields.keepFromAgent ? 'Retries, personal details' : 'Retries';
}
