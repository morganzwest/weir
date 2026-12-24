// Developers > MCP server (T7.8, prototype gov-pages.md §3.2, SPEC FR-111, D-13, D-164): the
// workspace's MCP URL and the client configuration snippets. Pure, so the page and the unit test
// agree on one rendering. Snippets never contain a key: they read it from WEIR_KEY. With OAuth
// (D-263) a client needs only the URL: it discovers Weir's sign-in and asks the person to allow it.

/**
 * The URL MCP clients connect to. With WEIR_DOMAIN it is D-13's canonical
 * `https://mcp.{domain}/v1/mcp/{workspaceId}`; otherwise the same path on the public api.
 */
export function mcpServerUrl(
  { domain, apiBaseUrl }: { domain?: string | undefined; apiBaseUrl: string },
  workspaceId: string,
): string {
  const host = domain?.trim();
  const origin = host ? `https://mcp.${host}` : apiBaseUrl.replace(/\/+$/, '');
  return `${origin}/v1/mcp/${workspaceId}`;
}

/** Literal `${…}` placeholders the client expands from its environment, not JS templates. */
// biome-ignore lint/suspicious/noTemplateCurlyInString: expanded by mcp-remote from env.
const DESKTOP_HEADER = 'Authorization:${WEIR_AUTH}';
// biome-ignore lint/suspicious/noTemplateCurlyInString: expanded by the MCP client from env.
const GENERIC_HEADER = 'Bearer ${WEIR_KEY}';

const MCP_CLIENTS = ['claude-desktop', 'claude-code', 'generic'] as const;
type McpClient = (typeof MCP_CLIENTS)[number];

export interface McpSnippet {
  client: McpClient;
  label: string;
  /** Where the snippet goes. */
  hint: string;
  code: string;
}

/** How a client authenticates: OAuth with the URL alone (D-263), or an API key header (D-164). */
export type McpAuthMode = 'oauth' | 'api-key';

/** Snippets that connect with the URL alone; the client signs in through OAuth (D-263). */
function oauthSnippets(url: string): McpSnippet[] {
  return [
    {
      client: 'claude-desktop',
      label: 'Claude Desktop',
      hint: 'In Settings, Connectors, add a custom connector with this URL. Claude opens Weir in your browser to sign in and allow it.',
      code: url,
    },
    {
      client: 'claude-code',
      label: 'Claude Code',
      hint: 'Run in your project, then run /mcp in Claude Code and choose Authenticate.',
      code: `claude mcp add --transport http weir ${url}`,
    },
    {
      client: 'generic',
      label: 'Other clients',
      hint: 'For .mcp.json and any client that supports MCP authorization. No key is needed.',
      code: JSON.stringify({ mcpServers: { weir: { type: 'http', url } } }, null, 2),
    },
  ];
}

export function mcpSnippets(url: string, mode: McpAuthMode = 'api-key'): McpSnippet[] {
  if (mode === 'oauth') return oauthSnippets(url);
  return [
    {
      client: 'claude-desktop',
      label: 'Claude Desktop',
      hint: 'Add to claude_desktop_config.json, replace the key, then restart Claude Desktop. mcp-remote passes the bearer key to the server.',
      code: JSON.stringify(
        {
          mcpServers: {
            weir: {
              command: 'npx',
              args: ['-y', 'mcp-remote', url, '--header', DESKTOP_HEADER],
              env: { WEIR_AUTH: 'Bearer <your API key>' },
            },
          },
        },
        null,
        2,
      ),
    },
    {
      client: 'claude-code',
      label: 'Claude Code',
      hint: 'Run in your project with WEIR_KEY set in your shell.',
      code: `claude mcp add --transport http weir ${url} \\\n  --header "Authorization: Bearer $WEIR_KEY"`,
    },
    {
      client: 'generic',
      label: 'Other clients',
      hint: 'For .mcp.json and any client that speaks Streamable HTTP with headers.',
      code: JSON.stringify(
        {
          mcpServers: {
            weir: {
              type: 'http',
              url,
              headers: { Authorization: GENERIC_HEADER },
            },
          },
        },
        null,
        2,
      ),
    },
  ];
}

/** "{n} tool(s)" with the right plural. */
const toolCount = (n: number) => `${n} tool${n === 1 ? '' : 's'}`;

/** The prototype's handshake toast description. */
export const handshakeSummary = (tools: number, ms: number) =>
  `initialize → tools/list returned ${toolCount(tools)} in ${ms} ms`;

/** "Allowed by {name}", or a neutral line once that person has left the organisation. */
export const authorisedByLine = (name: string | null): string =>
  name ? `Allowed by ${name}` : 'Allowed by a former member';
