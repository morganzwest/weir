import { ValidationFailed } from '@weir/schemas';
import { describe, expect, it } from 'vitest';
import { parsePublishInput } from './input';
import { USER, WS } from './test-helpers';
import type { PublishInput } from './types';

const input = (patch: Partial<Record<keyof PublishInput, unknown>> = {}): PublishInput =>
  ({
    workspaceId: WS,
    name: 'guest.checkin.requested',
    data: { reservationId: 'AA-1' },
    source: { kind: 'human', id: USER, label: 'Sam' },
    principal: { kind: 'session', userId: USER },
    ...patch,
  }) as PublishInput;

function issues(patch: Partial<Record<keyof PublishInput, unknown>>) {
  try {
    parsePublishInput(input(patch));
  } catch (error) {
    if (error instanceof ValidationFailed) return error.issues;
    throw error;
  }
  throw new Error('Expected ValidationFailed');
}

describe('publish input (D-77, D-79)', () => {
  it('fills defaults', () => {
    expect(parsePublishInput(input({ data: undefined }))).toMatchObject({
      data: {},
      test: false,
      meta: {},
      correlationId: null,
      causationId: null,
    });
  });

  it('refuses names outside FR-21 and unknown fields', () => {
    expect(issues({ name: 'Guest.Checkin' })[0]?.path).toBe('name');
    expect(issues({ hop: 3 } as never)[0]?.message).toMatch(/Unrecognized key/);
  });

  it('refuses data that is not storable JSON, naming the path but not the value', () => {
    expect(issues({ data: { n: Number.NaN } })).toEqual([
      { path: 'data.n', message: 'Value is not valid JSON' },
    ]);
    expect(issues({ data: { note: 'a\u0000b' } })).toEqual([
      { path: 'data.note', message: 'Text must not contain NUL characters' },
    ]);
    expect(issues({ data: [] })[0]?.path).toBe('data');
  });

  it('refuses data over 256 KiB', () => {
    expect(issues({ data: { blob: 'x'.repeat(256 * 1024) } })).toEqual([
      { path: 'data', message: 'Data must be at most 256 KiB' },
    ]);
  });

  it('refuses reserved and malformed idempotency keys', () => {
    expect(issues({ idempotencyKey: 'drv:webhook:x' })[0]?.path).toBe('idempotencyKey');
    expect(issues({ idempotencyKey: '' })[0]?.path).toBe('idempotencyKey');
  });

  it('validates principals and IDs', () => {
    expect(issues({ principal: { kind: 'session', userId: 'nope' } })[0]?.path).toBe(
      'principal.userId',
    );
    expect(issues({ causationId: 'run_01h455vb4pex5vsknk084sn02q' })[0]?.path).toBe('causationId');
    // D-218: a HubSpot connection publishes as itself.
    const hubspot = {
      kind: 'integration',
      integration: 'hubspot',
      connectionId: 'hsc_01h455vb4pex5vsknk084sn02q',
      workspaceId: WS,
    };
    expect(parsePublishInput(input({ principal: hubspot })).principal).toEqual(hubspot);
    expect(
      issues({ principal: { ...hubspot, connectionId: 'conn_01h455vb4pex5vsknk084sn02q' } })[0]
        ?.path,
    ).toBe('principal.connectionId');
    // D-350: a Stripe connection publishes as itself, with its own ID prefix.
    const stripe = {
      kind: 'integration',
      integration: 'stripe',
      connectionId: 'stc_01h455vb4pex5vsknk084sn02q',
      workspaceId: WS,
    };
    expect(parsePublishInput(input({ principal: stripe })).principal).toEqual(stripe);
    expect(issues({ principal: { ...stripe, connectionId: hubspot.connectionId } })).not.toEqual(
      [],
    );
    expect(issues({ principal: { ...stripe, integration: 'paypal' } })).not.toEqual([]);
    // D-265: an MCP client a person authorised through OAuth.
    const oauth = {
      kind: 'oauth',
      grantId: 'ogr_01h455vb4pex5vsknk084sn02q',
      userId: 'usr_01h455vb4pex5vsknk084sn02q',
      workspaceId: WS,
    };
    expect(parsePublishInput(input({ principal: oauth })).principal).toEqual(oauth);
    expect(
      issues({ principal: { ...oauth, grantId: 'key_01h455vb4pex5vsknk084sn02q' } })[0]?.path,
    ).toBe('principal.grantId');
  });
});
