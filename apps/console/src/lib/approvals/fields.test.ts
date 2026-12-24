import type { ApprovalFormField } from '@weir/schemas';
import { describe, expect, it } from 'vitest';
import { fieldChanged, fieldDraftOf, fieldErrors, fieldValueText } from './fields';

const fields: ApprovalFormField[] = [
  { key: 'amount', label: 'Amount', type: 'number', value: 40, required: true, min: 0, max: 120 },
  {
    key: 'guestEmail',
    label: 'Email to the guest',
    type: 'longtext',
    value: 'Hello',
    required: true,
  },
  { key: 'note', label: 'Note', type: 'text', value: null, required: false },
];

describe('approval fields in the console (D-314)', () => {
  it('starts from the prefilled values as text', () => {
    expect(fieldDraftOf(fields)).toEqual({ amount: '40', guestEmail: 'Hello', note: '' });
  });

  it('reports the service rules by field', () => {
    expect(fieldErrors(fields, fieldDraftOf(fields))).toEqual({});
    expect(fieldErrors(fields, { amount: '150', guestEmail: ' ', note: '' })).toEqual({
      amount: 'Amount must be at most 120.',
      guestEmail: 'Fill in Email to the guest.',
    });
    expect(fieldErrors(fields, { amount: 'forty', guestEmail: 'Hi', note: '' })).toEqual({
      amount: 'Amount must be a number.',
    });
  });

  it('accepts pounds and thousands separators in numbers', () => {
    expect(fieldErrors(fields, { amount: '£1,00', guestEmail: 'Hi', note: '' })).toEqual({});
  });

  it('knows what changed', () => {
    const draft = fieldDraftOf(fields);
    expect(fieldChanged(fields[0] as ApprovalFormField, draft)).toBe(false);
    expect(fieldChanged(fields[0] as ApprovalFormField, { ...draft, amount: '35' })).toBe(true);
  });

  it('reads decided values first, then the prefilled ones', () => {
    expect(fieldValueText(fields[0] as ApprovalFormField, { amount: 35 })).toBe('35');
    expect(fieldValueText(fields[0] as ApprovalFormField, null)).toBe('40');
    expect(fieldValueText(fields[2] as ApprovalFormField, null)).toBe('–');
  });
});
