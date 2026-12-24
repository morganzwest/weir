import { ValidationFailed } from '@weir/schemas';
import { describe, expect, it } from 'vitest';
import { resolveIdempotencyKey } from './idempotency-key';
import { EVT } from './test-helpers';
import type { IdempotencyBasis } from './types';

const WHK = 'whk_01h455vb4pex5vsknk084sn02q';
const AGENT = 'ag_01h455vb4pex5vsknk084sn02q';
const RUN = 'run_01h455vb4pex5vsknk084sn02q';
const FLOW = 'flw_01h455vb4pex5vsknk084sn02q';
const DIGEST = 'a'.repeat(64);

const key = (
  kind: string,
  options: { id?: string; explicitKey?: string; basis?: IdempotencyBasis; replay?: boolean } = {},
) =>
  resolveIdempotencyKey({
    source: { kind: kind as never, label: 'x', ...(options.id ? { id: options.id } : {}) },
    explicitKey: options.explicitKey,
    basis: options.basis,
    replay: options.replay ?? false,
  });

describe('idempotency key resolution (D-06)', () => {
  it('derives nothing for console, API and MCP events', () => {
    expect(key('human')).toBeNull();
    expect(key('api')).toBeNull();
    expect(key('mcp')).toBeNull();
  });

  it('stores an explicit key as sent, ahead of any derived key', () => {
    expect(key('api', { explicitKey: 'AA-24811:early' })).toBe('AA-24811:early');
    expect(
      key('webhook', {
        id: WHK,
        explicitKey: 'k1',
        basis: { kind: 'webhook', bodySha256: DIGEST },
      }),
    ).toBe('k1');
  });

  it('derives the D-06 key for each source kind', () => {
    expect(key('webhook', { id: WHK, basis: { kind: 'webhook', bodySha256: DIGEST } })).toBe(
      `drv:webhook:${WHK}:${DIGEST}`,
    );
    expect(
      key('channel', {
        id: WHK,
        basis: { kind: 'channel', conversationId: 'c1', clientMessageId: 'm1' },
      }),
    ).toBe(`drv:channel:${WHK}:c1:m1`);
    expect(key('channel', { basis: { kind: 'channel', conversationId: 'c1' } })).toBeNull();
    expect(key('channel')).toBeNull();
    expect(
      key('agent', {
        id: AGENT,
        basis: { kind: 'agent', triggerEventId: EVT, contractName: 'guest.checkin.early_request' },
      }),
    ).toBe(`drv:agent:${AGENT}:${EVT}:guest.checkin.early_request`);
    // D-267: the second call of the same contract in one turn is its own event.
    expect(
      key('agent', {
        id: AGENT,
        basis: {
          kind: 'agent',
          triggerEventId: EVT,
          contractName: 'pms.get_availability',
          call: 1,
        },
      }),
    ).toBe(`drv:agent:${AGENT}:${EVT}:pms.get_availability`);
    expect(
      key('agent', {
        id: AGENT,
        basis: {
          kind: 'agent',
          triggerEventId: EVT,
          contractName: 'pms.get_availability',
          call: 2,
        },
      }),
    ).toBe(`drv:agent:${AGENT}:${EVT}:pms.get_availability:2`);
    expect(
      key('flow', { id: FLOW, basis: { kind: 'emit', runId: RUN, nodeId: 'n8', attempt: 2 } }),
    ).toBe(`drv:emit:${RUN}:n8:2`);
    // D-244: a Run flow call, and one item of a For each.
    expect(
      key('flow', { id: FLOW, basis: { kind: 'call', runId: RUN, nodeId: 'n3', attempt: 1 } }),
    ).toBe(`drv:call:${RUN}:n3:1`);
    expect(
      key('flow', {
        id: FLOW,
        basis: { kind: 'call', runId: RUN, nodeId: 'n3', attempt: 2, item: 7 },
      }),
    ).toBe(`drv:call:${RUN}:n3:2:7`);
    expect(
      key('schedule', {
        basis: { kind: 'schedule', flowId: FLOW, scheduledFor: '2026-12-05T10:15:42.123Z' },
      }),
    ).toBe(`drv:schedule:${FLOW}:2026-12-05T10:15Z`);
  });

  it('carries no key on replays (FR-25)', () => {
    expect(key('human', { explicitKey: 'k1', replay: true })).toBeNull();
  });

  it('refuses a basis that does not fit the source, or a missing required one', () => {
    expect(() => key('api', { basis: { kind: 'webhook', bodySha256: DIGEST } })).toThrow(
      ValidationFailed,
    );
    expect(() => key('flow', { id: FLOW })).toThrow(ValidationFailed);
    expect(() =>
      key('agent', { id: AGENT, basis: { kind: 'call', runId: RUN, nodeId: 'n3', attempt: 1 } }),
    ).toThrow(ValidationFailed);
    expect(() => key('webhook', { basis: { kind: 'webhook', bodySha256: DIGEST } })).toThrow(
      ValidationFailed,
    );
    expect(() =>
      key('channel', { basis: { kind: 'channel', conversationId: 'c1', clientMessageId: 'm1' } }),
    ).toThrow(ValidationFailed);
  });
});
