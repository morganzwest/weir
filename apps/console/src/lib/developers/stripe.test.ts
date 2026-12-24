import type { StripeActionView, StripeConnectionView } from '@weir/schemas';
import { describe, expect, it } from 'vitest';
import {
  stripeActionPermissions,
  stripeChanges,
  stripeDisconnectDescription,
  stripeEventLabels,
  stripeModeLabel,
  stripeStatusBadge,
  toggleStripeEvent,
} from './stripe';

const action: StripeActionView = {
  name: 'refund_payment',
  title: 'Refund payment',
  description: 'Refunds a payment in full or in part.',
  enabled: false,
  contractName: null,
  contractId: null,
  risk: 'high',
  suggestedRisk: 'high',
  riskOverride: null,
  requireApproval: false,
  permissions: ['Refunds: Write'],
};

const connection: StripeConnectionView = {
  id: 'stc_01jzzzzzzzzzzzzzzzzzzzzzzz',
  name: 'Stripe',
  mode: 'test',
  accountId: 'acct_123',
  keyHint: 'abcd',
  events: ['stripe.payment.succeeded', 'stripe.checkout.completed'],
  status: 'active',
  endpointId: 'we_123',
  webhookSetup: 'weir',
  lastEventAt: null,
  lastError: null,
  actionPrefix: null,
  actions: [action],
  createdAt: '2026-12-13T09:00:00.000Z',
};

describe('Stripe card helpers (D-350)', () => {
  it('reads status and mode as words', () => {
    expect(stripeStatusBadge('failed')).toEqual({ status: 'failed', label: 'Needs attention' });
    expect(stripeStatusBadge('paused').label).toBe('Paused');
    expect(stripeStatusBadge('active').label).toBe('Active');
    expect(stripeModeLabel('live')).toBe('Live mode');
    expect(stripeModeLabel('test')).toBe('Test mode');
  });

  it('lists and toggles events in the form order', () => {
    expect(stripeEventLabels(connection.events)).toEqual([
      'Checkout completed',
      'Payment succeeded',
    ]);
    expect(toggleStripeEvent(connection.events, 'stripe.payment.succeeded', false)).toEqual([
      'stripe.checkout.completed',
    ]);
    expect(toggleStripeEvent(['stripe.dispute.opened'], 'stripe.checkout.completed', true)).toEqual(
      ['stripe.checkout.completed', 'stripe.dispute.opened'],
    );
  });

  it('sends only what changed, and a key only when one is pasted', () => {
    expect(
      stripeChanges(connection, { name: ' Stripe ', events: [...connection.events].reverse() }),
    ).toEqual({});
    expect(
      stripeChanges(connection, {
        name: 'Payments',
        events: ['stripe.dispute.opened'],
        key: ' rk_test_new ',
      }),
    ).toEqual({ name: 'Payments', events: ['stripe.dispute.opened'], key: 'rk_test_new' });
  });

  it('says what disconnecting does, including actions that are on', () => {
    expect(stripeDisconnectDescription(connection)).not.toContain('actions stop working');
    const withAction = { ...connection, actions: [{ ...action, enabled: true }] };
    expect(stripeDisconnectDescription(withAction)).toContain('actions stop working');
  });

  it('lists the permissions an action needs', () => {
    expect(stripeActionPermissions(action)).toBe('Needs Refunds: Write');
    expect(
      stripeActionPermissions({ ...action, permissions: ['Customers: Write', 'Invoices: Write'] }),
    ).toBe('Needs Customers: Write and Invoices: Write');
  });
});
