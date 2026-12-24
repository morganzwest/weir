import { afterEach, describe, expect, it, vi } from 'vitest';
import { deferExitUntilFlushed, type ExitingProcess } from './exit-after-flush';

function fakeProcess() {
  const exit = vi.fn();
  const proc = { exit: exit as unknown as ExitingProcess['exit'] };
  return { proc, exit };
}

afterEach(() => vi.useRealTimers());

describe('deferExitUntilFlushed', () => {
  it('exits with the requested code only after the flush settles', async () => {
    const { proc, exit } = fakeProcess();
    let finishFlush: () => void = () => {};
    const flush = vi.fn(() => new Promise<void>((resolve) => (finishFlush = resolve)));
    deferExitUntilFlushed(proc, { flush, timeoutMs: 5_000 });

    proc.exit(143);
    await Promise.resolve();
    expect(flush).toHaveBeenCalledOnce();
    expect(exit).not.toHaveBeenCalled();

    finishFlush();
    await vi.waitFor(() => expect(exit).toHaveBeenCalledWith(143));
    expect(exit).toHaveBeenCalledOnce();
  });

  it('still exits when the flush fails', async () => {
    const { proc, exit } = fakeProcess();
    deferExitUntilFlushed(proc, {
      flush: () => Promise.reject(new Error('collector unreachable')),
      timeoutMs: 5_000,
    });
    proc.exit(130);
    await vi.waitFor(() => expect(exit).toHaveBeenCalledWith(130));
  });

  it('exits after the timeout when the flush hangs', async () => {
    vi.useFakeTimers();
    const { proc, exit } = fakeProcess();
    deferExitUntilFlushed(proc, { flush: () => new Promise<void>(() => {}), timeoutMs: 5_000 });
    proc.exit(143);
    await vi.advanceTimersByTimeAsync(4_999);
    expect(exit).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(1);
    expect(exit).toHaveBeenCalledWith(143);
  });

  it('exits at once on a second call while flushing', () => {
    const { proc, exit } = fakeProcess();
    const flush = vi.fn(() => new Promise<void>(() => {}));
    deferExitUntilFlushed(proc, { flush, timeoutMs: 5_000 });
    proc.exit(143);
    proc.exit(130);
    expect(exit).toHaveBeenCalledWith(130);
    expect(flush).toHaveBeenCalledOnce();
  });
});
