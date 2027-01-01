// mcp step argument typing and the retry of a 409 (T7.10, ADR 0007).

import { McpError, type McpToolAnnotations } from '@weir/mcp-client';
import { STEP_CONFLICT_COPY } from '@weir/schemas';
import { describe, expect, it } from 'vitest';
import type { ConnectorTools } from '../connectors/mcp-tools';
import { NO_TOOL_POLICY } from '../connectors/tool-types';
import { STEP_IDS, stepContext, stepDeps, stepNode } from '../test/step-fixtures';
import { createMcpHandler, typedArguments } from './mcp';

const schema = {
  type: 'object',
  properties: {
    from: { type: 'string' },
    guests: { type: 'integer' },
    pets: { type: 'boolean' },
    note: { type: 'string' },
    statuses: { type: 'array', items: { type: 'string' } },
    guest: { type: 'object' },
  },
  required: ['from'],
};

describe('typedArguments', () => {
  it('types numbers and yes/no from text and drops empty optional arguments', () => {
    expect(
      typedArguments({ from: '2026-12-10', guests: ' 2 ', pets: 'true', note: '' }, schema),
    ).toEqual({ from: '2026-12-10', guests: 2, pets: true });
  });

  it('keeps an empty required argument and text that is not a number', () => {
    expect(typedArguments({ from: '', guests: 'two' }, schema)).toEqual({
      from: '',
      guests: 'two',
    });
  });

  it('parses JSON lists and objects where the schema asks for them (D-221)', () => {
    expect(
      typedArguments(
        { from: 'x', statuses: ' ["open", "closed"] ', guest: '{"name":"Sam"}', note: '[1]' },
        schema,
      ),
    ).toEqual({
      from: 'x',
      statuses: ['open', 'closed'],
      guest: { name: 'Sam' },
      note: '[1]',
    });
    // Not JSON of the right kind: left as text, for the gateway to refuse with the field's name.
    expect(typedArguments({ from: 'x', statuses: 'open', guest: '[1]' }, schema)).toEqual({
      from: 'x',
      statuses: 'open',
      guest: '[1]',
    });
  });
});

describe('mcp step failures (ADR 0007)', () => {
  const run = (error: McpError, annotations: McpToolAnnotations, earlierMaybeApplied: boolean) => {
    const tools: ConnectorTools = {
      resolve: async () => ({
        kind: 'stripe',
        connectionId: 'stc_1',
        connectionName: 'Stripe UK',
        tool: 'refund_payment',
        action: 'refund_payment',
        contractName: 'stripe.refund_payment',
        annotations,
        requireApproval: false,
        needsApproval: false,
        policy: NO_TOOL_POLICY,
        orgId: STEP_IDS.org,
        workspaceId: STEP_IDS.ws,
        keyEnc: 'sealed',
      }),
      call: async () => {
        throw error;
      },
    };
    return createMcpHandler({ tools }).run(
      stepNode('mcp', { contract: 'stripe.refund_payment', args: {} }),
      stepContext(),
      { ...stepDeps(), earlierMaybeApplied },
    );
  };
  const conflict = new McpError('tool_error', 'Stripe refused the request.', {
    retryable: false,
    status: 409,
  });

  it('retries a 409 only after an attempt that may have reached the service', async () => {
    const repeatSafe = { idempotentHint: true };
    expect(await run(conflict, repeatSafe, true)).toMatchObject({
      kind: 'failed',
      error: STEP_CONFLICT_COPY,
      retryable: true,
    });
    const final = { kind: 'failed', error: 'Stripe refused the request.', retryable: false };
    expect(await run(conflict, repeatSafe, false)).toMatchObject(final);
    // A tool that is not safe to repeat is not called again.
    expect(await run(conflict, { idempotentHint: false }, true)).toMatchObject(final);
  });

  it('tells the advancer when a call may have reached the service', async () => {
    const lost = new McpError('timeout', 'No answer.', { retryable: true, maybeApplied: true });
    expect(await run(lost, { idempotentHint: true }, false)).toMatchObject({
      kind: 'failed',
      retryable: true,
      maybeApplied: true,
    });
  });
});
