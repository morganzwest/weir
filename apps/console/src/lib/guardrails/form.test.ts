import { DEFAULT_POLICY, type PolicySettings } from '@weir/schemas';
import { describe, expect, it } from 'vitest';
import { changesSide, formOf, penceOf, settingsOf } from './form';

const { retention: _r, legalHold: _l, ...rest } = DEFAULT_POLICY;
const settings: PolicySettings = { ...rest, piiFields: [...DEFAULT_POLICY.piiFields] };

describe('policies form', () => {
  it('round-trips the settings', () => {
    expect(settingsOf(formOf(settings))).toEqual({ ok: true, settings });
  });

  it('reports one message per field in form order', () => {
    const result = settingsOf({
      ...formOf(settings),
      idemWindowMin: '0',
      maxHops: '',
      maxAgents: '21',
    });
    expect(result).toEqual({
      ok: false,
      errors: {
        maxHops: 'Enter a whole number.',
        maxAgents: 'Max agents must be 1 to 20.',
        idemWindowMin: 'Idempotency window must be 1 to 1440.',
      },
    });
  });

  it('parses the PII list', () => {
    const result = settingsOf({ ...formOf(settings), piiFields: 'email, phone,' });
    expect(result.ok && result.settings.piiFields).toEqual(['email', 'phone']);
  });
});

describe('helpers', () => {
  it('pence', () => {
    expect(penceOf('£12.5')).toBe(1250);
    expect(penceOf('40')).toBe(4000);
    expect(penceOf('abc')).toBeNull();
    expect(penceOf('1.234')).toBeNull();
  });

  it('live signals', () => {
    expect(changesSide({ kind: 'stale' })).toBe(true);
    expect(
      changesSide({
        kind: 'message',
        message: { type: 'event.blocked', subject: { kind: 'event' } },
      }),
    ).toBe(true);
    expect(
      changesSide({
        kind: 'message',
        message: { type: 'event.received', subject: { kind: 'event' } },
      }),
    ).toBe(false);
    expect(
      changesSide({
        kind: 'message',
        message: { type: 'agent.updated', subject: { kind: 'agent' } },
      }),
    ).toBe(true);
  });
});
