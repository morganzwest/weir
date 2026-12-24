// MCP tool policies in ConnectorTools.call (D-223 to D-227), against the stub PMS server: locked
// arguments win, read-only results are cached (redacted) on the injected clock, call limits refuse
// the call before the server sees it, and "Everyone" and "Agent only" redaction apply where they
// should. No database: the tool is resolved by hand.

import { randomBytes } from 'node:crypto';
import { newId, type OrgId, type WorkspaceId } from '@weir/db';
import {
  compileRedaction,
  type McpToolAnnotations,
  redactionHasher,
  unavailableHasher,
} from '@weir/mcp-client';
import { MCP_TOOL_POLICY_COPY, type ToolRedactionInput, toolRedactionSchema } from '@weir/schemas';
import { type PmsMcpStub, startPmsMcpStub } from '@weir/testing';
import { createVault, localKekProvider } from '@weir/vault';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { callLimitBuckets, memoryCallLimiter } from './call-limits';
import {
  agentView,
  ConnectorToolError,
  type ResolvedConnectorTool,
  type ResolvedToolPolicy,
  storedConnectorTools,
} from './mcp-tools';
import { createToolResultCache, toolCacheKey } from './tool-cache';

const TOKEN = 'policy-stub-token';
const vault = createVault(localKekProvider(Uint8Array.from(randomBytes(32))));
const signal = new AbortController().signal;
const orgId = newId('org') as OrgId;
const workspaceId = newId('ws') as WorkspaceId;
const contractId = newId('ctr');

let stub: PmsMcpStub;
beforeAll(async () => {
  stub = await startPmsMcpStub({ token: TOKEN });
});
afterAll(() => stub?.close());

function policyOf(
  patch: Partial<Omit<ResolvedToolPolicy, 'redaction'>> & { redaction?: ToolRedactionInput },
  hash = unavailableHasher,
): ResolvedToolPolicy {
  return {
    locks: patch.locks ?? {},
    cacheSeconds: patch.cacheSeconds ?? null,
    limits: patch.limits ?? null,
    redaction: compileRedaction(
      patch.redaction ? toolRedactionSchema.parse(patch.redaction) : undefined,
      hash,
    ),
  };
}

function toolOf(
  policy: ResolvedToolPolicy,
  name: 'get_availability' | 'create_hold' = 'get_availability',
): ResolvedConnectorTool {
  return {
    kind: 'mcp',
    orgId,
    workspaceId,
    connectionId: newId('mcp'),
    connectionName: 'Property system',
    url: stub.url,
    auth: { kind: 'bearer', token: TOKEN },
    tool: name,
    contractId,
    contractName: `pms.${name}`,
    annotations: (name === 'get_availability'
      ? { readOnlyHint: true }
      : { readOnlyHint: false, destructiveHint: true }) as McpToolAnnotations,
    requireApproval: false,
    needsApproval: false,
    policy,
  };
}

let clockMs = Date.parse('2026-12-08T10:00:00.000Z');
const now = () => clockMs;
const options = (key: string) => ({ idempotencyKey: key, signal, now });
const callsOf = (tool: string) => stub.calls.filter((c) => c.tool === tool).length;

describe('ConnectorTools.call with tool policies', () => {
  it('merges locked arguments over what the caller sent', async () => {
    const tools = storedConnectorTools({
      vault,
      allowPrivate: true,
      cache: createToolResultCache(),
    });
    const tool = toolOf(policyOf({ locks: { building: 'Hoxton' } }));
    const result = await tools.call(
      tool,
      { from: '2026-12-10', to: '2026-12-12', building: 'Shoreditch' },
      options('k:lock'),
    );
    expect(stub.calls.at(-1)?.args).toEqual({
      from: '2026-12-10',
      to: '2026-12-12',
      building: 'Hoxton',
    });
    const units = result.output.units as { building: string }[];
    expect(units.length).toBeGreaterThan(0);
    expect(units.every((u) => u.building === 'Hoxton')).toBe(true);
    expect(result).toMatchObject({ cached: false, redaction: null });
  });

  it('redacts for everyone before returning, and records the rules hash and count', async () => {
    const tools = storedConnectorTools({
      vault,
      allowPrivate: true,
      cache: createToolResultCache(),
    });
    const tool = toolOf(
      policyOf({
        redaction: {
          fields: [
            { path: 'units[*].ratePence', action: 'remove' },
            { path: 'units[*].unit', action: 'last', keep: 2, audience: 'agent' },
          ],
        },
      }),
    );
    const result = await tools.call(
      tool,
      { from: '2026-12-10', to: '2026-12-12', building: 'Hoxton' },
      options('k:redact'),
    );
    const units = result.output.units as Record<string, unknown>[];
    expect(units).toHaveLength(2);
    expect(units.every((u) => !('ratePence' in u))).toBe(true);
    // "Agent only" rules do not touch the run's result...
    expect(units.map((u) => u.unit)).toEqual(['Hoxton 1.02', 'Hoxton 4.06']);
    expect(result.redaction).toEqual({
      rulesHash: tool.policy.redaction.everyone?.rulesHash,
      count: 2,
    });
    // ...only what the model reads.
    const forAgent = agentView(tool, result.output);
    expect((forAgent.output.units as { unit: string }[]).map((u) => u.unit)).toEqual([
      '****02',
      '****06',
    ]);
    expect(forAgent.redaction).toEqual({
      rulesHash: tool.policy.redaction.agent?.rulesHash,
      count: 2,
    });
    expect(forAgent.redaction?.rulesHash).not.toBe(result.redaction?.rulesHash);
  });

  it('hashes with the workspace key: the same value gives the same hash, never the value', async () => {
    const hash = redactionHasher(Uint8Array.from(randomBytes(32)));
    const tools = storedConnectorTools({
      vault,
      allowPrivate: true,
      cache: createToolResultCache(),
    });
    const tool = toolOf(
      policyOf({ redaction: { fields: [{ path: 'units[*].building', action: 'hash' }] } }, hash),
    );
    const result = await tools.call(
      tool,
      { from: '2026-12-10', to: '2026-12-12', building: 'Hoxton' },
      options('k:hash'),
    );
    const buildings = (result.output.units as { building: string }[]).map((u) => u.building);
    expect(buildings[0]).toMatch(/^hash_[0-9a-f]{24}$/);
    expect(buildings[0]).toBe(buildings[1]);
    expect(JSON.stringify(result.output)).not.toContain('"Hoxton"');
  });

  it('answers a repeated read-only call from the cache until it expires', async () => {
    const cache = createToolResultCache();
    const tools = storedConnectorTools({ vault, allowPrivate: true, cache });
    const tool = toolOf(
      policyOf({
        cacheSeconds: 60,
        redaction: { fields: [{ path: 'units[*].ratePence', action: 'replace' }] },
      }),
    );
    const args = { from: '2026-12-14', to: '2026-12-16' };
    const before = callsOf('get_availability');
    const first = await tools.call(tool, args, options('k:c1'));
    const second = await tools.call(
      tool,
      { to: '2026-12-16', from: '2026-12-14' },
      options('k:c2'),
    );
    expect(callsOf('get_availability')).toBe(before + 1);
    expect(first.cached).toBe(false);
    expect(second.cached).toBe(true);
    expect(second.output).toEqual(first.output);
    expect(second.redaction).toEqual(first.redaction);
    // The cache holds the redacted result only.
    expect(JSON.stringify(second.output)).not.toContain('18500');
    // A caller changing its copy does not change the cache.
    (second.output.units as unknown[]).length = 0;
    expect((await tools.call(tool, args, options('k:c3'))).output).toEqual(first.output);
    // Other arguments are another entry; after 60 s the server is asked again.
    await tools.call(tool, { ...args, guests: 2 }, options('k:c4'));
    expect(callsOf('get_availability')).toBe(before + 2);
    clockMs += 60_000;
    expect((await tools.call(tool, args, options('k:c5'))).cached).toBe(false);
    expect(callsOf('get_availability')).toBe(before + 3);
  });

  it('never caches under different redaction rules or for tools that are not read-only', async () => {
    const cache = createToolResultCache();
    const tools = storedConnectorTools({ vault, allowPrivate: true, cache });
    const args = { from: '2026-12-20', to: '2026-12-21' };
    const a = toolOf(policyOf({ cacheSeconds: 300 }));
    const b = toolOf(
      policyOf({
        cacheSeconds: 300,
        redaction: { fields: [{ path: 'units', action: 'remove' }] },
      }),
    );
    await tools.call(a, args, options('k:r1'));
    const redacted = await tools.call(b, args, options('k:r2'));
    expect(redacted.cached).toBe(false);
    expect(redacted.output.units).toBeUndefined();
    // resolve() gives a tool that is not read-only no cache time; call() honours that.
    const hold = toolOf(policyOf({}), 'create_hold');
    const before = callsOf('create_hold');
    const holdArgs = { unit: 'Hoxton 1.02', from: '2026-12-20', to: '2026-12-21' };
    await tools.call(hold, holdArgs, options('k:h1'));
    await tools.call(hold, holdArgs, options('k:h2'));
    expect(callsOf('create_hold')).toBe(before + 2);
  });

  it('refuses a call over the limit before the server sees it, retryably', async () => {
    const tools = storedConnectorTools({
      vault,
      allowPrivate: true,
      cache: createToolResultCache(),
      limiter: memoryCallLimiter(),
    });
    const tool = toolOf(policyOf({ limits: { perMinute: 2 } }));
    const args = { from: '2026-12-22', to: '2026-12-23' };
    await tools.call(tool, args, options('k:l1'));
    await tools.call(tool, args, options('k:l2'));
    const before = callsOf('get_availability');
    const error = await tools.call(tool, args, options('k:l3')).catch((e: unknown) => e);
    expect(error).toBeInstanceOf(ConnectorToolError);
    expect((error as ConnectorToolError).code).toBe('call_limit');
    expect((error as ConnectorToolError).retryable).toBe(true);
    expect((error as Error).message).toBe(MCP_TOOL_POLICY_COPY.callLimit('pms.get_availability'));
    expect((error as Error).message).toBe('Call limit reached for pms.get_availability');
    expect(callsOf('get_availability')).toBe(before);
    clockMs += 61_000;
    await expect(tools.call(tool, args, options('k:l4'))).resolves.toMatchObject({ cached: false });
  });

  it('serves cache hits without spending the call limit', async () => {
    const tools = storedConnectorTools({
      vault,
      allowPrivate: true,
      cache: createToolResultCache(),
      limiter: memoryCallLimiter(),
    });
    const tool = toolOf(policyOf({ cacheSeconds: 30, limits: { perMinute: 1 } }));
    const args = { from: '2026-12-24', to: '2026-12-26' };
    await tools.call(tool, args, options('k:m1'));
    expect((await tools.call(tool, args, options('k:m2'))).cached).toBe(true);
    await expect(tools.call(tool, { ...args, guests: 1 }, options('k:m3'))).rejects.toMatchObject({
      code: 'call_limit',
    });
  });
});

describe('tool result cache', () => {
  const value = (n: number) => ({ output: { n, text: 'x'.repeat(100) }, redactions: 0 });

  it('expires entries on the given clock and evicts the least recently used', () => {
    const cache = createToolResultCache({ maxEntries: 2 });
    cache.set('a', value(1), 1000, 0);
    cache.set('b', value(2), 1000, 0);
    expect(cache.get('a', 500)?.output.n).toBe(1);
    cache.set('c', value(3), 1000, 500);
    expect(cache.get('b', 600)).toBeUndefined();
    expect(cache.get('a', 600)?.output.n).toBe(1);
    expect(cache.get('a', 1000)).toBeUndefined();
    expect(cache.size).toBe(1);
  });

  it('keeps the total size under its byte cap and skips entries larger than the cap', () => {
    const cache = createToolResultCache({ maxBytes: 300 });
    cache.set('a', value(1), 1000, 0);
    cache.set('b', value(2), 1000, 0);
    cache.set('c', value(3), 1000, 0);
    expect(cache.size).toBe(2);
    expect(cache.get('a', 1)).toBeUndefined();
    cache.set('big', { output: { text: 'y'.repeat(400) }, redactions: 0 }, 1000, 0);
    expect(cache.get('big', 1)).toBeUndefined();
  });

  it('keys on canonical arguments, workspace, contract and rules', () => {
    const base = { workspaceId: 'ws_a', contractId: 'ctr_a', rulesHash: null };
    expect(toolCacheKey({ ...base, args: { a: 1, b: [1, 2] } })).toBe(
      toolCacheKey({ ...base, args: { b: [1, 2], a: 1 } }),
    );
    const key = toolCacheKey({ ...base, args: { a: 1 } });
    expect(toolCacheKey({ ...base, workspaceId: 'ws_b', args: { a: 1 } })).not.toBe(key);
    expect(toolCacheKey({ ...base, contractId: 'ctr_b', args: { a: 1 } })).not.toBe(key);
    expect(toolCacheKey({ ...base, rulesHash: 'r', args: { a: 1 } })).not.toBe(key);
    expect(toolCacheKey({ ...base, args: { a: Number.NaN } })).toBeNull();
  });
});

describe('call limit buckets', () => {
  it('uses a 60 s bucket per minute and a 24 hour bucket per day, keyed by contract', () => {
    expect(callLimitBuckets('ctr_x', { perMinute: 10, perDay: 500 })).toEqual([
      { window: 'minute', spec: { key: 'mcp_minute:ctr_x', limit: 10, windowSeconds: 60 } },
      { window: 'day', spec: { key: 'mcp_day:ctr_x', limit: 500, windowSeconds: 86_400 } },
    ]);
    expect(callLimitBuckets('ctr_x', {})).toEqual([]);
  });

  it('counts per workspace and contract in the memory limiter', async () => {
    const limiter = memoryCallLimiter();
    const t = { orgId, workspaceId };
    const at = new Date('2026-12-08T10:00:00.000Z');
    expect(await limiter.take(t, 'ctr_a', { perDay: 1 }, at)).toEqual({ ok: true });
    expect(await limiter.take(t, 'ctr_b', { perDay: 1 }, at)).toEqual({ ok: true });
    expect(await limiter.take(t, 'ctr_a', { perDay: 1 }, at)).toMatchObject({
      ok: false,
      window: 'day',
    });
  });
});
