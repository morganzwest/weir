import { describe, expect, it } from 'vitest';
import { packageName } from './index';

describe('@weir/schemas', () => {
  it('exposes its package name', () => {
    expect(packageName).toBe('@weir/schemas');
  });
});
