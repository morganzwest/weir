import { GATEWAY_CHECK_NAMES } from '@weir/schemas';
import { describe, expect, it } from 'vitest';
import { GATEWAY_CHECKS } from './index';

describe('GATEWAY_CHECKS', () => {
  it('runs the eight checks in FR-22 order', () => {
    expect(GATEWAY_CHECKS.map(([name]) => name)).toEqual([...GATEWAY_CHECK_NAMES]);
  });
});
