import { describe, expect, it } from 'vitest';
import type { FetchLike } from './http';
import {
  createStripeWebhookEndpoint,
  deleteStripeWebhookEndpoint,
  inspectStripeKey,
  parseStripeEvent,
  runStripeAction,
  StripeError,
  stripeCallRef,
  stripeEventToWeir,
  stripeForm,
  stripeSignatureHeader,
  verifyStripeSignature,
} from './stripe';

const SECRET = 'whsec_test_secret';
const KEY = 'rk_test_51AbCdEfGhIjKlMnOp';
const NOW = new Date('2026-12-13T12:00:00Z');
const T = Math.floor(NOW.getTime() / 1000);
const bytes = (s: string) => new TextEncoder().encode(s);

const event = (type: string, object: Record<string, unknown>, extra = {}) =>
  JSON.stringify({
    id: 'evt_1Abc',
    object: 'event',
    type,
    livemode: false,
    created: T,
    data: { object },
    ...extra,
  });

describe('verifyStripeSignature (D-350)', () => {
  const body = event('payment_intent.succeeded', { id: 'pi_1' });

  it('accepts a body signed with the secret within five minutes', () => {
    const header = stripeSignatureHeader(SECRET, body, T - 120);
    expect(verifyStripeSignature({ secret: SECRET, header, body: bytes(body), now: NOW })).toBe(
      'ok',
    );
  });

  it('accepts when any v1 signature matches (secret rotation)', () => {
    const good = stripeSignatureHeader(SECRET, body, T).split(',')[1];
    const header = `t=${T},v1=${'0'.repeat(64)},${good},v0=abc`;
    expect(verifyStripeSignature({ secret: SECRET, header, body: bytes(body), now: NOW })).toBe(
      'ok',
    );
  });

  it('refuses missing, malformed, old, future and wrong signatures', () => {
    const check = (header: string | undefined, raw = body) =>
      verifyStripeSignature({ secret: SECRET, header, body: bytes(raw), now: NOW });
    expect(check(undefined)).toBe('missing');
    expect(check('v1=abc')).toBe('malformed');
    expect(check(`t=${T}`)).toBe('malformed');
    expect(check(stripeSignatureHeader(SECRET, body, T - 301))).toBe('expired');
    expect(check(stripeSignatureHeader(SECRET, body, T + 301))).toBe('expired');
    expect(check(stripeSignatureHeader('whsec_other', body, T))).toBe('mismatch');
    expect(check(stripeSignatureHeader(SECRET, body, T), `${body} `)).toBe('mismatch');
  });
});

describe('Stripe events to Weir events', () => {
  const map = (type: string, object: Record<string, unknown>) => {
    const parsed = parseStripeEvent(bytes(event(type, object)));
    if (!parsed) throw new Error('not parsed');
    return stripeEventToWeir(parsed);
  };

  it('refuses bodies that are not Stripe events', () => {
    expect(parseStripeEvent(bytes('not json'))).toBeNull();
    expect(parseStripeEvent(bytes('{"object":"list"}'))).toBeNull();
    expect(parseStripeEvent(bytes(event('x', {}, { id: 'nope' })))).toBeNull();
    expect(parseStripeEvent(bytes(event('x', {})))).toBeNull();
  });

  it('maps a completed checkout with amounts in minor units and the booking metadata', () => {
    const mapped = map('checkout.session.completed', {
      id: 'cs_test_1',
      amount_total: 12500,
      currency: 'GBP',
      payment_status: 'paid',
      customer: { id: 'cus_1', email: 'x@example.com' },
      customer_details: { email: 'guest@example.com', name: 'Not kept', phone: '+44' },
      client_reference_id: 'BK-1',
      payment_intent: 'pi_1',
      payment_link: 'plink_1',
      metadata: { booking_reference: 'BK-1', n: 5 },
      payment_method_details: { card: { last4: '4242' } },
    });
    expect(mapped).toEqual({
      kind: 'event',
      name: 'stripe.checkout.completed',
      data: {
        stripe: {
          eventId: 'evt_1Abc',
          type: 'checkout.session.completed',
          livemode: false,
          created: NOW.toISOString(),
        },
        sessionId: 'cs_test_1',
        amount: 12500,
        currency: 'gbp',
        paymentStatus: 'paid',
        customerId: 'cus_1',
        customerEmail: 'guest@example.com',
        clientReferenceId: 'BK-1',
        paymentIntentId: 'pi_1',
        paymentLinkId: 'plink_1',
        invoiceId: null,
        metadata: { booking_reference: 'BK-1' },
      },
    });
    expect(JSON.stringify(mapped)).not.toContain('4242');
    expect(JSON.stringify(mapped)).not.toContain('Not kept');
  });

  it('maps a failed payment with codes only, never Stripe’s message', () => {
    const mapped = map('payment_intent.payment_failed', {
      id: 'pi_2',
      amount: 9900,
      currency: 'gbp',
      last_payment_error: {
        code: 'card_declined',
        decline_code: 'insufficient_funds',
        message: 'Your card has insufficient funds.',
      },
    });
    expect(mapped.kind).toBe('event');
    if (mapped.kind !== 'event') return;
    expect(mapped.name).toBe('stripe.payment.failed');
    expect(mapped.data).toMatchObject({
      failureCode: 'card_declined',
      declineCode: 'insufficient_funds',
    });
    expect(JSON.stringify(mapped)).not.toContain('insufficient funds');
  });

  it('maps invoices, refunds and disputes', () => {
    const invoice = map('invoice.overdue', {
      id: 'in_1',
      number: 'A-0001',
      amount_due: 5000,
      amount_paid: 0,
      amount_remaining: 5000,
      currency: 'gbp',
      customer: 'cus_1',
      customer_email: 'guest@example.com',
      due_date: T,
      hosted_invoice_url: 'https://invoice.stripe.com/i/1',
    });
    expect(invoice).toMatchObject({
      kind: 'event',
      name: 'stripe.invoice.overdue',
      data: { invoiceId: 'in_1', amountRemaining: 5000, dueDate: NOW.toISOString() },
    });
    expect(
      map('refund.created', { id: 're_1', amount: 100, currency: 'gbp', payment_intent: 'pi_1' }),
    ).toMatchObject({ name: 'stripe.refund.created', data: { refundId: 're_1', chargeId: null } });
    expect(
      map('charge.dispute.created', {
        id: 'dp_1',
        amount: 100,
        currency: 'gbp',
        charge: 'ch_1',
        evidence_details: { due_by: T },
      }),
    ).toMatchObject({
      name: 'stripe.dispute.opened',
      data: { disputeId: 'dp_1', evidenceDueBy: NOW.toISOString() },
    });
  });

  it('ignores types Weir does not subscribe to and reports unreadable objects', () => {
    expect(map('customer.deleted', { id: 'cus_1' })).toEqual({ kind: 'ignored' });
    expect(map('payment_intent.succeeded', { id: 'pi_1' })).toEqual({
      kind: 'unreadable',
      name: 'stripe.payment.succeeded',
    });
  });
});

describe('Stripe HTTP', () => {
  type Seen = { url: string; init: RequestInit };
  const fake = (
    answer: (url: string, init: RequestInit) => { status?: number; body?: unknown },
  ): { fetch: FetchLike; seen: Seen[] } => {
    const seen: Seen[] = [];
    return {
      seen,
      fetch: async (url, init) => {
        seen.push({ url, init });
        const { status = 200, body = {} } = answer(url, init);
        return new Response(JSON.stringify(body), { status });
      },
    };
  };
  const header = (s: Seen, name: string) => (s.init.headers as Record<string, string>)[name];

  it('encodes nested forms as Stripe expects', () => {
    expect(
      decodeURIComponent(
        stripeForm({ a: 1, line_items: [{ price: 'p', quantity: 1 }], m: { k: 'v' }, n: null }),
      ),
    ).toBe('a=1&line_items[0][price]=p&line_items[0][quantity]=1&m[k]=v');
  });

  it('checks a key with the webhook endpoint permission and reads the account when allowed', async () => {
    const { fetch, seen } = fake((url) =>
      url.includes('/v1/account') ? { status: 403, body: { error: { type: 'x' } } } : {},
    );
    expect(await inspectStripeKey(KEY, { fetch })).toEqual({ accountId: null });
    expect(seen[0]?.url).toBe('https://api.stripe.com/v1/webhook_endpoints?limit=1');
    expect(header(seen[0] as Seen, 'authorization')).toBe(`Bearer ${KEY}`);
    expect(header(seen[0] as Seen, 'stripe-version')).toMatch(/^\d{4}-\d{2}-\d{2}/);
    expect(seen[0]?.init.redirect).toBe('manual');
  });

  it('maps refusals to fixed copy without Stripe’s words', async () => {
    const { fetch } = fake(() => ({
      status: 401,
      body: { error: { message: `Invalid API Key provided: ${KEY}` } },
    }));
    const error = await inspectStripeKey(KEY, { fetch }).catch((e: unknown) => e);
    expect(error).toBeInstanceOf(StripeError);
    expect((error as StripeError).code).toBe('unauthorized');
    expect((error as StripeError).message).not.toContain(KEY);
  });

  it('creates Weir’s endpoint with the chosen types and pinned version', async () => {
    const { fetch, seen } = fake(() => ({ body: { id: 'we_1', secret: 'whsec_1' } }));
    const endpoint = await createStripeWebhookEndpoint(
      KEY,
      {
        url: 'https://hooks.example.com/v1/hooks/stripe/stc_1',
        eventTypes: ['invoice.paid'],
        description: 'Weir · London',
        connectionId: 'stc_1',
        idempotencyKey: 'weir-endpoint-stc_1',
      },
      { fetch },
    );
    expect(endpoint).toEqual({ id: 'we_1', secret: 'whsec_1' });
    const body = decodeURIComponent(String(seen[0]?.init.body));
    expect(body).toContain('enabled_events[0]=invoice.paid');
    expect(body).toContain('api_version=');
    expect(header(seen[0] as Seen, 'idempotency-key')).toBe('weir-endpoint-stc_1');
  });

  it('treats an endpoint that is already gone as deleted', async () => {
    const { fetch } = fake(() => ({ status: 404, body: { error: { code: 'resource_missing' } } }));
    await expect(deleteStripeWebhookEndpoint(KEY, 'we_1', { fetch })).resolves.toBeUndefined();
  });
});

describe('Stripe actions', () => {
  const ctx = { idempotencyKey: 'run_01abc:node_1:1' };

  it('derives the same ref for every attempt of a flow step, and different refs per action', () => {
    expect(stripeCallRef('run_01abc:node_1:1', 'refund_payment')).toBe(
      stripeCallRef('run_01abc:node_1:2', 'refund_payment'),
    );
    expect(stripeCallRef('run_01abc:node_1:1', 'refund_payment')).not.toBe(
      stripeCallRef('run_01abc:node_1:1', 'create_invoice'),
    );
    expect(stripeCallRef('turn:turn_1:stripe.refund_payment', 'refund_payment')).toHaveLength(48);
  });

  it('creates a payment link through a price, with idempotency keys and the booking reference', async () => {
    const seen: { url: string; init: RequestInit }[] = [];
    const fetch: FetchLike = async (url, init) => {
      seen.push({ url, init });
      const body = url.endsWith('/v1/prices')
        ? { id: 'price_1' }
        : { id: 'plink_1', url: 'https://buy.stripe.com/test_1' };
      return new Response(JSON.stringify(body), { status: 200 });
    };
    const result = await runStripeAction(
      KEY,
      'create_payment_link',
      { amount: 12500, description: 'Deposit for 412', bookingReference: 'BK-1' },
      ctx,
      { fetch },
    );
    expect(result).toEqual({
      id: 'plink_1',
      url: 'https://buy.stripe.com/test_1',
      amount: 12500,
      currency: 'gbp',
    });
    const ref = stripeCallRef(ctx.idempotencyKey, 'create_payment_link');
    const keys = seen.map((s) => (s.init.headers as Record<string, string>)['idempotency-key']);
    expect(keys).toEqual([`weir-${ref}-price`, `weir-${ref}-link`]);
    const price = decodeURIComponent(String(seen[0]?.init.body));
    expect(price).toContain('unit_amount=12500');
    expect(price).toContain('metadata[booking_reference]=BK-1');
    expect(decodeURIComponent(String(seen[1]?.init.body))).toContain(
      'line_items[0][price]=price_1',
    );
  });

  it('refuses invalid arguments before calling Stripe', async () => {
    const fetch: FetchLike = async () => {
      throw new Error('should not be called');
    };
    const cases: [Parameters<typeof runStripeAction>[1], Record<string, unknown>, string][] = [
      ['create_payment_link', { amount: 12.5, description: 'x' }, 'amount'],
      ['create_payment_link', { amount: 0, description: 'x' }, 'amount'],
      ['create_payment_link', { amount: 100, currency: 'pounds', description: 'x' }, 'currency'],
      ['create_payment_link', { amount: 100 }, 'description'],
      [
        'create_payment_link',
        { amount: 100, description: 'x', metadata: { weir_ref: 'a' } },
        'metadata',
      ],
      ['refund_payment', { payment: 'in_1' }, 'payment'],
      ['refund_payment', { payment: 'pi_1', reason: 'because' }, 'reason'],
      ['get_payment', { payment: 'cus_1' }, 'payment'],
      ['find_customer', { customer: 'not an email' }, 'customer'],
      [
        'create_invoice',
        { customerEmail: 'a@b.c', amount: 1, description: 'x', daysUntilDue: 400 },
        'daysUntilDue',
      ],
    ];
    for (const [action, args, field] of cases) {
      const error = await runStripeAction(KEY, action, args, ctx, { fetch }).catch(
        (e: unknown) => e,
      );
      expect(error, `${action} ${field}`).toBeInstanceOf(StripeError);
      expect((error as StripeError).code).toBe('invalid_argument');
      expect((error as StripeError).message).toContain(field);
    }
  });

  it('refunds a payment intent once, and says when it is already refunded', async () => {
    let calls = 0;
    const fetch: FetchLike = async (_url, init) => {
      calls += 1;
      expect(decodeURIComponent(String(init.body))).toContain('payment_intent=pi_1');
      return calls === 1
        ? new Response(
            JSON.stringify({ id: 're_1', status: 'succeeded', amount: 500, currency: 'gbp' }),
          )
        : new Response(JSON.stringify({ error: { code: 'charge_already_refunded' } }), {
            status: 400,
          });
    };
    expect(
      await runStripeAction(KEY, 'refund_payment', { payment: 'pi_1', amount: 500 }, ctx, {
        fetch,
      }),
    ).toMatchObject({ id: 're_1', status: 'succeeded', amount: 500 });
    const error = await runStripeAction(KEY, 'refund_payment', { payment: 'pi_1' }, ctx, {
      fetch,
    }).catch((e: unknown) => e);
    expect((error as StripeError).code).toBe('already_refunded');
  });

  it('names the permissions an action needs when the key lacks one', async () => {
    const fetch: FetchLike = async () =>
      new Response(JSON.stringify({ error: { type: 'invalid_request_error' } }), { status: 403 });
    const error = await runStripeAction(KEY, 'refund_payment', { payment: 'pi_1' }, ctx, {
      fetch,
    }).catch((e: unknown) => e);
    expect((error as StripeError).code).toBe('permission');
    expect((error as StripeError).message).toContain('Refunds: Write');
  });

  it('reports an idempotency conflict and a timeout that may have applied', async () => {
    const conflict: FetchLike = async () =>
      new Response(JSON.stringify({ error: { type: 'idempotency_error' } }), { status: 400 });
    const error = await runStripeAction(KEY, 'refund_payment', { payment: 'pi_1' }, ctx, {
      fetch: conflict,
    }).catch((e: unknown) => e);
    expect((error as StripeError).code).toBe('idempotency');
    const down: FetchLike = async () => {
      throw new TypeError('fetch failed');
    };
    const failed = (await runStripeAction(KEY, 'refund_payment', { payment: 'pi_1' }, ctx, {
      fetch: down,
    }).catch((e: unknown) => e)) as StripeError;
    expect(failed.code).toBe('unavailable');
    expect(failed.maybeApplied).toBe(true);
    expect(failed.retryable).toBe(true);
  });

  it('creates and sends an invoice for a new customer', async () => {
    const paths: string[] = [];
    const fetch: FetchLike = async (url) => {
      const path = new URL(url).pathname;
      paths.push(`${path}${new URL(url).search ? '?' : ''}`);
      const body: Record<string, unknown> =
        path === '/v1/customers' && url.includes('?')
          ? { data: [] }
          : path === '/v1/customers'
            ? { id: 'cus_9' }
            : path === '/v1/invoices'
              ? { id: 'in_9' }
              : path.endsWith('/send')
                ? {
                    id: 'in_9',
                    status: 'open',
                    number: 'A-1',
                    hosted_invoice_url: 'https://invoice.stripe.com/i/9',
                    amount_due: 5000,
                    currency: 'gbp',
                  }
                : {};
      return new Response(JSON.stringify(body));
    };
    const result = await runStripeAction(
      KEY,
      'create_invoice',
      { customerEmail: 'guest@example.com', amount: 5000, description: 'Late check-out' },
      ctx,
      { fetch },
    );
    expect(paths).toEqual([
      '/v1/customers?',
      '/v1/customers',
      '/v1/invoices',
      '/v1/invoiceitems',
      '/v1/invoices/in_9/finalize',
      '/v1/invoices/in_9/send',
    ]);
    expect(result).toEqual({
      id: 'in_9',
      number: 'A-1',
      status: 'open',
      url: 'https://invoice.stripe.com/i/9',
      customerId: 'cus_9',
      amountDue: 5000,
      currency: 'gbp',
      sent: true,
    });
  });

  it('finds a customer by email and returns found false for none', async () => {
    const fetch: FetchLike = async (url) =>
      new Response(
        JSON.stringify(
          url.includes('none%40')
            ? { data: [] }
            : { data: [{ id: 'cus_1', email: 'a@example.com', name: 'A', created: T }] },
        ),
      );
    expect(
      await runStripeAction(KEY, 'find_customer', { customer: 'a@example.com' }, ctx, { fetch }),
    ).toEqual({
      found: true,
      id: 'cus_1',
      email: 'a@example.com',
      name: 'A',
      created: NOW.toISOString(),
    });
    expect(
      await runStripeAction(KEY, 'find_customer', { customer: 'none@example.com' }, ctx, { fetch }),
    ).toEqual({ found: false });
  });
});
