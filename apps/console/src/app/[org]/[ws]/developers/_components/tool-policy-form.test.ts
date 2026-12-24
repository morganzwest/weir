// The Policies sheet's form model (D-228): a saved policy round-trips through the draft, typed
// lock values become the argument's type, and problems the console can see are keyed by the same
// paths the server uses.

import { type McpToolPolicyInput, type McpToolView, mcpToolPolicySchema } from '@weir/schemas';
import { describe, expect, it } from 'vitest';
import {
  argumentsOf,
  cacheLabel,
  draftFrom,
  inputFrom,
  lockValue,
  policySummary,
  tabOf,
} from './tool-policy-form';

const inputSchema = {
  type: 'object',
  properties: {
    from: { type: 'string', description: 'First night' },
    guests: { type: 'integer' },
    building: { type: 'string', enum: ['Shoreditch', 'Hoxton'] },
    pets: { type: 'boolean' },
    statuses: { type: 'array', items: { type: 'string' } },
  },
  required: ['from'],
};

function toolWith(policy: McpToolPolicyInput, unreadable = false): McpToolView {
  return {
    connectionId: 'mcp_01jfz8m7x0000000000000000a',
    name: 'get_availability',
    title: 'Get availability',
    description: '',
    inputSchema,
    outputSchema: null,
    annotations: { readOnlyHint: true },
    available: true,
    enabled: true,
    contractName: 'pms.get_availability',
    contractId: 'ctr_01jfz8m7x0000000000000000a',
    suggestedRisk: 'low',
    riskOverride: null,
    risk: 'low',
    requireApproval: false,
    problem: null,
    policy: mcpToolPolicySchema.parse(policy),
    policyUnreadable: unreadable,
  };
}

const args = argumentsOf(inputSchema);
const argOf = (name: string) => {
  const arg = args.find((a) => a.name === name);
  if (!arg) throw new Error(name);
  return arg;
};

describe('tool policy form (D-228)', () => {
  it('round-trips a saved policy through the draft', () => {
    const saved: McpToolPolicyInput = {
      redaction: {
        allow: { paths: ['units', 'count'], audience: 'agent' },
        fields: [
          { path: 'units[*].guest.phone', action: 'last', keep: 3 },
          { path: 'units[*].ratePence', action: 'remove', audience: 'agent' },
        ],
        patterns: [
          { kind: 'builtin', builtin: 'email', action: 'hash' },
          { kind: 'custom', name: 'Booking', regex: 'NQG-[0-9]{6}', action: 'replace' },
        ],
      },
      locks: { building: 'Hoxton', guests: 2, pets: false, statuses: ['open'] },
      cacheSeconds: 300,
      limits: { perMinute: 30, perDay: 1000 },
    };
    const tool = toolWith(saved);
    const built = inputFrom(draftFrom(tool, args), args);
    expect(built.errors).toEqual({});
    expect(mcpToolPolicySchema.parse(built.input)).toEqual(tool.policy);
  });

  it('starts empty for a policy that cannot be read', () => {
    const draft = draftFrom(toolWith({ cacheSeconds: 60 }, true), args);
    expect(draft.cache).toBe('off');
    expect(inputFrom(draft, args).input).toEqual({
      redaction: { fields: [], patterns: [] },
    });
  });

  it('drops a cache time once the tool is no longer read-only, so the policy can be saved', () => {
    const tool = toolWith({ cacheSeconds: 60, limits: { perMinute: 5 } });
    tool.annotations = { readOnlyHint: false };
    const draft = draftFrom(tool, args);
    expect(draft.cache).toBe('off');
    expect(inputFrom(draft, args).input).not.toHaveProperty('cacheSeconds');
    expect(draftFrom(toolWith({ cacheSeconds: 60 }), args).cache).toBe('60');
  });

  it('types locked values as their argument asks', () => {
    expect(lockValue('3', argOf('guests'))).toBe(3);
    expect(lockValue('three', argOf('guests'))).toBe('three');
    expect(lockValue('Hoxton', argOf('building'))).toBe('Hoxton');
    expect(lockValue('true', argOf('pets'))).toBe(true);
    expect(lockValue('["open", "closed"]', argOf('statuses'))).toEqual(['open', 'closed']);
    expect(lockValue(' 2026-12-10 ', argOf('from'))).toBe(' 2026-12-10 ');
  });

  it('keys the problems it sees like the server, so each opens its tab', () => {
    const draft = draftFrom(toolWith({}), args);
    draft.fields = [{ key: 'r1', path: 'a', action: 'last', keep: '20', audience: 'everyone' }];
    draft.perMinute = '0';
    draft.perDay = '12.5';
    const { errors } = inputFrom(draft, args);
    expect(Object.keys(errors).sort()).toEqual([
      'limits.perDay',
      'limits.perMinute',
      'redaction.fields.0.keep',
    ]);
    expect(tabOf('redaction.fields.0.keep')).toBe('redaction');
    expect(tabOf('limits.perDay')).toBe('limits');
    expect(tabOf('locks.building')).toBe('locks');
    expect(tabOf('cacheSeconds')).toBe('caching');
  });

  it('sums up a policy for the tools table', () => {
    expect(
      policySummary(
        toolWith({
          redaction: { fields: [{ path: 'a', action: 'remove' }] },
          locks: { building: 'Hoxton' },
          cacheSeconds: 3600,
          limits: { perDay: 20000 },
        }),
      ),
    ).toEqual(['1 redaction rule', '1 locked', 'Cached 1 hour', '20,000 a day']);
    expect(policySummary(toolWith({}))).toEqual([]);
    expect([cacheLabel(10), cacheLabel(60), cacheLabel(900), cacheLabel(90)]).toEqual([
      '10 seconds',
      '1 minute',
      '15 minutes',
      '90 seconds',
    ]);
  });
});
