import { describe, expect, it } from 'vitest';
import { eventMetaSchema } from './event';
import { httpConfigSchema, parseSampleRecord, recordConfigSchema } from './flow';
import {
  isSimulatedStep,
  methodChangesData,
  SAMPLE_RESPONSE_MAX,
  simulatesChanges,
} from './test-run';

describe('simulatesChanges (FR-67, ADR 0009)', () => {
  it('simulates every test run unless its event says it is run for real', () => {
    expect(simulatesChanges({ test: true }, { meta: {} })).toBe(true);
    expect(simulatesChanges({ test: true }, { meta: { testEffects: 'real' } })).toBe(false);
    expect(simulatesChanges({ test: false }, { meta: {} })).toBe(false);
  });

  it('only accepts the explicit choice on an event', () => {
    expect(eventMetaSchema.safeParse({ testEffects: 'real' }).success).toBe(true);
    expect(eventMetaSchema.safeParse({ testEffects: 'simulate' }).success).toBe(false);
  });

  it('counts every method but GET and HEAD as a change', () => {
    expect(['GET', 'HEAD', 'get'].some(methodChangesData)).toBe(false);
    expect(['POST', 'PUT', 'PATCH', 'DELETE'].every(methodChangesData)).toBe(true);
  });
});

describe('isSimulatedStep', () => {
  it('reads dryRun from the steps the engine simulates itself', () => {
    for (const type of ['http', 'record', 'emit', 'mcp', 'handoff'] as const) {
      expect(isSimulatedStep({ type, input: null, output: { dryRun: true } }), type).toBe(true);
      expect(isSimulatedStep({ type, input: null, output: { ok: 1 } }), type).toBe(false);
    }
  });

  it("does not trust a code step's own output, only the calls the engine recorded", () => {
    const code = { type: 'code', output: { dryRun: true } } as const;
    expect(isSimulatedStep({ ...code, input: {} })).toBe(false);
    expect(isSimulatedStep({ ...code, input: { simulatedRequests: [] } })).toBe(false);
    expect(isSimulatedStep({ ...code, input: { simulatedRequests: [{ path: '/x' }] } })).toBe(true);
  });
});

describe('sample responses', () => {
  const http = { method: 'POST', url: 'https://api.example.com/x' };
  const record = { connector: 'pms', op: 'create', object: 'reservation', key: '' };

  it('takes JSON or text for HTTP, and keeps braces as they are', () => {
    for (const sampleResponse of ['{"id":1}', 'OK', '{{ not.a.template }}']) {
      expect(httpConfigSchema.safeParse({ ...http, sampleResponse }).success).toBe(true);
    }
    const long = 'x'.repeat(SAMPLE_RESPONSE_MAX + 1);
    expect(httpConfigSchema.safeParse({ ...http, sampleResponse: long }).success).toBe(false);
  });

  it('needs a JSON object for a record', () => {
    expect(recordConfigSchema.safeParse({ ...record, sampleResponse: '{"id":1}' }).success).toBe(
      true,
    );
    for (const sampleResponse of ['[1]', 'OK', 'null']) {
      expect(recordConfigSchema.safeParse({ ...record, sampleResponse }).success).toBe(false);
      expect(parseSampleRecord(sampleResponse)).toBeNull();
    }
  });
});
