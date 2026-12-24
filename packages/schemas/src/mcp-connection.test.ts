// T7.10: MCP connection inputs and the `mcp` flow step (config, output fields, argument types).

import { describe, expect, it } from 'vitest';
import { mcpConfigSchema } from './flow';
import { settingTypeOf, stepOutputShape } from './flow-values';
import {
  createMcpConnectionSchema,
  MCP_CONNECTION_COPY,
  mcpCredentialsSchema,
  updateMcpConnectionSchema,
  updateMcpToolSchema,
} from './mcp-connection';

const inputSchema = {
  type: 'object',
  properties: {
    from: { type: 'string', format: 'date' },
    to: { type: 'string', format: 'date' },
    guests: { type: 'integer' },
    building: { type: 'string', enum: ['Hoxton'] },
  },
  required: ['from', 'to'],
};

describe('createMcpConnectionSchema', () => {
  it('accepts each authentication kind and refuses bad prefixes', () => {
    const base = { name: 'Property system', prefix: 'pms', url: 'https://mcp.example.com/mcp' };
    expect(createMcpConnectionSchema.safeParse({ ...base, auth: { kind: 'none' } }).success).toBe(
      true,
    );
    expect(
      createMcpConnectionSchema.safeParse({ ...base, auth: { kind: 'bearer', token: 't' } })
        .success,
    ).toBe(true);
    expect(
      createMcpConnectionSchema.safeParse({
        ...base,
        auth: {
          kind: 'oauth_client_credentials',
          tokenUrl: 'https://id.example.com/token',
          clientId: 'weir',
          clientSecret: 's',
        },
      }).success,
    ).toBe(true);
    for (const prefix of ['PMS', 'p', '1pms', 'pms.x']) {
      expect(
        createMcpConnectionSchema.safeParse({ ...base, prefix, auth: { kind: 'none' } }).success,
      ).toBe(false);
    }
    expect(
      createMcpConnectionSchema.safeParse({ ...base, auth: { kind: 'bearer', token: ' ' } })
        .success,
    ).toBe(false);
  });

  it('refuses a token that cannot be sent in a request header, with a field message', () => {
    const base = { name: 'Property system', prefix: 'pms', url: 'https://mcp.example.com/mcp' };
    // A line break, an ellipsis, a zero-width space and an inner space.
    for (const token of ['abc\ndef', 'abc\r\ndef', 'abc…', 'abc​def', 'abc def']) {
      const parsed = createMcpConnectionSchema.safeParse({
        ...base,
        auth: { kind: 'bearer', token },
      });
      expect(parsed.success).toBe(false);
      expect(parsed.error?.issues[0]?.path).toEqual(['auth', 'token']);
      expect(parsed.error?.issues[0]?.message).toBe(MCP_CONNECTION_COPY.tokenCharacters);
      expect(updateMcpConnectionSchema.safeParse({ auth: { kind: 'bearer', token } }).success).toBe(
        false,
      );
    }
    expect(
      createMcpConnectionSchema.safeParse({
        ...base,
        auth: { kind: 'bearer', token: '  eyJhbGciOi.J9-_~+/abc==  ' },
      }).success,
    ).toBe(true);
  });

  it('still opens stored credentials saved before the token check', () => {
    expect(mcpCredentialsSchema.safeParse({ kind: 'bearer', token: 'abc\ndef' }).success).toBe(
      true,
    );
  });

  it('takes OAuth (sign in) with an optional client and scope, blanks as not given (D-300)', () => {
    const base = { name: 'Property system', prefix: 'pms', url: 'https://mcp.example.com/mcp' };
    const parse = (auth: Record<string, unknown>) =>
      createMcpConnectionSchema.safeParse({ ...base, auth });
    const bare = parse({ kind: 'oauth_authorization_code', clientId: ' ', scope: '' });
    expect(bare.success && bare.data.auth).toEqual({ kind: 'oauth_authorization_code' });
    const pasted = parse({
      kind: 'oauth_authorization_code',
      clientId: 'weir-client',
      clientSecret: 's3cret',
      scope: 'pms.read',
    });
    expect(pasted.success && pasted.data.auth).toMatchObject({
      clientId: 'weir-client',
      clientSecret: 's3cret',
      scope: 'pms.read',
    });
    const lonely = parse({ kind: 'oauth_authorization_code', clientSecret: 's3cret' });
    expect(lonely.success).toBe(false);
    expect(lonely.error?.issues[0]).toMatchObject({
      path: ['auth', 'clientId'],
      message: MCP_CONNECTION_COPY.clientIdForSecret,
    });
    // Tokens and endpoints are Weir's to store, never an admin's to enter.
    expect(
      parse({ kind: 'oauth_authorization_code', grant: { accessToken: 'x', expiresAt: null } })
        .success,
    ).toBe(false);
  });

  it('opens stored OAuth sign-in credentials with their endpoints, client and tokens', () => {
    const stored = {
      kind: 'oauth_authorization_code',
      server: {
        issuer: 'https://idp.example.com',
        authorizationEndpoint: 'https://idp.example.com/authorize',
        tokenEndpoint: 'https://idp.example.com/token',
        resource: 'https://mcp.example.com/mcp',
      },
      client: {
        id: 'c1',
        secret: 's1',
        authMethod: 'client_secret_basic',
        registeredFor: {
          issuer: 'https://idp.example.com',
          redirectUri: 'https://weir.example.com/api/connections/oauth/callback',
        },
      },
      grant: { accessToken: 'a1', refreshToken: 'r1', expiresAt: 1_800_000_000_000 },
    };
    expect(mcpCredentialsSchema.parse(stored)).toEqual(stored);
    expect(mcpCredentialsSchema.safeParse({ ...stored, grant: { accessToken: '' } }).success).toBe(
      false,
    );
  });

  it('lets a tool go back to its suggested risk', () => {
    expect(updateMcpToolSchema.parse({ riskOverride: null })).toEqual({ riskOverride: null });
    expect(updateMcpToolSchema.safeParse({ riskOverride: 'extreme' }).success).toBe(false);
  });
});

describe('mcp step', () => {
  it('needs the contract and every required argument', () => {
    const parsed = mcpConfigSchema.safeParse({
      contract: 'pms.get_availability',
      args: { from: '{{ event.data.arrival }}', to: ' ' },
      inputSchema,
    });
    expect(parsed.success).toBe(false);
    expect(parsed.error?.issues.map((i) => [i.path.join('.'), i.message])).toEqual([
      ['args.to', 'Set to: the tool needs it.'],
    ]);
    expect(mcpConfigSchema.safeParse({ contract: '' }).error?.issues[0]?.message).toBe(
      'Choose a connector tool for this step.',
    );
  });

  it('offers the output schema fields to the value picker and types the arguments', () => {
    const node = {
      id: 'n2',
      type: 'mcp' as const,
      name: 'Get availability',
      x: 0,
      y: 0,
      cfg: {
        contract: 'pms.get_availability',
        inputSchema,
        outputSchema: {
          type: 'object',
          properties: { count: { type: 'integer' }, units: { type: 'array' } },
        },
      },
    };
    expect(stepOutputShape(node).fields.map((f) => [f.segments.join('.'), f.type])).toEqual([
      ['count', 'integer'],
      ['units', 'array'],
    ]);
    expect(stepOutputShape({ ...node, cfg: { contract: 'x.y' } }).open).toEqual([[]]);
    expect(settingTypeOf(node, 'args.from')).toBe('date');
    expect(settingTypeOf(node, 'args.guests')).toBe('integer');
    expect(settingTypeOf(node, 'args.building')).toBe('enum');
    expect(settingTypeOf(node, 'args.unknown')).toBe('json');
  });
});
