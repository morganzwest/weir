import { describe, expect, it } from 'vitest';
import { readableSchema } from './schema-order';

describe('readableSchema', () => {
  it('puts $schema, title, type, properties, required and additionalProperties first', () => {
    const stored = {
      type: 'object',
      title: 'Request early check-in',
      $schema: 'https://json-schema.org/draft/2020-12/schema',
      required: ['bookingRef'],
      properties: {
        bookingRef: { minLength: 1, type: 'string', title: 'Booking reference' },
        arrival: { type: 'string', format: 'time' },
      },
      additionalProperties: false,
      'x-custom': 1,
    };
    const shown = readableSchema(stored);
    expect(Object.keys(shown)).toEqual([
      '$schema',
      'title',
      'type',
      'properties',
      'required',
      'additionalProperties',
      'x-custom',
    ]);
    expect(Object.keys(shown.properties)).toEqual(['bookingRef', 'arrival']);
    expect(Object.keys(shown.properties.bookingRef)).toEqual(['title', 'type', 'minLength']);
    // Same content, display order only.
    expect(shown).toEqual(stored);
  });
});
