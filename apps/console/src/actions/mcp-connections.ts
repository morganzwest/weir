'use server';

// Developers > Connections server actions (T7.10, outbound MCP connectors). Each re-reads the
// tenant context from the session (D-88) and calls a core service, which authorises
// (`api_keys:manage`, or `contracts:write` for granting tools to an agent) and validates.
// Credentials go straight to the vault through core; they are never logged or returned. Tool
// policies (D-223 to D-228) are saved whole; their preview returns the raw sample to the admin
// only and nothing of it is logged or stored.
//
// OAuth (sign in, D-300): adding such a connection, replacing its client details, or "Sign in" and
// "Reconnect" start a sign-in instead of a test. The sealed pending sign-in goes into an HttpOnly
// cookie; the browser gets only the authorisation server's URL to go to.
//
// Enabling a tool asks a model, after the response, for the palette's summary of it (D-305): once,
// outside the enabling transaction; it never delays or fails enabling, and neither the tool's
// description nor the answer is logged.

import {
  beginMcpSignIn,
  type ConnectorToolSummary,
  createMcpConnection,
  deleteMcpConnection,
  grantReadOnlyTools,
  listConnectorTools,
  listMcpConnections,
  type McpRedactionPreviewResult,
  previewMcpToolRedaction,
  summariseMcpTool,
  testMcpConnection,
  updateMcpConnection,
  updateMcpTool,
  updateMcpToolPolicy,
} from '@weir/core';
import {
  isWeirError,
  type McpConnectionView,
  type McpTestResult,
  Unauthorized,
  ValidationFailed,
} from '@weir/schemas';
import { createLogger } from '@weir/telemetry';
import { cookies } from 'next/headers';
import { after } from 'next/server';
import { z } from 'zod';
import { MCP_SIGN_IN_COOKIE, mcpSignInCookie, mcpSignInRedirectUri } from '../server/mcp-sign-in';
import { providerKeyDeps, replyPreviewDeps } from '../server/model-providers';
import { getSession } from '../server/session';
import { getTenantContext, type TenantContext, type TenantParams } from '../server/tenant-context';

export type McpActionResult<T> =
  | { ok: true; value: T }
  | {
      ok: false;
      code: 'not_found' | 'forbidden' | 'invalid' | 'conflict' | 'failed';
      error: string;
      /**
       * Field messages for the dialog (`name`, `prefix`, `url`, `auth`); tool policies keep the
       * whole path (`redaction.fields.0.path`, `locks.building`).
       */
      fields?: Record<string, string>;
    };

const logger = createLogger({ serviceName: 'weir-console' }).child({
  component: 'mcp-connections-actions',
});

const paramsSchema = z.strictObject({
  org: z.string().min(1).max(100),
  ws: z.string().min(1).max(100),
});

async function run<T>(
  action: string,
  rawParams: unknown,
  body: (ctx: TenantContext) => Promise<T>,
  options: { fullPaths?: boolean } = {},
): Promise<McpActionResult<T>> {
  const params = paramsSchema.safeParse(rawParams);
  if (!params.success) return { ok: false, code: 'not_found', error: 'Page not found.' };
  const ctx = await getTenantContext(params.data as TenantParams);
  try {
    return { ok: true, value: await body(ctx) };
  } catch (error) {
    if (error instanceof ValidationFailed) {
      const fields: Record<string, string> = {};
      for (const issue of error.issues) {
        const [first, second] = issue.path.split('.');
        const key = options.fullPaths
          ? issue.path || 'form'
          : first === 'auth' && second
            ? second
            : first || 'form';
        fields[key] ??= issue.message;
      }
      return { ok: false, code: 'invalid', error: error.detail, fields };
    }
    if (isWeirError(error)) {
      if (error.code === 'forbidden') return { ok: false, code: 'forbidden', error: error.detail };
      if (error.code === 'conflict') return { ok: false, code: 'conflict', error: error.detail };
      if (error.code === 'not_found') return { ok: false, code: 'not_found', error: error.detail };
    }
    logger.error(
      { action, orgId: ctx.org.id, err: error instanceof Error ? { name: error.name } : {} },
      'mcp connections action failed',
    );
    return { ok: false, code: 'failed', error: 'Something went wrong. Try again in a moment.' };
  }
}

const actorOf = (ctx: TenantContext) => ({ tenant: ctx.tenant, role: ctx.role });
const str = (value: unknown) => (typeof value === 'string' ? value : '');
const deps = () => ({ vault: providerKeyDeps().vault });

/**
 * A test's result; for OAuth (sign in), `signIn` holds where to send the browser next (the
 * authorisation server), and `ok` says whether the sign-in could start.
 */
export type McpSaveResult = McpTestResult & { signIn?: { authorizationUrl: string } };

/**
 * Starts an OAuth sign-in for `connectionId`: core discovers the authorisation server and seals
 * the pending sign-in, which goes into this browser's cookie bound to the session.
 */
async function startSignIn(ctx: TenantContext, connectionId: string): Promise<McpSaveResult> {
  const session = await getSession();
  if (!session) throw new Unauthorized('Sign in to continue.');
  const started = await beginMcpSignIn(
    actorOf(ctx),
    ctx.workspace.id,
    connectionId,
    {
      redirectUri: mcpSignInRedirectUri(),
      sessionId: session.session.id,
      orgSlug: ctx.org.slug,
    },
    deps(),
  );
  if (!started.ok) {
    return { ok: false, message: started.message, connection: started.connection };
  }
  (await cookies()).set(
    MCP_SIGN_IN_COOKIE,
    started.pending,
    mcpSignInCookie(new Date(started.expiresAt)),
  );
  const [connection] = (await listMcpConnections(ctx.tenant, ctx.workspace.id)).filter(
    (c) => c.id === connectionId,
  );
  if (!connection) throw new ValidationFailed('The connection could not be found.');
  return {
    ok: true,
    message: 'Continue at the server to sign in.',
    connection,
    signIn: { authorizationUrl: started.authorizationUrl },
  };
}

const signsIn = (input: unknown) =>
  typeof input === 'object' &&
  input !== null &&
  'auth' in input &&
  typeof input.auth === 'object' &&
  input.auth !== null &&
  'kind' in input.auth &&
  input.auth.kind === 'oauth_authorization_code';

/**
 * Adds a connection, then tests it straight away so the tools are listed; OAuth (sign in) starts
 * the sign-in instead, and the callback tests it.
 */
export async function createMcpConnectionAction(
  params: TenantParams,
  input: unknown,
): Promise<McpActionResult<McpSaveResult>> {
  return run('create', params, async (ctx) => {
    const created = await createMcpConnection(
      actorOf(ctx),
      ctx.workspace.id,
      input as never,
      deps(),
    );
    if (created.authKind === 'oauth_authorization_code') return startSignIn(ctx, created.id);
    return testMcpConnection(actorOf(ctx), ctx.workspace.id, created.id, deps());
  });
}

/** "Sign in" and "Reconnect" of an OAuth (sign in) connection (D-300). */
export async function beginMcpSignInAction(
  params: TenantParams,
  connectionId: unknown,
): Promise<McpActionResult<McpSaveResult>> {
  return run('sign in', params, (ctx) => startSignIn(ctx, str(connectionId)));
}

export async function testMcpConnectionAction(
  params: TenantParams,
  connectionId: unknown,
): Promise<McpActionResult<McpTestResult>> {
  return run('test', params, (ctx) =>
    testMcpConnection(actorOf(ctx), ctx.workspace.id, str(connectionId), deps()),
  );
}

/**
 * Renames a connection and/or replaces its credentials (same authentication kind). New
 * credentials are tested straight away, as on create; a rename alone is not re-tested.
 */
export async function updateMcpConnectionAction(
  params: TenantParams,
  connectionId: unknown,
  input: unknown,
): Promise<McpActionResult<McpSaveResult>> {
  return run('update', params, async (ctx) => {
    const id = str(connectionId);
    const updated = await updateMcpConnection(
      actorOf(ctx),
      ctx.workspace.id,
      id,
      input as never,
      deps(),
    );
    const replacing =
      typeof input === 'object' && input !== null && 'auth' in input && input.auth !== undefined;
    if (!replacing) return { connection: updated, ok: true, message: 'Connection updated.' };
    // New client details need a new sign-in (D-300).
    if (signsIn(input)) return startSignIn(ctx, id);
    return testMcpConnection(actorOf(ctx), ctx.workspace.id, id, deps());
  });
}

/** D-305: summarises a tool just enabled, after the response; failures are logged and dropped. */
function summariseAfterEnabling(ctx: TenantContext, connectionId: string, toolName: string) {
  const task = async () => {
    try {
      await summariseMcpTool(
        actorOf(ctx),
        ctx.workspace.id,
        connectionId,
        toolName,
        replyPreviewDeps(),
      );
    } catch (error) {
      logger.warn(
        {
          action: 'tool summary',
          orgId: ctx.org.id,
          err: error instanceof Error ? { name: error.name } : {},
        },
        'mcp tool summary failed',
      );
    }
  };
  try {
    after(task);
  } catch {
    // Outside a request (scripts, tests): run it without waiting.
    void task();
  }
}

export async function updateMcpToolAction(
  params: TenantParams,
  connectionId: unknown,
  toolName: unknown,
  input: unknown,
): Promise<McpActionResult<McpConnectionView>> {
  return run('tool', params, async (ctx) => {
    const view = await updateMcpTool(
      actorOf(ctx),
      ctx.workspace.id,
      str(connectionId),
      str(toolName),
      input as never,
    );
    const enabling =
      typeof input === 'object' && input !== null && 'enabled' in input && input.enabled === true;
    if (enabling) summariseAfterEnabling(ctx, str(connectionId), str(toolName));
    return view;
  });
}

/** Saves a tool's whole policy: redaction, locked arguments, cache time and limits. */
export async function updateMcpToolPolicyAction(
  params: TenantParams,
  connectionId: unknown,
  toolName: unknown,
  input: unknown,
): Promise<McpActionResult<McpConnectionView>> {
  return run(
    'tool policy',
    params,
    (ctx) =>
      updateMcpToolPolicy(
        actorOf(ctx),
        ctx.workspace.id,
        str(connectionId),
        str(toolName),
        input as never,
        deps(),
      ),
    { fullPaths: true },
  );
}

/**
 * Runs draft redaction rules on a pasted sample, or on a live test call of a read-only tool.
 * Nothing is saved; the raw result goes back to this admin only.
 */
export async function previewMcpToolRedactionAction(
  params: TenantParams,
  connectionId: unknown,
  toolName: unknown,
  input: unknown,
): Promise<McpActionResult<McpRedactionPreviewResult>> {
  return run(
    'redaction preview',
    params,
    (ctx) =>
      previewMcpToolRedaction(
        actorOf(ctx),
        ctx.workspace.id,
        str(connectionId),
        str(toolName),
        input as never,
        deps(),
      ),
    { fullPaths: true },
  );
}

export async function deleteMcpConnectionAction(
  params: TenantParams,
  connectionId: unknown,
): Promise<McpActionResult<null>> {
  return run('delete', params, async (ctx) => {
    await deleteMcpConnection(actorOf(ctx), ctx.workspace.id, str(connectionId));
    return null;
  });
}

/** "Grant all read-only tools of this connection" on the agent page. */
export async function grantReadOnlyToolsAction(
  params: TenantParams,
  connectionId: unknown,
  agentId: unknown,
): Promise<McpActionResult<string[]>> {
  return run('grant', params, (ctx) =>
    grantReadOnlyTools(actorOf(ctx), ctx.workspace.id, str(connectionId), str(agentId)),
  );
}

/** The enabled read-only connector tools, by connection, for the agent page. Any member. */
export async function listReadOnlyConnectorToolsAction(
  params: TenantParams,
): Promise<McpActionResult<ConnectorToolSummary[]>> {
  return run('read-only tools', params, async (ctx) =>
    (await listConnectorTools(ctx.tenant, ctx.workspace.id)).filter(
      (tool) => tool.readOnly && tool.risk === 'low',
    ),
  );
}
