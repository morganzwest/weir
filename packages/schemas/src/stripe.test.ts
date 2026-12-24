import { describe, expect, it } from 'vitest';
import { eventNameSchema } from './event';
import {
  createStripeConnectionSchema,
  isStripeEventType,
  STRIPE_ACTION_DEFINITIONS,
  STRIPE_ACTIONS,
  STRIPE_EVENT_MAP,
  STRIPE_WEIR_EVENTS,
  stripeActionContractName,
  stripeActionInputSchema,
  stripeEventTypesFor,
  stripeKeySchema,
  stripeModeOf,
  updateStripeConnectionSchema,
} from './stripe';

const KEY = 'rk_test_51AbCdEfGhIjKlMnOpQrStUv';

describe('Stripe events (D-350)', () => {
  it('maps seven Stripe types to valid Weir event names', () => {
    expect(Object.keys(STRIPE_EVENT_MAP)).toHaveLength(7);
    for (const name of STRIPE_WEIR_EVENTS) {
      expect(eventNameSchema.safeParse(name).success, name).toBe(true);
      expect(name.startsWith('stripe.')).toBe(true);
    }
  });

  it('knows its own types only', () => {
    expect(isStripeEventType('payment_intent.succeeded')).toBe(true);
    expect(isStripeEventType('customer.deleted')).toBe(false);
    expect(isStripeEventType('toString')).toBe(false);
  });

  it('subscribes to the Stripe types of the chosen events', () => {
    expect(stripeEventTypesFor(['stripe.payment.failed', 'stripe.dispute.opened'])).toEqual([
      'payment_intent.payment_failed',
      'charge.dispute.created',
    ]);
    expect(stripeEventTypesFor([])).toEqual([]);
  });
});

describe('Stripe keys', () => {
  it('accepts restricted keys and reads their mode', () => {
    expect(stripeKeySchema.parse(` ${KEY} `)).toBe(KEY);
    expect(stripeModeOf(KEY)).toBe('test');
    expect(stripeModeOf('rk_live_51AbCdEfGhIjKlMnOp')).toBe('live');
  });

  it('refuses secret keys with their own copy', () => {
    const result = stripeKeySchema.safeParse('sk_live_51AbCdEfGhIjKlMnOp');
    expect(result.success).toBe(false);
    expect(result.error?.issues[0]?.message).toMatch(/secret key/);
  });

  it('refuses anything else', () => {
    for (const value of ['', 'pk_test_123', 'rk_test_', 'rk_test_abc def', 'whsec_abc']) {
      expect(stripeKeySchema.safeParse(value).success, value).toBe(false);
    }
  });
});

describe('Stripe connection input', () => {
  it('defaults to every event and removes repeats', () => {
    const parsed = createStripeConnectionSchema.parse({ name: 'Payments', key: KEY });
    expect(parsed.events).toEqual(STRIPE_WEIR_EVENTS);
    const chosen = createStripeConnectionSchema.parse({
      name: 'Payments',
      key: KEY,
      events: ['stripe.payment.failed', 'stripe.payment.failed'],
    });
    expect(chosen.events).toEqual(['stripe.payment.failed']);
  });

  it('needs at least one known event', () => {
    expect(
      createStripeConnectionSchema.safeParse({ name: 'Payments', key: KEY, events: [] }).success,
    ).toBe(false);
    expect(
      updateStripeConnectionSchema.safeParse({ events: ['stripe.customer.deleted'] }).success,
    ).toBe(false);
  });

  it('pauses and resumes, nothing else', () => {
    expect(updateStripeConnectionSchema.safeParse({ status: 'paused' }).success).toBe(true);
    expect(updateStripeConnectionSchema.safeParse({ status: 'failed' }).success).toBe(false);
  });
});

describe('Stripe actions', () => {
  it('builds a JSON Schema per action with its required fields', () => {
    for (const action of STRIPE_ACTIONS) {
      const schema = stripeActionInputSchema('stripe', action);
      const required = STRIPE_ACTION_DEFINITIONS[action].fields
        .filter((f) => f.required)
        .map((f) => f.name);
      expect(schema.required ?? []).toEqual(required);
      expect(eventNameSchema.safeParse(stripeActionContractName('stripe_2', action)).success).toBe(
        true,
      );
    }
  });

  it('marks refunds high risk and reads low', () => {
    expect(STRIPE_ACTION_DEFINITIONS.refund_payment.risk).toBe('high');
    expect(STRIPE_ACTION_DEFINITIONS.find_customer.readOnly).toBe(true);
    expect(STRIPE_ACTION_DEFINITIONS.get_payment.readOnly).toBe(true);
    expect(STRIPE_ACTION_DEFINITIONS.create_payment_link.readOnly).toBe(false);
  });
});
