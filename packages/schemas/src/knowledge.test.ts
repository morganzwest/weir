import { describe, expect, it } from 'vitest';
import { checkLiveSourceConfig, KNOWLEDGE_COPY } from './knowledge';

describe('checkLiveSourceConfig (D-22, D-190)', () => {
  it('accepts the seeded PMS reservation lookup', () => {
    expect(
      checkLiveSourceConfig({
        connector: 'pms',
        object: 'reservation',
        key: '{{ event.data.reservationId }}',
      }),
    ).toEqual({ ok: true, connector: 'pms', object: 'reservation' });
  });
  it('names what is wrong', () => {
    expect(checkLiveSourceConfig({ connector: 'crm', object: 'contact', key: 'x' })).toEqual({
      ok: false,
      reason: KNOWLEDGE_COPY.liveUnknownConnector,
    });
    expect(checkLiveSourceConfig({ connector: 'pms', object: 'invoice', key: 'x' })).toEqual({
      ok: false,
      reason: KNOWLEDGE_COPY.liveUnknownObject,
    });
    expect(
      checkLiveSourceConfig({ connector: 'pms', object: 'reservation', key: '{{ open' }),
    ).toEqual({ ok: false, reason: KNOWLEDGE_COPY.liveBadKey });
    expect(checkLiveSourceConfig(null)).toEqual({
      ok: false,
      reason: KNOWLEDGE_COPY.liveUnknownConnector,
    });
    // Inherited keys are not connectors.
    expect(checkLiveSourceConfig({ connector: 'toString', object: 'x', key: 'x' }).ok).toBe(false);
  });
});
