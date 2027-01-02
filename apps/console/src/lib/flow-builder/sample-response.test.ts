import { SAMPLE_RESPONSE_MAX } from '@weir/schemas';
import { describe, expect, it } from 'vitest';
import { sampleResponseText } from './sample-response';

describe('sampleResponseText (ADR 0009)', () => {
  it('offers the body of an HTTP response, as JSON or text', () => {
    expect(sampleResponseText('http', { status: 201, headers: {}, body: { id: 7 } })).toBe(
      '{\n  "id": 7\n}',
    );
    expect(sampleResponseText('http', { status: 200, headers: {}, body: 'OK' })).toBe('OK');
  });

  it('offers a record without the fields the step adds itself', () => {
    expect(sampleResponseText('record', { id: 'C-1', created: true })).toBe('{\n  "id": "C-1"\n}');
    expect(sampleResponseText('record', { deleted: true })).toBeNull();
  });

  it('offers nothing for an empty or too long response, or another step type', () => {
    expect(sampleResponseText('http', { status: 204, headers: {}, body: '' })).toBeNull();
    expect(sampleResponseText('http', { body: 'x'.repeat(SAMPLE_RESPONSE_MAX + 1) })).toBeNull();
    expect(sampleResponseText('code', { body: 'x' })).toBeNull();
    expect(sampleResponseText('http', null)).toBeNull();
  });
});
