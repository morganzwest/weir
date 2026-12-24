// Stripe actions as connector tools (D-350): the call opens the sealed key, sends Stripe the
// idempotency key without the attempt, and turns Stripe's failures into fixed McpError copy.

import { randomBytes } from 'node:crypto';
import type { OrgId, WorkspaceId } from '@weir/db';
import type { FetchLike } from '@weir/integrations';
import { McpError } from '@weir/mcp-client';
import { STRIPE_ACTION_COPY, stripeKeyPurpose } from '@weir/schemas';
import { createVault, localKekProvider } from '@weir/vault';
import { describe, expect, it } from 'vitest';
import { storedStripeActions } from './stripe-actions';
import { NO_TOOL_POLICY, type ResolvedStripeAction } from './tool-types';

const vault = createVault(localKekProvider(Uint8Array.from(randomBytes(32))));
const KEY = 'rk_test_51Weir0000000000000000000000000abcd';
const ORG = 'org_01kbqz3t5ee8j9w0r5w1y2z3a4' as OrgId;
const CONNECTION = 'stc_01kbqz3t5ee8j9w0r5w1y2z3a4';

async function tool(action: ResolvedStripeAction['action']): Promise<ResolvedStripeAction> {
  return {
    kind: 'stripe',
    connectionId: CONNECTION,
    connectionName: 'Stripe UK',
    tool: action,
    action,
    contractName: `stripe.${action}`,
    annotations: {
      readOnlyHint: false,
      destructiveHint: false,
      idempotentHint: true,
      openWorldHint: true,
    },
    requireApproval: false,
    needsApproval: false,
    policy: NO_TOOL_POLICY,
    orgId: ORG,
    workspaceId: 'ws_01kbqz3t5ee8j9w0r5w1y2z3a4' as WorkspaceId,
    keyEnc: await vault.encrypt({ orgId: ORG, purpose: stripeKeyPurpose(CONNECTION) }, KEY),
  };
}

function fakeStripe(answer: (path: string) => Response) {
  const calls: { path: string; key: string | null; auth: string | null }[] = [];
  const fetch: FetchLike = async (input, init) => {
    const url = new URL(input);
    const headers = new Headers(init.headers);
    calls.push({
      path: url.pathname,
      key: headers.get('idempotency-key'),
      auth: headers.get('authorization'),
    });
    return answer(url.pathname);
  };
  return { fetch, calls };
}

const json = (status: number, body: unknown) =>
  new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });

const options = (attempt: number) => ({
  idempotencyKey: `run_1:node_1:${attempt}`,
  signal: new AbortController().signal,
  now: () => 0,
});

describe('storedStripeActions().call (D-350)', () => {
  it('opens the key and repeats a create with the same idempotency key on a retry', async () => {
    const stripe = fakeStripe((path) =>
      path === '/v1/prices'
        ? json(200, { id: 'price_1' })
        : json(200, { id: 'plink_1', url: 'https://buy.stripe.com/test_1' }),
    );
    const actions = storedStripeActions({ vault, fetch: stripe.fetch });
    const args = { amount: 12500, description: 'Deposit for HH-24811' };
    const first = await actions.call(await tool('create_payment_link'), args, options(1));
    expect(first).toMatchObject({ id: 'plink_1', url: 'https://buy.stripe.com/test_1' });
    await actions.call(await tool('create_payment_link'), args, options(2));
    expect(stripe.calls.every((c) => c.auth === `Bearer ${KEY}`)).toBe(true);
    const links = stripe.calls.filter((c) => c.path === '/v1/payment_links');
    expect(links).toHaveLength(2);
    expect(links[0]?.key).toBeTruthy();
    expect(links[1]?.key).toBe(links[0]?.key);
    expect(links[0]?.key).not.toContain('run_1');
  });

  it('turns a missing permission into fixed copy naming what the action needs', async () => {
    const stripe = fakeStripe(() =>
      json(403, {
        error: { type: 'invalid_request_error', message: 'rk_test_… does not have refunds' },
      }),
    );
    const actions = storedStripeActions({ vault, fetch: stripe.fetch });
    const error = await actions
      .call(await tool('refund_payment'), { payment: 'pi_1' }, options(1))
      .catch((e: unknown) => e);
    expect(error).toBeInstanceOf(McpError);
    expect((error as McpError).code).toBe('auth');
    expect((error as McpError).message).toBe(
      STRIPE_ACTION_COPY.permissionMissing(['Refunds: Write']),
    );
    expect((error as McpError).message).not.toContain('rk_test');
  });

  it('marks rate limits and outages as retryable, and refused values as not', async () => {
    const limited = storedStripeActions({
      vault,
      fetch: fakeStripe(() => json(429, { error: { type: 'invalid_request_error' } })).fetch,
    });
    const rate = await limited
      .call(await tool('find_customer'), { customer: 'cus_1' }, options(1))
      .catch((e: unknown) => e as McpError);
    expect(rate).toMatchObject({ retryable: true });

    const refused = storedStripeActions({
      vault,
      fetch: fakeStripe(() =>
        json(400, { error: { type: 'invalid_request_error', code: 'parameter_invalid_integer' } }),
      ).fetch,
    });
    const bad = await refused
      .call(await tool('create_payment_link'), { amount: 100, description: 'x' }, options(1))
      .catch((e: unknown) => e as McpError);
    expect(bad).toMatchObject({ code: 'tool_error', retryable: false });
  });

  it('says the key cannot be opened when it was sealed for another connection', async () => {
    const actions = storedStripeActions({ vault, fetch: fakeStripe(() => json(200, {})).fetch });
    const broken = {
      ...(await tool('find_customer')),
      keyEnc: await vault.encrypt({ orgId: ORG, purpose: stripeKeyPurpose('stc_other') }, KEY),
    };
    const error = await actions
      .call(broken, { customer: 'cus_1' }, options(1))
      .catch((e: unknown) => e as McpError);
    expect(error).toBeInstanceOf(McpError);
    expect(error.message).toBe(STRIPE_ACTION_COPY.unreadable('Stripe UK'));
  });
});
