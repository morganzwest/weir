import { describe, expect, it } from 'vitest';
import { singleFlight } from './single-flight';

describe('singleFlight', () => {
  it('shares the pending call, then runs again once it settles', async () => {
    let calls = 0;
    let release: (value: number) => void = () => {};
    const save = singleFlight(() => {
      calls += 1;
      return new Promise<number>((resolve) => {
        release = resolve;
      });
    });
    const first = save();
    const second = save();
    expect(second).toBe(first);
    release(7);
    expect(await second).toBe(7);
    expect(calls).toBe(1);
    const third = save();
    expect(third).not.toBe(first);
    release(8);
    expect(await third).toBe(8);
    expect(calls).toBe(2);
  });

  it('clears after a rejection', async () => {
    let fail = true;
    const run = singleFlight(async () => {
      if (fail) throw new Error('no');
      return 1;
    });
    await expect(run()).rejects.toThrow('no');
    fail = false;
    expect(await run()).toBe(1);
  });
});
