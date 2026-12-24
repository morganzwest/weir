import { Writable } from 'node:stream';
import { createLogger } from '@weir/telemetry';
import { describe, expect, it, vi } from 'vitest';
import { createEngine, type QueueBackend } from './engine';

const silentLogger = () =>
  createLogger({
    serviceName: 'engine-test',
    destination: new Writable({ write: (_chunk, _encoding, callback) => callback() }),
  });

function fakeBoss() {
  let onError: ((error: Error) => void) | undefined;
  const boss = {
    start: vi.fn(async (): Promise<unknown> => undefined),
    stop: vi.fn(async () => {}),
    on: vi.fn((_event: 'error', listener: (error: Error) => void): unknown => {
      onError = listener;
      return undefined;
    }),
  } satisfies QueueBackend;
  return { boss, emitError: (error: Error) => onError?.(error) };
}

describe('engine lifecycle', () => {
  it('is unhealthy until pg-boss has started', async () => {
    const { boss } = fakeBoss();
    const engine = createEngine({ boss, logger: silentLogger(), shutdownTimeoutMs: 1_000 });
    expect(engine.isHealthy()).toBe(false);
    await engine.start();
    expect(boss.start).toHaveBeenCalledOnce();
    expect(engine.state).toBe('running');
    expect(engine.isHealthy()).toBe(true);
  });

  it('stops pg-boss gracefully with the shutdown timeout, once', async () => {
    const { boss } = fakeBoss();
    const engine = createEngine({ boss, logger: silentLogger(), shutdownTimeoutMs: 12_000 });
    await engine.start();
    await Promise.all([engine.stop(), engine.stop()]);
    expect(boss.stop).toHaveBeenCalledOnce();
    expect(boss.stop).toHaveBeenCalledWith({ graceful: true, timeout: 12_000, close: true });
    expect(engine.state).toBe('stopped');
    expect(engine.isHealthy()).toBe(false);
  });

  it('reports unhealthy while stopping', async () => {
    const { boss } = fakeBoss();
    let release: () => void = () => {};
    boss.stop.mockImplementation(() => new Promise<void>((resolve) => (release = resolve)));
    const engine = createEngine({ boss, logger: silentLogger(), shutdownTimeoutMs: 1_000 });
    await engine.start();
    const stopped = engine.stop();
    expect(engine.state).toBe('stopping');
    expect(engine.isHealthy()).toBe(false);
    release();
    await stopped;
  });

  it('stays unhealthy when pg-boss fails to start', async () => {
    const { boss } = fakeBoss();
    boss.start.mockRejectedValueOnce(new Error('permission denied for database weir'));
    const engine = createEngine({ boss, logger: silentLogger(), shutdownTimeoutMs: 1_000 });
    await expect(engine.start()).rejects.toThrow('permission denied');
    expect(engine.isHealthy()).toBe(false);
  });

  it('keeps running when pg-boss reports a background error', async () => {
    const { boss, emitError } = fakeBoss();
    const engine = createEngine({ boss, logger: silentLogger(), shutdownTimeoutMs: 1_000 });
    await engine.start();
    emitError(new Error('maintenance failed'));
    expect(engine.isHealthy()).toBe(true);
  });

  it('stays stopped when stop() is called while pg-boss is still starting', async () => {
    const { boss } = fakeBoss();
    let finishStart: () => void = () => {};
    boss.start.mockImplementation(
      () => new Promise((resolve) => (finishStart = () => resolve(undefined))),
    );
    const engine = createEngine({ boss, logger: silentLogger(), shutdownTimeoutMs: 1_000 });
    const started = engine.start();
    expect(engine.state).toBe('starting');
    const stopped = engine.stop();
    expect(engine.state).toBe('stopping');
    // pg-boss is not stopped underneath its own start().
    await Promise.resolve();
    expect(boss.stop).not.toHaveBeenCalled();
    finishStart();
    await Promise.all([started, stopped]);
    expect(boss.stop).toHaveBeenCalledOnce();
    expect(engine.state).toBe('stopped');
    expect(engine.isHealthy()).toBe(false);
  });

  it('still stops when pg-boss fails to start during shutdown', async () => {
    const { boss } = fakeBoss();
    let failStart: () => void = () => {};
    boss.start.mockImplementation(
      () => new Promise((_resolve, reject) => (failStart = () => reject(new Error('closed')))),
    );
    const engine = createEngine({ boss, logger: silentLogger(), shutdownTimeoutMs: 1_000 });
    const started = engine.start();
    const stopped = engine.stop();
    failStart();
    await expect(started).rejects.toThrow('closed');
    await stopped;
    expect(boss.stop).toHaveBeenCalledOnce();
    expect(engine.state).toBe('stopped');
  });
});

describe('engine workers', () => {
  it('registers the workers after pg-boss starts and is healthy only then', async () => {
    const { boss } = fakeBoss();
    const order: string[] = [];
    boss.start.mockImplementation(async () => {
      order.push('start');
    });
    const engine = createEngine({
      boss,
      logger: silentLogger(),
      shutdownTimeoutMs: 1_000,
      registerWorkers: async () => {
        order.push('workers');
        expect(engine.isHealthy()).toBe(false);
      },
    });
    await engine.start();
    expect(order).toEqual(['start', 'workers']);
    expect(engine.isHealthy()).toBe(true);
  });

  it('fails to start when the workers cannot be registered', async () => {
    const { boss } = fakeBoss();
    const engine = createEngine({
      boss,
      logger: silentLogger(),
      shutdownTimeoutMs: 1_000,
      registerWorkers: async () => {
        throw new Error('permission denied for schema pgboss');
      },
    });
    await expect(engine.start()).rejects.toThrow('permission denied');
    expect(engine.isHealthy()).toBe(false);
  });

  it('closes the database only after pg-boss stopped', async () => {
    const { boss } = fakeBoss();
    const order: string[] = [];
    boss.stop.mockImplementation(async () => {
      order.push('boss');
    });
    const engine = createEngine({
      boss,
      logger: silentLogger(),
      shutdownTimeoutMs: 1_000,
      onStopped: async () => {
        order.push('database');
      },
    });
    await engine.start();
    await engine.stop();
    expect(order).toEqual(['boss', 'database']);
  });
});
