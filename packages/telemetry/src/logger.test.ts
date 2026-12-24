import type { DestinationStream } from 'pino';
import { describe, expect, it } from 'vitest';
import { createLogger, resolveLogLevel, traceFields } from './logger';
import { REDACTED } from './redact';
import { withWeirContext } from './weir-context';

function capture(): { stream: DestinationStream; lines: () => Record<string, unknown>[] } {
  const chunks: string[] = [];
  return {
    stream: { write: (chunk: string) => chunks.push(chunk) },
    lines: () => chunks.map((chunk) => JSON.parse(chunk) as Record<string, unknown>),
  };
}

describe('createLogger', () => {
  it('writes JSON with level label, ISO time, service and message', () => {
    const out = capture();
    createLogger({ serviceName: 'api', destination: out.stream }).info('started');
    const [line] = out.lines();
    expect(line).toMatchObject({ level: 'info', service: 'api', msg: 'started' });
    expect(line?.time).toMatch(/^\d{4}-\d{2}-\d{2}T/);
  });

  it('redacts PII and secret keys at any depth in the logged object', () => {
    const out = capture();
    const logger = createLogger({ serviceName: 'api', destination: out.stream });
    logger.info(
      { guest: { email: 'a@b.com', guestName: 'Ada' }, headers: { authorization: 'x' }, nights: 2 },
      'booked',
    );
    expect(out.lines()[0]).toMatchObject({
      guest: { email: REDACTED, guestName: REDACTED },
      headers: { authorization: REDACTED },
      nights: 2,
    });
  });

  it('redacts child logger bindings, including grandchildren', () => {
    const out = capture();
    const logger = createLogger({ serviceName: 'api', destination: out.stream });
    logger.child({ email: 'a@b.com', runId: 'run_1' }).child({ apiKey: 'k' }).info('hi');
    expect(out.lines()[0]).toMatchObject({ email: REDACTED, runId: 'run_1', apiKey: REDACTED });
    expect(JSON.stringify(out.lines()[0])).not.toContain('a@b.com');
  });

  it('serialises errors under err with sensitive fields redacted', () => {
    const out = capture();
    const logger = createLogger({ serviceName: 'api', destination: out.stream });
    logger.error(Object.assign(new Error('provider failed'), { token: 't', status: 502 }));
    expect(out.lines()[0]).toMatchObject({
      level: 'error',
      msg: 'provider failed',
      err: { type: 'Error', message: 'provider failed', token: REDACTED, status: 502 },
    });
  });

  it('uses a configurable redaction list', () => {
    const out = capture();
    const logger = createLogger({
      serviceName: 'api',
      destination: out.stream,
      redact: { keys: ['roomNumber'], suffixes: [] },
    });
    logger.info({ roomNumber: '12', email: 'a@b.com' });
    expect(out.lines()[0]).toMatchObject({ roomNumber: REDACTED, email: 'a@b.com' });
  });

  it('adds the current weir context as weir.* fields', () => {
    const out = capture();
    const logger = createLogger({ serviceName: 'engine', destination: out.stream });
    withWeirContext({ workspaceId: 'ws_1', runId: 'run_1' }, () => logger.info('step'));
    logger.info('outside');
    const [inside, outside] = out.lines();
    expect(inside).toMatchObject({ 'weir.workspace_id': 'ws_1', 'weir.run_id': 'run_1' });
    expect(outside).not.toHaveProperty('weir.run_id');
  });

  it('omits trace fields outside a span', () => {
    const out = capture();
    createLogger({ serviceName: 'api', destination: out.stream }).info('no span');
    expect(out.lines()[0]).not.toHaveProperty('trace_id');
    expect(traceFields()).toEqual({});
  });

  it('respects the level option', () => {
    const out = capture();
    const logger = createLogger({ serviceName: 'api', destination: out.stream, level: 'warn' });
    logger.info('dropped');
    logger.warn('kept');
    expect(out.lines().map((line) => line.msg)).toEqual(['kept']);
  });
});

describe('resolveLogLevel', () => {
  it('accepts pino levels case-insensitively and defaults to info', () => {
    expect(resolveLogLevel('DEBUG')).toBe('debug');
    expect(resolveLogLevel('trace')).toBe('trace');
    expect(resolveLogLevel(' error ')).toBe('error');
    expect(resolveLogLevel('verbose')).toBe('info');
    expect(resolveLogLevel(undefined)).toBe('info');
  });
});
