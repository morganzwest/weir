import { WeirApiError, WeirSdkError } from '@weirlabs/sdk';
import { describe, expect, it } from 'vitest';
import { CliError, EXIT, exitForStatus, toCliError } from './errors';

const apiError = (status: number, extra: Record<string, unknown> = {}) =>
  new WeirApiError({ type: 'about:blank', title: 'T', status, detail: 'Detail.', ...extra });

describe('exit codes', () => {
  it.each([
    [401, EXIT.notSignedIn],
    [403, EXIT.notAllowed],
    [404, EXIT.notFound],
    [409, EXIT.differences],
    [400, EXIT.invalid],
    [422, EXIT.invalid],
    [429, EXIT.unavailable],
    [503, EXIT.unavailable],
    [418, EXIT.unexpected],
  ])('HTTP %i → %i', (status, code) => {
    expect(exitForStatus(status)).toBe(code);
    expect(toCliError(apiError(status)).exitCode).toBe(code);
  });

  it('lists failed gateway checks and keeps the trace ID', () => {
    const error = toCliError(
      apiError(422, {
        traceId: 'abc',
        checks: [
          { k: 'schema', ok: false, d: 'data.reservationId is required' },
          { k: 'auth', ok: true },
        ],
      }),
    );
    expect(error.details).toEqual(['schema: data.reservationId is required']);
    expect(error.traceId).toBe('abc');
  });

  it('tells a signed-out person to sign in', () => {
    expect(toCliError(apiError(401)).message).toMatch(/weir login/);
  });

  it('maps SDK timeouts to 9 and other SDK errors to 6', () => {
    expect(toCliError(new WeirSdkError('Run run_1 did not finish in time.')).exitCode).toBe(
      EXIT.timedOut,
    );
    expect(toCliError(new WeirSdkError('Flow has no trigger.')).exitCode).toBe(EXIT.invalid);
  });

  it('maps network failures to 10 with the host', () => {
    const error = toCliError(new TypeError('fetch failed'), { host: 'https://api.example.test' });
    expect(error.exitCode).toBe(EXIT.unavailable);
    expect(error.message).toMatch(/api\.example\.test/);
  });

  it('keeps CliErrors and treats anything else as unexpected', () => {
    const own = new CliError(EXIT.notFound, 'x');
    expect(toCliError(own)).toBe(own);
    expect(toCliError(new Error('boom')).exitCode).toBe(EXIT.unexpected);
  });
});
