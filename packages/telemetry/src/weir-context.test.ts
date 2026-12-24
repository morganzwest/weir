import type { Span } from '@opentelemetry/api';
import { describe, expect, it, vi } from 'vitest';
import {
  getWeirContext,
  setWeirAttributes,
  toWeirAttributes,
  WEIR_ATTRIBUTES,
  withWeirContext,
} from './weir-context';

describe('weir attributes', () => {
  it('uses the attribute names from CONVENTIONS §12', () => {
    expect(Object.values(WEIR_ATTRIBUTES).sort()).toEqual([
      'weir.correlation_id',
      'weir.event_id',
      'weir.org_id',
      'weir.run_id',
      'weir.workspace_id',
    ]);
  });

  it('maps context keys to weir.* attributes', () => {
    expect(
      toWeirAttributes({
        orgId: 'org_1',
        workspaceId: 'ws_1',
        correlationId: 'cor_1',
        runId: 'run_1',
        eventId: 'evt_1',
      }),
    ).toEqual({
      'weir.org_id': 'org_1',
      'weir.workspace_id': 'ws_1',
      'weir.correlation_id': 'cor_1',
      'weir.run_id': 'run_1',
      'weir.event_id': 'evt_1',
    });
  });

  it('drops empty values and keys that are not weir context keys', () => {
    const input = { runId: '', eventId: undefined, workspaceId: 'ws_1', email: 'a@b.com' };
    expect(toWeirAttributes(input)).toEqual({ 'weir.workspace_id': 'ws_1' });
  });

  it('caps attribute values at 256 characters', () => {
    const attrs = toWeirAttributes({ correlationId: 'x'.repeat(1000) });
    expect(attrs['weir.correlation_id']).toHaveLength(256);
  });

  it('sets the mapped attributes on the given span', () => {
    const setAttributes = vi.fn();
    setWeirAttributes({ runId: 'run_1' }, { setAttributes } as unknown as Span);
    expect(setAttributes).toHaveBeenCalledWith({ 'weir.run_id': 'run_1' });
  });

  it('does nothing when there is no active span', () => {
    expect(() => setWeirAttributes({ runId: 'run_1' })).not.toThrow();
  });
});

describe('withWeirContext', () => {
  it('is empty outside a scope', () => {
    expect(getWeirContext()).toEqual({});
  });

  it('merges nested scopes and restores the outer scope afterwards', () => {
    withWeirContext({ orgId: 'org_1', workspaceId: 'ws_1' }, () => {
      withWeirContext({ runId: 'run_1', workspaceId: 'ws_2' }, () => {
        expect(getWeirContext()).toEqual({
          orgId: 'org_1',
          workspaceId: 'ws_2',
          runId: 'run_1',
        });
      });
      expect(getWeirContext()).toEqual({ orgId: 'org_1', workspaceId: 'ws_1' });
    });
    expect(getWeirContext()).toEqual({});
  });

  it('follows async work started inside the scope', async () => {
    const seen = await withWeirContext({ eventId: 'evt_1' }, async () => {
      await new Promise((resolve) => setTimeout(resolve, 1));
      return getWeirContext();
    });
    expect(seen).toEqual({ eventId: 'evt_1' });
  });

  it('returns the value of the callback', () => {
    expect(withWeirContext({ runId: 'run_1' }, () => 42)).toBe(42);
  });
});
