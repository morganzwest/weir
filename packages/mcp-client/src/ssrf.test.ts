// SSRF guard for MCP connections (T7.10): URLs and resolved addresses.

import { describe, expect, it } from 'vitest';
import { isAllowedMcpAddress } from './address';
import { McpError } from './errors';
import { createMcpTransport } from './transport';
import { checkMcpUrl, MCP_URL_COPY, mcpAllowPrivateFromEnv, mcpUrlProblem } from './url';

const strict = { allowPrivate: false };
const dev = { allowPrivate: true };

describe('mcpUrlProblem', () => {
  it('accepts public https URLs', () => {
    expect(mcpUrlProblem('https://mcp.example.com/mcp', strict)).toBeNull();
    expect(mcpUrlProblem('https://8.8.8.8:8443/mcp', strict)).toBeNull();
  });

  it('refuses http, credentials, fragments and junk', () => {
    expect(mcpUrlProblem('http://mcp.example.com/mcp', strict)).toBe(MCP_URL_COPY.https);
    expect(mcpUrlProblem('https://user:pw@mcp.example.com/mcp', strict)).toBe(
      MCP_URL_COPY.credentials,
    );
    expect(mcpUrlProblem('https://mcp.example.com/mcp#x', strict)).toBe(MCP_URL_COPY.fragment);
    expect(mcpUrlProblem('not a url', strict)).toBe(MCP_URL_COPY.invalid);
    expect(mcpUrlProblem('ftp://mcp.example.com', strict)).toBe(MCP_URL_COPY.invalid);
    expect(mcpUrlProblem(`https://a.example/${'x'.repeat(2001)}`, strict)).toBe(
      MCP_URL_COPY.tooLong,
    );
  });

  it.each([
    'https://127.0.0.1/mcp',
    'https://10.1.2.3/mcp',
    'https://172.20.0.5/mcp',
    'https://192.168.1.10/mcp',
    'https://169.254.169.254/latest/meta-data',
    'https://100.64.0.1/mcp',
    'https://0.0.0.0/mcp',
    'https://[::1]/mcp',
    'https://[fe80::1]/mcp',
    'https://[fd00::1]/mcp',
    'https://[::ffff:127.0.0.1]/mcp',
    'https://[::ffff:169.254.169.254]/mcp',
    'https://localhost/mcp',
    'https://api.localhost/mcp',
    'https://metadata.google.internal/computeMetadata/v1',
  ])('refuses %s by default', (url) => {
    expect(checkMcpUrl(url, strict)?.code).toBe('blocked_address');
  });

  it('allows loopback, private networks and http with the development flag', () => {
    expect(mcpUrlProblem('http://127.0.0.1:4319/mcp', dev)).toBeNull();
    expect(mcpUrlProblem('http://localhost:4319/mcp', dev)).toBeNull();
    expect(mcpUrlProblem('https://10.0.0.8/mcp', dev)).toBeNull();
    expect(mcpUrlProblem('https://[::1]/mcp', dev)).toBeNull();
    expect(mcpUrlProblem('https://[::ffff:192.168.1.1]/mcp', dev)).toBeNull();
  });

  it('keeps link-local and the metadata service blocked even with the flag', () => {
    expect(checkMcpUrl('http://169.254.169.254/latest', dev)?.code).toBe('blocked_address');
    expect(checkMcpUrl('https://[fe80::1]/mcp', dev)?.code).toBe('blocked_address');
    expect(checkMcpUrl('https://[::ffff:169.254.169.254]/mcp', dev)?.code).toBe('blocked_address');
    expect(checkMcpUrl('https://224.0.0.1/mcp', dev)?.code).toBe('blocked_address');
    expect(checkMcpUrl('https://metadata.google.internal/', dev)?.code).toBe('blocked_address');
  });

  it('reads the development flag from the environment', () => {
    expect(mcpAllowPrivateFromEnv({})).toBe(false);
    expect(mcpAllowPrivateFromEnv({ WEIR_MCP_ALLOW_PRIVATE: '1' })).toBe(false);
    expect(mcpAllowPrivateFromEnv({ WEIR_MCP_ALLOW_PRIVATE: 'true' })).toBe(true);
  });
});

describe('isAllowedMcpAddress', () => {
  it('allows public unicast only by default', () => {
    expect(isAllowedMcpAddress('93.184.216.34', false)).toBe(true);
    expect(isAllowedMcpAddress('2606:4700::1111', false)).toBe(true);
    expect(isAllowedMcpAddress('192.168.0.1', false)).toBe(false);
    expect(isAllowedMcpAddress('64:ff9b::a9fe:a9fe', false)).toBe(false);
    expect(isAllowedMcpAddress('2002:7f00:1::', false)).toBe(false);
  });
});

describe('transport address check', () => {
  const signal = new AbortController().signal;

  it('refuses a public name that resolves to a private address (DNS rebinding)', async () => {
    const transport = createMcpTransport({
      allowPrivate: false,
      resolve: async () => [
        { address: '93.184.216.34', family: 4 },
        { address: '10.0.0.5', family: 4 },
      ],
    });
    const error = await transport
      .send({ method: 'POST', url: new URL('https://mcp.example.com/mcp'), headers: {}, signal })
      .catch((e: unknown) => e);
    expect(error).toBeInstanceOf(McpError);
    expect((error as McpError).code).toBe('blocked_address');
    expect((error as McpError).retryable).toBe(false);
  });

  it('refuses the metadata address behind a name even with the development flag', async () => {
    const transport = createMcpTransport({
      allowPrivate: true,
      resolve: async () => [{ address: '169.254.169.254', family: 4 }],
    });
    const error = await transport
      .send({ method: 'POST', url: new URL('http://evil.example/mcp'), headers: {}, signal })
      .catch((e: unknown) => e);
    expect((error as McpError).code).toBe('blocked_address');
  });

  it('reports a name that does not resolve as retryable', async () => {
    const transport = createMcpTransport({
      allowPrivate: false,
      resolve: async () => {
        throw new Error('ENOTFOUND');
      },
    });
    const error = await transport
      .send({ method: 'POST', url: new URL('https://nowhere.example/mcp'), headers: {}, signal })
      .catch((e: unknown) => e);
    expect((error as McpError).code).toBe('dns');
    expect((error as McpError).retryable).toBe(true);
  });
});
