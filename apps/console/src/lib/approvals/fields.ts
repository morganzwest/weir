// Editable approval fields in the console (D-314): the form's text per field, the messages of the
// service's own rules (checkApprovalValues, shared with packages/core) and what the approver
// changed. Pure, so the inbox card and the Overview's dialog behave the same.

import { type ApprovalFormField, checkApprovalValues } from '@weir/schemas';

/** What the inputs hold: one text per field key. */
export type FieldDraft = Record<string, string>;

const asText = (value: unknown): string =>
  value === null || value === undefined ? '' : typeof value === 'string' ? value : String(value);

/** The inputs' starting text: each field's prefilled value. */
export function fieldDraftOf(fields: readonly ApprovalFormField[]): FieldDraft {
  return Object.fromEntries(fields.map((field) => [field.key, asText(field.value)]));
}

/** Messages by field key for the current draft (empty when it can be approved). */
export function fieldErrors(
  fields: readonly ApprovalFormField[],
  draft: Readonly<FieldDraft>,
): Record<string, string> {
  const checked = checkApprovalValues(fields, draft);
  if (checked.ok) return {};
  const out: Record<string, string> = {};
  for (const issue of checked.issues) out[issue.key] ??= issue.message;
  return out;
}

/** True when the approver changed this field from its prefilled value. */
export function fieldChanged(field: ApprovalFormField, draft: Readonly<FieldDraft>): boolean {
  return (draft[field.key] ?? '').trim() !== asText(field.value).trim();
}

/** A field's value for reading: the decided value when there is one, else the prefilled one. */
export function fieldValueText(
  field: ApprovalFormField,
  values: Readonly<Record<string, unknown>> | null,
): string {
  const value = values && Object.hasOwn(values, field.key) ? values[field.key] : field.value;
  const text = asText(value);
  return text === '' ? '–' : text;
}
