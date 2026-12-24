// mcp step argument typing (T7.10).

import { describe, expect, it } from 'vitest';
import { typedArguments } from './mcp';

const schema = {
  type: 'object',
  properties: {
    from: { type: 'string' },
    guests: { type: 'integer' },
    pets: { type: 'boolean' },
    note: { type: 'string' },
    statuses: { type: 'array', items: { type: 'string' } },
    guest: { type: 'object' },
  },
  required: ['from'],
};

describe('typedArguments', () => {
  it('types numbers and yes/no from text and drops empty optional arguments', () => {
    expect(
      typedArguments({ from: '2026-12-10', guests: ' 2 ', pets: 'true', note: '' }, schema),
    ).toEqual({ from: '2026-12-10', guests: 2, pets: true });
  });

  it('keeps an empty required argument and text that is not a number', () => {
    expect(typedArguments({ from: '', guests: 'two' }, schema)).toEqual({
      from: '',
      guests: 'two',
    });
  });

  it('parses JSON lists and objects where the schema asks for them (D-221)', () => {
    expect(
      typedArguments(
        { from: 'x', statuses: ' ["open", "closed"] ', guest: '{"name":"Sam"}', note: '[1]' },
        schema,
      ),
    ).toEqual({
      from: 'x',
      statuses: ['open', 'closed'],
      guest: { name: 'Sam' },
      note: '[1]',
    });
    // Not JSON of the right kind: left as text, for the gateway to refuse with the field's name.
    expect(typedArguments({ from: 'x', statuses: 'open', guest: '[1]' }, schema)).toEqual({
      from: 'x',
      statuses: 'open',
      guest: '[1]',
    });
  });
});
