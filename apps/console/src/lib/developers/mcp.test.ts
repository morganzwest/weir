import { describe, expect, it } from 'vitest';
import { authorisedByLine, handshakeSummary, mcpServerUrl, mcpSnippets } from './mcp';

const WS = 'ws_01kbqz3t5ee8j9w0r5w1y2z3a4';

describe('mcpServerUrl (D-13)', () => {
  it('uses the mcp host when a domain is set', () => {
    expect(mcpServerUrl({ domain: 'weir.morganwest.me', apiBaseUrl: 'http://x' }, WS)).toBe(
      `https://mcp.weir.morganwest.me/v1/mcp/${WS}`,
    );
  });

  it('falls back to the public api', () => {
    expect(mcpServerUrl({ apiBaseUrl: 'http://127.0.0.1:3001/' }, WS)).toBe(
      `http://127.0.0.1:3001/v1/mcp/${WS}`,
    );
  });
});

describe('mcpSnippets', () => {
  const url = `https://mcp.weir.morganwest.me/v1/mcp/${WS}`;
  const snippets = mcpSnippets(url);

  it('has Claude Desktop, Claude Code and a generic config, none with a key', () => {
    expect(snippets.map((s) => s.label)).toEqual([
      'Claude Desktop',
      'Claude Code',
      'Other clients',
    ]);
    for (const s of snippets) {
      expect(s.code).toContain(url);
      expect(s.code).not.toMatch(/cdt_/);
    }
  });

  it('renders the generic config in the prototype shape', () => {
    expect(JSON.parse(snippets[2]?.code ?? '')).toEqual({
      mcpServers: {
        // biome-ignore lint/suspicious/noTemplateCurlyInString: the client's env placeholder.
        weir: { type: 'http', url, headers: { Authorization: 'Bearer ${WEIR_KEY}' } },
      },
    });
  });

  it('passes the header through mcp-remote for Claude Desktop', () => {
    const config = JSON.parse(snippets[0]?.code ?? '');
    expect(config.mcpServers.weir.args).toEqual([
      '-y',
      'mcp-remote',
      url,
      '--header',
      // biome-ignore lint/suspicious/noTemplateCurlyInString: mcp-remote's env placeholder.
      'Authorization:${WEIR_AUTH}',
    ]);
  });

  it('uses the claude mcp add command for Claude Code', () => {
    expect(snippets[1]?.code).toBe(
      `claude mcp add --transport http weir ${url} \\\n  --header "Authorization: Bearer $WEIR_KEY"`,
    );
  });
});

describe('mcpSnippets with OAuth (D-263)', () => {
  const url = `https://mcp.weir.morganwest.me/v1/mcp/${WS}`;
  const snippets = mcpSnippets(url, 'oauth');

  it('needs only the server URL: no header, no key, no placeholder', () => {
    expect(snippets.map((s) => s.label)).toEqual([
      'Claude Desktop',
      'Claude Code',
      'Other clients',
    ]);
    for (const s of snippets) {
      expect(s.code).toContain(url);
      expect(s.code).not.toMatch(/Authorization|WEIR_KEY|WEIR_AUTH|cdt_/);
    }
  });

  it('adds the server with claude mcp add and a plain http config', () => {
    expect(snippets[1]?.code).toBe(`claude mcp add --transport http weir ${url}`);
    expect(JSON.parse(snippets[2]?.code ?? '')).toEqual({
      mcpServers: { weir: { type: 'http', url } },
    });
  });
});

describe('authorisedByLine', () => {
  it('names the person while they are a member', () => {
    expect(authorisedByLine('Morgan West')).toBe('Allowed by Morgan West');
    expect(authorisedByLine(null)).toBe('Allowed by a former member');
  });
});

describe('handshakeSummary', () => {
  it('matches the prototype toast', () => {
    expect(handshakeSummary(1, 42)).toBe('initialize → tools/list returned 1 tool in 42 ms');
    expect(handshakeSummary(3, 7)).toBe('initialize → tools/list returned 3 tools in 7 ms');
  });
});
