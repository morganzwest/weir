import { publishEventAcceptedSchema, publishEventBodySchema } from '@weir/schemas';
import { describe, expect, it } from 'vitest';
import { EXAMPLE_EVENT, SAMPLE_ACCEPTED, sendEventCurl } from './http-api';

describe('HTTP API examples (D-87, D-161)', () => {
  it('sends a body the route accepts', () => {
    expect(publishEventBodySchema.safeParse(EXAMPLE_EVENT).success).toBe(true);
    const curl = sendEventCurl('https://api.weir.morganwest.me');
    expect(curl.split('\n')[0]).toBe('curl https://api.weir.morganwest.me/v1/events \\');
    const body = curl.slice(curl.indexOf("-d '") + 4, curl.lastIndexOf("'"));
    expect(JSON.parse(body)).toEqual(EXAMPLE_EVENT);
  });

  it('shows a response the route could return', () => {
    expect(publishEventAcceptedSchema.parse(SAMPLE_ACCEPTED)).toEqual(SAMPLE_ACCEPTED);
    expect(SAMPLE_ACCEPTED.checks).toHaveLength(8);
  });

  it('shows the checks the gateway gives a contract event sent with an API key', () => {
    const detail = (k: string) => SAMPLE_ACCEPTED.checks.find((c) => c.k === k)?.d;
    expect(detail('Schema')).toBe('Valid against guest.checkin.early_request v3');
    expect(detail('Permission')).toBe('API key with contracts:call');
    expect(detail('Rate limit')).toMatch(/left this minute; \d+ of \d+ left for this API key$/);
    expect(SAMPLE_ACCEPTED.event.contractVersion).toBe(3);
  });
});
