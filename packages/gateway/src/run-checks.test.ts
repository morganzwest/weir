import { describe, expect, it, vi } from 'vitest';
import { runChecks } from './run-checks';
import { checkContext, EVT } from './test-helpers';
import type { CheckList, GatewayCheck } from './types';

const pass =
  (d: string): GatewayCheck =>
  () => ({ ok: true, d });

const LIMITED = { limit: 5, remaining: 0, resetSeconds: 60, retryAfterSeconds: 12 };

describe('runChecks (FR-22)', () => {
  it('records every check in order when all pass', async () => {
    const list: CheckList = [
      ['Authentication', pass('a')],
      ['Schema', pass('b')],
      ['Idempotency', pass('c')],
    ];
    expect(await runChecks(list, checkContext())).toEqual({
      checks: [
        { k: 'Authentication', ok: true, d: 'a' },
        { k: 'Schema', ok: true, d: 'b' },
        { k: 'Idempotency', ok: true, d: 'c' },
      ],
      blocked: null,
      rateLimit: null,
    });
  });

  it('stops at the first hard failure and records the rest as skipped', async () => {
    const later = vi.fn(pass('never'));
    const list: CheckList = [
      ['Authentication', pass('ok')],
      [
        'Rate limit',
        () => ({ ok: false, d: '5 of 5', reason: 'Rate limit reached', rateLimit: LIMITED }),
      ],
      ['Hop limit', later],
      ['Idempotency', later],
    ];
    const verdict = await runChecks(list, checkContext());
    expect(later).not.toHaveBeenCalled();
    expect(verdict).toEqual({
      checks: [
        { k: 'Authentication', ok: true, d: 'ok' },
        { k: 'Rate limit', ok: false, d: '5 of 5' },
        { k: 'Hop limit', ok: null, d: 'Skipped' },
        { k: 'Idempotency', ok: null, d: 'Skipped' },
      ],
      blocked: { check: 'Rate limit', reason: 'Rate limit reached', duplicateOf: null },
      rateLimit: LIMITED,
    });
  });

  it('carries the original event of a duplicate', async () => {
    const list: CheckList = [
      ['Idempotency', async () => ({ ok: false, d: 'dup', reason: 'Duplicate', duplicateOf: EVT })],
    ];
    expect((await runChecks(list, checkContext())).blocked?.duplicateOf).toBe(EVT);
  });

  it('lets an infrastructure error escape instead of recording a block', async () => {
    const list: CheckList = [
      [
        'Rate limit',
        async () => {
          throw new Error('connection lost');
        },
      ],
    ];
    await expect(runChecks(list, checkContext())).rejects.toThrow('connection lost');
  });
});
