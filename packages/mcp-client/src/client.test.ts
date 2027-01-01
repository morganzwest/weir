// The MCP client against the stub PMS server (T7.10): handshake, tools/list, tools/call with the
// idempotency key, bearer auth, the OAuth token cache, JSON and server-sent event answers.

import { type PmsMcpStub, startPmsMcpStub } from '@weir/testing';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { callMcpTool, listMcpTools, sseMessages } from './client';
import { McpError } from './errors';
import { normaliseToolResult } from './tools';
import { createMcpTransport, type McpTransport } from './transport';

const transport = createMcpTransport({ allowPrivate: true });
const signal = () => AbortSignal.timeout(10_000);

describe.each([
  ['JSON', false],
  ['event stream', true],
])('MCP client with %s answers', (_label, sse) => {
  let stub: PmsMcpStub;
  beforeAll(async () => {
    stub = await startPmsMcpStub({ token: 'stub-token', sse });
  });
  afterAll(() => stub.close());

  const server = () => ({ url: stub.url, auth: { kind: 'bearer' as const, token: 'stub-token' } });

  it('lists the tools with their schemas and annotations', async () => {
    const listed = await listMcpTools(server(), { transport }, signal());
    expect(listed.server).toEqual({
      name: 'Stub PMS',
      version: '1.0.0',
      protocolVersion: '2025-06-18',
    });
    expect(listed.tools.map((t) => t.name)).toEqual(['get_availability', 'create_hold']);
    expect(listed.tools[0]?.annotations?.readOnlyHint).toBe(true);
    expect(listed.tools[1]?.outputSchema).toMatchObject({ type: 'object' });
  });

  it('calls a tool with the idempotency key and returns its structured result', async () => {
    const first = await callMcpTool(
      server(),
      { transport },
      {
        name: 'create_hold',
        args: { unit: 'Hoxton 1.02', from: '2026-12-10', to: '2026-12-12' },
        idempotencyKey: 'run_x:hold:1',
        signal: signal(),
      },
    );
    const again = await callMcpTool(
      server(),
      { transport },
      {
        name: 'create_hold',
        args: { unit: 'Hoxton 1.02', from: '2026-12-10', to: '2026-12-12' },
        idempotencyKey: 'run_x:hold:1',
        signal: signal(),
      },
    );
    expect(normaliseToolResult('create_hold', first)).toEqual(
      normaliseToolResult('create_hold', again),
    );
    expect(stub.calls.filter((c) => c.idempotencyKey === 'run_x:hold:1')).toHaveLength(2);
  });

  it('refuses wrong credentials as an auth error', async () => {
    const error = await listMcpTools(
      { url: stub.url, auth: { kind: 'bearer', token: 'wrong' } },
      { transport },
      signal(),
    ).catch((e: unknown) => e);
    expect(error).toBeInstanceOf(McpError);
    expect((error as McpError).code).toBe('auth');
    expect((error as McpError).message).not.toContain('wrong');
  });

  it('refuses a token that cannot go in a header as an auth error, before sending anything', async () => {
    const before = stub.calls.length;
    for (const token of ['stub-\ntoken', 'stub-token…']) {
      const error = await listMcpTools(
        { url: stub.url, auth: { kind: 'bearer', token } },
        { transport },
        signal(),
      ).catch((e: unknown) => e);
      expect(error).toBeInstanceOf(McpError);
      expect((error as McpError).code).toBe('auth');
      expect((error as McpError).retryable).toBe(false);
      expect((error as McpError).message).toMatch(/line break/);
      expect((error as McpError).message).not.toContain('stub-');
    }
    expect(stub.calls.length).toBe(before);
  });
});

describe('a call answered with a JSON-RPC error', () => {
  const answering = (code: number | undefined): McpTransport => ({
    async send(request) {
      const { id, method } = JSON.parse(request.body ?? '{}') as { id?: number; method?: string };
      if (id === undefined) return { status: 202, headers: {}, body: '' };
      const answer =
        method === 'initialize'
          ? {
              result: {
                protocolVersion: '2025-06-18',
                capabilities: {},
                serverInfo: { name: 'Stub', version: '1' },
              },
            }
          : { error: { ...(code === undefined ? {} : { code }), message: 'Amelia Hart' } };
      return {
        status: 200,
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ jsonrpc: '2.0', id, ...answer }),
      };
    },
  });

  it.each([
    { code: -32601, maybeApplied: false },
    { code: -32602, maybeApplied: false },
    { code: -32603, maybeApplied: true },
    { code: -32001, maybeApplied: true },
  ])('$code: may have been applied is $maybeApplied', async ({ code, maybeApplied }) => {
    const error = await callMcpTool(
      { url: 'https://pms.example/mcp', auth: { kind: 'none' } },
      { transport: answering(code) },
      { name: 'create_hold', args: {}, idempotencyKey: 'run_x:hold:1', signal: signal() },
    ).catch((e: unknown) => e);
    expect(error).toMatchObject({ code: 'rpc_error', retryable: false, maybeApplied });
    expect((error as McpError).message).not.toContain('Amelia');
  });
});

describe('sseMessages', () => {
  it('reads each data block as one JSON message', () => {
    expect(
      sseMessages('event: message\ndata: {"id":1}\n\n: comment\n\ndata: {"id":\ndata: 2}\n\n'),
    ).toEqual([{ id: 1 }, { id: 2 }]);
  });
});

describe('OAuth token cache', () => {
  let stub: PmsMcpStub;
  beforeAll(async () => {
    stub = await startPmsMcpStub({ token: 'stub-token' });
  });
  afterAll(async () => {
    await stub.close();
  });

  it('never hands one connection’s token to another with the same token URL and client ID', async () => {
    const tokenRequests: string[] = [];
    const fake: McpTransport = {
      async send(request) {
        if (request.url.hostname !== 'idp.example') return transport.send(request);
        const form = new URLSearchParams(request.body ?? '');
        tokenRequests.push(form.get('client_id') ?? '');
        if (form.get('client_secret') !== 'right-secret') {
          return { status: 401, headers: {}, body: '{}' };
        }
        return {
          status: 200,
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ access_token: 'stub-token', expires_in: 3600 }),
        };
      },
    };
    const tokens = new Map<string, { token: string; expiresAt: number }>();
    const oauth = (clientSecret: string) => ({
      kind: 'oauth_client_credentials' as const,
      tokenUrl: 'https://idp.example/token',
      clientId: 'acme-weir',
      clientSecret,
    });
    const listed = await listMcpTools(
      { url: stub.url, auth: oauth('right-secret') },
      { transport: fake, tokens, tokenScope: 'mcp_a' },
      signal(),
    );
    expect(listed.tools.length).toBeGreaterThan(0);
    // The same connection reuses its token.
    await listMcpTools(
      { url: stub.url, auth: oauth('right-secret') },
      { transport: fake, tokens, tokenScope: 'mcp_a' },
      signal(),
    );
    expect(tokenRequests).toHaveLength(1);
    // Another connection naming the same client ID with a wrong secret asks the token endpoint
    // (and is refused) instead of getting the cached token, in its own scope or the first one.
    for (const tokenScope of ['mcp_b', 'mcp_a']) {
      const error = await listMcpTools(
        { url: stub.url, auth: oauth('wrong-secret') },
        { transport: fake, tokens, tokenScope },
        signal(),
      ).catch((e: unknown) => e);
      expect((error as McpError).code).toBe('auth');
    }
    expect(tokenRequests).toHaveLength(3);
    expect([...tokens.keys()].join('')).not.toContain('right-secret');
  });
});
