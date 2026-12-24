'use server';

// Developers > MCP server "Test handshake" (T7.8, prototype gov-pages.md §3.2, FR-111, D-164): runs
// the MCP SDK client's initialize and tools/list against this workspace's MCP server with an API key
// the person pastes. The key is used for this one request, never stored, returned or logged. The
// server-side call goes to the api the console talks to (WEIR_API_URL), the same server the
// public MCP host proxies to (D-13).
//
// Also the OAuth clients people authorised for the workspace (D-265, D-266): the list, and Revoke,
// which core writes to the ledger as `mcp_client.revoked`. Owners and admins only.

import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import {
  StreamableHTTPClientTransport,
  StreamableHTTPError,
} from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import { listMcpOAuthClients, revokeMcpOAuthClient } from '@weir/core';
import { isWeirError, type McpOAuthClientRow } from '@weir/schemas';
import { createLogger } from '@weir/telemetry';
import { z } from 'zod';
import { publicApiUrl } from '../server/public-api-url';
import { getTenantContext, type TenantContext, type TenantParams } from '../server/tenant-context';

export type McpHandshakeResult =
  | { ok: true; tools: number; ms: number }
  | { ok: false; error: string; field?: 'apiKey' };

const logger = createLogger({ serviceName: 'weir-console' }).child({ component: 'mcp-actions' });

const inputSchema = z.strictObject({
  org: z.string().min(1).max(100),
  ws: z.string().min(1).max(100),
  apiKey: z.string().trim().max(200),
});

const TIMEOUT_MS = 10_000;

/** D-164 copy. */
const HANDSHAKE_COPY = {
  keyMissing: 'Paste an API key with the contracts:call scope.',
  unauthorised:
    'The API key was not accepted. Check that you copied the whole key and that it is active.',
  forbidden:
    'This API key cannot use the MCP server. It needs the contracts:call scope and must belong to this workspace.',
  unreachable: 'The MCP server did not answer. Try again in a moment.',
} as const;

function internalApiUrl(): string {
  const configured = process.env.WEIR_API_URL?.trim();
  return (configured ? configured : publicApiUrl()).replace(/\/+$/, '');
}

export async function testMcpHandshake(input: unknown): Promise<McpHandshakeResult> {
  const parsed = inputSchema.safeParse(input);
  if (!parsed.success) return { ok: false, error: 'Page not found.' };
  const { org, ws, apiKey } = parsed.data;
  const ctx = await getTenantContext({ org, ws } as TenantParams);
  if (apiKey === '') return { ok: false, error: HANDSHAKE_COPY.keyMissing, field: 'apiKey' };

  const url = new URL(`${internalApiUrl()}/v1/mcp/${ctx.workspace.id}`);
  const client = new Client({ name: 'weir-console-handshake', version: '1.0.0' });
  const transport = new StreamableHTTPClientTransport(url, {
    requestInit: { headers: { Authorization: `Bearer ${apiKey}` } },
  });
  const started = performance.now();
  try {
    await client.connect(transport, { timeout: TIMEOUT_MS });
    const { tools } = await client.listTools({}, { timeout: TIMEOUT_MS });
    return {
      ok: true,
      tools: tools.length,
      ms: Math.max(1, Math.round(performance.now() - started)),
    };
  } catch (error) {
    const status = error instanceof StreamableHTTPError ? error.code : undefined;
    if (status === 401) return { ok: false, error: HANDSHAKE_COPY.unauthorised, field: 'apiKey' };
    if (status === 403) return { ok: false, error: HANDSHAKE_COPY.forbidden, field: 'apiKey' };
    // The error never carries the key: the SDK reports the status and the server's body.
    logger.warn(
      {
        orgId: ctx.org.id,
        workspaceId: ctx.workspace.id,
        status,
        err: { name: (error as Error)?.name },
      },
      'MCP handshake test failed',
    );
    return { ok: false, error: HANDSHAKE_COPY.unreachable };
  } finally {
    await client.close().catch(() => undefined);
  }
}

export type McpClientActionResult<T> =
  | { ok: true; value: T }
  | { ok: false; code: 'not_found' | 'forbidden' | 'conflict' | 'failed'; error: string };

const paramsSchema = z.strictObject({
  org: z.string().min(1).max(100),
  ws: z.string().min(1).max(100),
});

async function runClientAction<T>(
  action: string,
  rawParams: unknown,
  body: (ctx: TenantContext) => Promise<T>,
): Promise<McpClientActionResult<T>> {
  const params = paramsSchema.safeParse(rawParams);
  if (!params.success) return { ok: false, code: 'not_found', error: 'Page not found.' };
  const ctx = await getTenantContext(params.data as TenantParams);
  try {
    return { ok: true, value: await body(ctx) };
  } catch (error) {
    if (isWeirError(error)) {
      if (error.code === 'forbidden') return { ok: false, code: 'forbidden', error: error.detail };
      if (error.code === 'conflict') return { ok: false, code: 'conflict', error: error.detail };
      if (error.code === 'not_found') return { ok: false, code: 'not_found', error: error.detail };
    }
    logger.error(
      { action, orgId: ctx.org.id, err: error instanceof Error ? { name: error.name } : {} },
      'MCP client action failed',
    );
    return { ok: false, code: 'failed', error: 'Something went wrong. Try again in a moment.' };
  }
}

const manager = (ctx: TenantContext) => ({ tenant: ctx.tenant, role: ctx.role });

/** The OAuth clients connected to this workspace, for refreshing the list after a change. */
export async function listMcpOAuthClientsAction(
  params: TenantParams,
): Promise<McpClientActionResult<McpOAuthClientRow[]>> {
  return runClientAction('list_clients', params, (ctx) =>
    listMcpOAuthClients(manager(ctx), ctx.workspace.id),
  );
}

/** Revokes an authorised client's access to this workspace (D-266). */
export async function revokeMcpOAuthClientAction(
  params: TenantParams,
  grantId: string,
): Promise<McpClientActionResult<McpOAuthClientRow>> {
  return runClientAction('revoke_client', params, (ctx) =>
    revokeMcpOAuthClient(manager(ctx), ctx.workspace.id, String(grantId)),
  );
}
