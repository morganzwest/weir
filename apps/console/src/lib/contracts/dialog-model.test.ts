import { describe, expect, it } from 'vitest';
import {
  addOptions,
  describeField,
  kindOf,
  nameFromTitle,
  patchForKind,
  removeOption,
  splitOptions,
} from './dialog-model';
import { newFieldRow } from './form';

describe('nameFromTitle', () => {
  it('puts the action word last and drops small words', () => {
    expect(nameFromTitle('Request a refund')).toBe('refund.request');
    expect(nameFromTitle('Report a fault')).toBe('fault.report');
    expect(nameFromTitle('Request late check-out')).toBe('late_check_out.request');
  });
  it('otherwise keeps the first word first', () => {
    expect(nameFromTitle('Early check-in request')).toBe('early.check_in_request');
    expect(nameFromTitle('Guest  Wi-Fi  code!')).toBe('guest.wi_fi_code');
  });
  it('suggests nothing for one word', () => {
    expect(nameFromTitle('Refund')).toBe('');
    expect(nameFromTitle('  ')).toBe('');
  });
  it('makes names the gateway accepts', () => {
    for (const title of ['Send the welcome email', 'Café booking (VIP)', 'Book 2 rooms']) {
      expect(nameFromTitle(title)).toMatch(/^[a-z0-9_]+(\.[a-z0-9_]+)+$/);
    }
  });
});

describe('field kinds', () => {
  it('folds text formats into the type and back', () => {
    expect(kindOf({ type: 'string', format: 'none' })).toBe('text');
    expect(kindOf({ type: 'string', format: 'time' })).toBe('time');
    expect(kindOf({ type: 'enum', format: 'none' })).toBe('enum');
    expect(patchForKind('email')).toEqual({ type: 'string', format: 'email' });
    expect(patchForKind('text')).toEqual({ type: 'string', format: 'none' });
    expect(patchForKind('boolean')).toEqual({ type: 'boolean', format: 'none' });
  });
});

describe('options', () => {
  it('adds typed options, several at once, without repeats', () => {
    expect(addOptions('', 'GBP | EUR, DKK')).toBe('GBP | EUR | DKK');
    expect(addOptions('GBP | EUR', 'EUR, USD')).toBe('GBP | EUR | USD');
    expect(addOptions('GBP', '  ')).toBe('GBP');
  });
  it('removes and splits', () => {
    expect(removeOption('GBP | EUR | DKK', 'EUR')).toBe('GBP | DKK');
    expect(splitOptions(' a |  | b ')).toEqual(['a', 'b']);
  });
});

describe('describeField', () => {
  const row = (patch: Partial<ReturnType<typeof newFieldRow>>) => ({
    ...newFieldRow('k'),
    ...patch,
  });
  it('says what the agent must give', () => {
    expect(describeField(row({ required: true }))).toBe('text, required');
    expect(describeField(row({ format: 'time' }))).toBe('time (HH:MM), optional');
    expect(describeField(row({ type: 'enum', options: 'GBP | EUR | DKK' }))).toBe(
      'GBP, EUR or DKK, optional',
    );
    expect(describeField(row({ type: 'list', itemType: 'number' }))).toBe(
      'list of numbers, optional',
    );
    expect(describeField(row({ type: 'list', itemType: 'enum', options: 'a | b' }))).toBe(
      'list of a or b, optional',
    );
    expect(describeField(row({ type: 'list' }))).toBe('list, optional');
    expect(
      describeField(row({ type: 'object', children: [newFieldRow('a'), newFieldRow('b')] })),
    ).toBe('a group of 2 fields, optional');
  });
});
