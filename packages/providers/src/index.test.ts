import { describe, expect, it } from 'vitest';
import { packageName } from './index';

describe('@weir/providers', () => {
  it('exposes its package name', () => {
    expect(packageName).toBe('@weir/providers');
  });
});
