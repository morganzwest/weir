import { McpError, type McpErrorCode } from '@weir/mcp-client';
import { describe, expect, it } from 'vitest';
import { ConnectorToolError } from '../connectors/mcp-tools';
import { mayHaveApplied } from './may-have-applied';

const failed = (code: McpErrorCode, maybeApplied: boolean) =>
  new McpError(code, 'The call failed.', { retryable: false, maybeApplied });
const callLimit = new ConnectorToolError('Call limit reached.', {
  retryable: false,
  code: 'call_limit',
});
const READS = { readOnlyHint: true };
const IDEMPOTENT = { readOnlyHint: false, idempotentHint: true };

describe('mayHaveApplied (ADR 0008)', () => {
  it.each([
    ['a timeout after sending', failed('timeout', true), true],
    ['a 5xx', failed('http_status', true), true],
    ['an internal error of the server', failed('rpc_error', true), true],
    ['an error the tool reported', failed('tool_error', true), false],
    ['a request the server refused', failed('rpc_error', false), false],
    ['a refused login', failed('auth', false), false],
    ['the call limit', callLimit, false],
  ])('first call, %s', (_name, error, expected) => {
    expect(mayHaveApplied(error, IDEMPOTENT, false)).toBe(expected);
    expect(mayHaveApplied(error, undefined, false)).toBe(expected);
  });

  it.each([
    ['an error the tool reported, such as "already exists"', failed('tool_error', true)],
    ['an internal error of the server', failed('rpc_error', true)],
    ['a request the server refused', failed('rpc_error', false)],
    ['a refused login', failed('auth', false)],
    ['the call limit', callLimit],
  ])('repeated call, %s: the first call may have gone through', (_name, error) => {
    expect(mayHaveApplied(error, IDEMPOTENT, true)).toBe(true);
  });

  it('is never so for a tool that only reads', () => {
    for (const error of [failed('timeout', true), failed('tool_error', true), callLimit]) {
      expect(mayHaveApplied(error, READS, false)).toBe(false);
      expect(mayHaveApplied(error, READS, true)).toBe(false);
    }
  });
});
