import { describe, expect, it } from 'vitest';
import {
  Conflict,
  Forbidden,
  GatewayBlocked,
  isWeirError,
  NotFound,
  ProviderError,
  RateLimited,
  SandboxError,
  Unauthorized,
  ValidationFailed,
  WeirError,
} from './errors';
import { problemDetailsSchema } from './problem-details';

describe('WeirError subclasses', () => {
  it.each([
    [new Unauthorized('The API key is not valid.'), 'unauthorized', 401, 'Unauthorized'],
    [new NotFound('Run not found.'), 'not_found', 404, 'Not found'],
    [new Forbidden('You cannot publish flows.'), 'forbidden', 403, 'Forbidden'],
    [new Conflict('A contract with this name exists.'), 'conflict', 409, 'Conflict'],
    [new ValidationFailed('Check the payload.'), 'validation_failed', 422, 'Validation failed'],
    [new GatewayBlocked('Blocked.', []), 'gateway_blocked', 422, 'Event blocked'],
    [new RateLimited('Slow down.', [], 3), 'rate_limited', 429, 'Too many requests'],
    [new ProviderError('Anthropic timed out.'), 'provider_error', 502, 'Model provider error'],
    [new SandboxError('The code step timed out.'), 'sandbox_error', 500, 'Code step failed'],
  ] as const)('maps %o to code %s and status %i', (error, code, status, title) => {
    expect(error).toBeInstanceOf(WeirError);
    expect(error).toBeInstanceOf(Error);
    expect(isWeirError(error)).toBe(true);
    expect(error.code).toBe(code);
    expect(error.httpStatus).toBe(status);
    expect(error.name).toBe(error.constructor.name);
    const body = error.toProblemDetails();
    expect(problemDetailsSchema.parse(body)).toEqual(body);
    expect(body).toMatchObject({
      type: `urn:weir:problem:${code}`,
      title,
      status,
      code,
      detail: error.detail,
    });
  });

  it('keeps the cause for server-side logs without exposing it in problem details', () => {
    const cause = new Error('connect ECONNREFUSED 10.0.0.1:443');
    const error = new ProviderError('The model provider did not respond. Try again.', { cause });
    expect(error.cause).toBe(cause);
    expect(JSON.stringify(error.toProblemDetails())).not.toContain('ECONNREFUSED');
  });

  it('adds checks to gateway blocks', () => {
    const checks = [
      { k: 'auth', ok: true, d: 'API key accepted' },
      { k: 'hop', ok: false, d: 'Hop limit 8 reached' },
      { k: 'idempotency', ok: null, d: 'Skipped' },
    ];
    expect(new GatewayBlocked('Hop limit reached.', checks).toProblemDetails().checks).toEqual(
      checks,
    );
  });

  it('gives a rate-limited block its checks, event and whole seconds to wait (D-131)', () => {
    const checks = [{ k: 'Rate limit', ok: false, d: 'No capacity left' }];
    const body = new RateLimited('Rate limit reached.', checks, 2.2, {
      eventId: 'evt_4',
    }).toProblemDetails();
    expect(problemDetailsSchema.parse(body)).toEqual(body);
    expect(body).toMatchObject({ status: 429, checks, eventId: 'evt_4', retryAfter: 3 });
    expect(new RateLimited('Rate limit reached.', checks, 0.01).retryAfter).toBe(1);
  });

  it('names the stored blocked event and the duplicated one when given (D-87)', () => {
    const checks = [{ k: 'Idempotency', ok: false, d: 'Duplicate of evt_1' }];
    const plain = new GatewayBlocked('Duplicate.', checks).toProblemDetails();
    expect(plain).not.toHaveProperty('eventId');
    expect(plain).not.toHaveProperty('duplicateOf');
    const body = new GatewayBlocked('Duplicate.', checks, {
      eventId: 'evt_2',
      duplicateOf: 'evt_1',
    }).toProblemDetails();
    expect(problemDetailsSchema.parse(body)).toEqual(body);
    expect(body).toMatchObject({ eventId: 'evt_2', duplicateOf: 'evt_1' });
    expect(
      new GatewayBlocked('Blocked.', checks, {
        eventId: 'evt_3',
        duplicateOf: null,
      }).toProblemDetails(),
    ).not.toHaveProperty('duplicateOf');
  });

  it('adds field issues to validation failures only when there are some', () => {
    expect(new ValidationFailed('Check the payload.').toProblemDetails()).not.toHaveProperty(
      'errors',
    );
    const issues = [{ path: 'data.room', message: 'Expected a string' }];
    expect(new ValidationFailed('Check the payload.', issues).toProblemDetails().errors).toEqual(
      issues,
    );
  });

  it('is not fooled by plain errors', () => {
    expect(isWeirError(new Error('boom'))).toBe(false);
    expect(isWeirError({ code: 'not_found', httpStatus: 404 })).toBe(false);
  });
});
