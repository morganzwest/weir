import { describe, expect, it } from 'vitest';
import { packageName } from './index';

describe('@weir/auth', () => {
  it('exposes its package name', () => {
    expect(packageName).toBe('@weir/auth');
  });
});
