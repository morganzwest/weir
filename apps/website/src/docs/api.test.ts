import { describe, expect, it } from 'vitest';
import { API_EXAMPLES } from '../../content/api/examples';
import { apiOperations, apiTags, brand, typeLabel } from './api';

describe('the API reference data', () => {
  it('reads every operation of the OpenAPI document, grouped by tag', () => {
    const ops = apiOperations();
    expect(ops.length).toBeGreaterThan(0);
    expect(new Set(ops.map((o) => o.anchor)).size).toBe(ops.length);
    expect(apiTags().flatMap((t) => t.operations)).toHaveLength(ops.length);
  });

  it('has an example for every operation, and none for operations that do not exist', () => {
    const ids = apiOperations().map((o) => o.operationId);
    expect(Object.keys(API_EXAMPLES).sort()).toEqual([...ids].sort());
  });

  it('gives every example a JSON response body', () => {
    for (const [id, ex] of Object.entries(API_EXAMPLES)) {
      if (id === 'streamLiveUpdates') continue;
      expect(() => JSON.parse(ex.response.body), id).not.toThrow();
    }
  });

  it('shows the product name, never the working name', () => {
    expect(brand('Conduit-Signature on https://api.conduit.example (urn:conduit:problem:x)')).toBe(
      'Weir-Signature on https://api.your-domain.example (urn:weir:problem:x)',
    );
    const text = JSON.stringify(apiOperations());
    expect(text).not.toMatch(/conduit/i);
  });

  it('labels types as a reader expects', () => {
    expect(typeLabel({ type: 'string', pattern: '^evt_[0-7][0-9a-z]{25}$' })).toBe('evt_… ID');
    expect(typeLabel({ enum: ['approved', 'rejected'] })).toBe('"approved" | "rejected"');
    expect(typeLabel({ type: 'array', items: { type: 'string' } })).toBe('array of string');
    expect(typeLabel({ type: ['string', 'null'] })).toBe('string | null');
  });
});
