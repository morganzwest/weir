import { describe, expect, it } from 'vitest';
import { listenerHint, NO_LISTENER_HINT } from './listener-hint';

const listeners = [
  {
    name: 'billing.refund.request',
    contract: { version: 2, risk: 'high' as const },
    flows: ['Refund request'],
  },
  {
    name: 'guest.checkin.early_request',
    contract: { version: 1, risk: 'low' as const },
    flows: [],
  },
  { name: 'pms.booking.created', contract: null, flows: ['Pre-arrival', 'Welcome pack'] },
];

describe('send dialog live hint (prototype main-pages.md §2)', () => {
  it('describes an active contract with its version, risk and flows', () => {
    expect(listenerHint('billing.refund.request', listeners)).toBe(
      'Contract v2, high risk. Triggers Refund request.',
    );
    expect(listenerHint(' guest.checkin.early_request ', listeners)).toBe(
      'Contract v1, low risk. Triggers no flows.',
    );
  });

  it('lists the flows a non-contract name triggers', () => {
    expect(listenerHint('pms.booking.created', listeners)).toBe(
      'Triggers Pre-arrival, Welcome pack.',
    );
  });

  it('says nothing listens otherwise', () => {
    expect(listenerHint('custom.event', listeners)).toBe(NO_LISTENER_HINT);
    expect(listenerHint('', [])).toBe(NO_LISTENER_HINT);
  });
});
