// Fastify bootstrap: zod type provider, @fastify/sensible, request spans, problem details, API key
// authentication, routes, and the live hub behind GET /v1/stream.

import sensible from '@fastify/sensible';
import {
  type ApiCaller,
  apiKeyRequestContext,
  authenticateApiKey,
  authenticateCliAccessToken,
  authenticateMcpAccessToken,
  authenticateScimToken,
  authenticateWebhookDelivery,
  cancelRunForKey,
  contractExistsForKey,
  createFlowForKey,
  createNotificationListener,
  decideApprovalForKey,
  exchangeMcpToken,
  getApprovalForKey,
  getEventForKey,
  getFlowForKey,
  getFlowVersionForKey,
  getMe,
  getRunForKey,
  hubspotWorkflowWorkspaceOptions,
  isApiKeyUsable,
  isCliSessionUsable,
  listAgentsForKey,
  listApprovalsForKey,
  listContractsForKey,
  listEventsForKey,
  listFlowsForKey,
  listFlowVersionsForKey,
  listLedgerForKey,
  listMcpToolsForGrant,
  listMcpToolsForKey,
  listRunsForKey,
  listWebchatReplies,
  liveChangesAfter,
  liveHead,
  publishFlowForKey,
  receiveAircallWebhook,
  receiveHubspotAppWebhook,
  receiveHubspotWebhook,
  receiveStripeWebhook,
  receiveWebchatMessage,
  receiveWebhookDelivery,
  recordApiKeyUse,
  recordCliSessionUse,
  recordMcpGrantUse,
  recordScimTokenUse,
  registerMcpClient,
  resolveLiveWorkspace,
  retryRunForKey,
  revokeMcpToken,
  runHubspotCreateEventAction,
  saveFlowDraftForKey,
  secretsVaultFromEnv,
  validateFlowForKey,
  verifyLedgerForKey,
} from '@weir/core';
import { type Clock, publish, systemClock } from '@weir/gateway';
import type { Logger } from '@weir/telemetry';
import Fastify, { type FastifyBaseLogger, LogController } from 'fastify';
import {
  serializerCompiler,
  validatorCompiler,
  type ZodTypeProvider,
} from 'fastify-type-provider-zod';
import { type ApiKeyAuthDeps, registerApiKeyAuth } from './plugins/api-key-auth';
import { registerOpenApi } from './plugins/openapi';
import { registerProblemDetails } from './plugins/problem-details';
import { TokenBuckets } from './plugins/read-rate-limit';
import { registerRequestTracing } from './plugins/request-tracing';
import { type AircallHookRoutesDeps, aircallHookRoutes } from './routes/aircall-hooks';
import { type EventRoutesDeps, eventRoutes } from './routes/events';
import { healthRoutes } from './routes/health';
import { type HookRoutesDeps, hookRoutes } from './routes/hooks';
import {
  type HubspotHookRoutesDeps,
  hubspotHookOrigins,
  hubspotHookRoutes,
} from './routes/hubspot-hooks';
import { type McpRoutesDeps, mcpRoutes } from './routes/mcp';
import { type OAuthRoutesDeps, oauthRoutes } from './routes/oauth';
import { type ScimRoutesDeps, scimRoutes } from './routes/scim';
import { DEFAULT_STREAM_LIMITS, type StreamLimits, streamRoutes } from './routes/stream';
import { type StripeHookRoutesDeps, stripeHookRoutes } from './routes/stripe-hooks';
import { type V1RoutesDeps, v1Routes } from './routes/v1';
import { type HubDeps, type HubOptions, LiveHub } from './sse/hub';
import {
  betterAuthSessionLookup,
  noSessions,
  type SessionAuthConfig,
  type SessionLookup,
} from './sse/session';

/** What the live stream needs from core (D-90). */
interface LiveDeps {
  createListener: HubDeps['createListener'];
  head: HubDeps['head'];
  changesAfter: HubDeps['changesAfter'];
  session: SessionLookup;
  resolveWorkspace: typeof resolveLiveWorkspace;
  isKeyUsable: (key: ApiCaller) => Promise<boolean>;
}

/** Collaborators of the routes. Production uses core and the gateway; contract tests pass fakes. */
export type ApiDeps = ApiKeyAuthDeps &
  EventRoutesDeps &
  V1RoutesDeps &
  Omit<McpRoutesDeps, 'serverVersion' | 'oauth'> &
  OAuthRoutesDeps &
  ScimRoutesDeps &
  LiveDeps &
  Omit<HookRoutesDeps, 'now'> &
  Pick<HubspotHookRoutesDeps, 'receiveHubspot' | 'hubspotApp'> &
  Pick<StripeHookRoutesDeps, 'receiveStripe'> &
  Pick<AircallHookRoutesDeps, 'receiveAircall'>;

/** How long a client may take to send a whole request, body included. */
const REQUEST_TIMEOUT_MS = 30_000;
/** How often Node looks for requests past that time (its own default is 30 seconds). */
const REQUEST_TIMEOUT_CHECK_MS = 5_000;

export type BuildServerOptions = {
  logger: Logger;
  /** Defaults to the system clock. */
  clock?: Clock;
  /** Console session cookies on the live stream (BETTER_AUTH_URL and _SECRET); off when absent. */
  sessionAuth?: SessionAuthConfig | null;
  /** Live stream limits (defaults in routes/stream.ts). */
  streamLimits?: Partial<StreamLimits>;
  /** Hub timings (tests). */
  hubOptions?: HubOptions;
  /** Time to receive a whole request (tests). Answers, such as the live stream, may take longer. */
  requestTimeoutMs?: number;
  /** Replaces individual collaborators (tests). */
  deps?: Partial<ApiDeps>;
  /** Public base URL in the OpenAPI document (WEIR_API_PUBLIC_URL); the OAuth issuer (D-263). */
  publicUrl?: string;
  /** The console's public origin, for the MCP OAuth consent screen; null turns OAuth off. */
  consoleUrl?: string | null;
  /** Build version reported by the MCP server (WEIR_VERSION). */
  version?: string;
  /** D-313: the HubSpot app's client secret (WEIR_HUBSPOT_CLIENT_SECRET); null turns its routes off. */
  hubspotClientSecret?: string | null;
};

/** D-313: Weir's HubSpot app endpoints with the app's client secret bound. */
function hubspotAppDeps(clock: Clock, clientSecret: string | null): ApiDeps['hubspotApp'] {
  if (!clientSecret) return null;
  return {
    receiveWebhook: (call) => receiveHubspotAppWebhook({ ...call, clientSecret }),
    createEvent: (call) => runHubspotCreateEventAction({ ...call, clientSecret }, { clock }),
    workspaceOptions: (call) => hubspotWorkflowWorkspaceOptions({ ...call, clientSecret }),
  };
}

function defaultDeps(
  clock: Clock,
  session: SessionLookup,
  hubspotClientSecret: string | null,
): ApiDeps {
  return {
    // API keys, and Weir CLI access tokens acting as their person (D-345).
    authenticate: async (secret) => {
      if (!secret.startsWith('wat_')) return authenticateApiKey(secret, clock);
      const result = await authenticateCliAccessToken(secret, clock);
      return result.ok ? { ok: true, key: result.session } : result;
    },
    recordUse: (key) =>
      key.kind === 'cli'
        ? recordCliSessionUse(key, clock.now())
        : recordApiKeyUse(key, clock.now()),
    getMe,
    requestContext: (key) => apiKeyRequestContext(key, 'api'),
    publish: (tenant, input) => publish(tenant, input, { clock }),
    // HTTP API v1 reads and actions, acting as the key (D-161).
    listRuns: listRunsForKey,
    getRun: getRunForKey,
    cancelRun: (key, id) => cancelRunForKey(key, id, { now: () => clock.now() }),
    retryRun: (key, id) => retryRunForKey(key, id, { now: () => clock.now() }),
    getEvent: getEventForKey,
    listApprovals: listApprovalsForKey,
    decideApproval: (key, id, input) =>
      decideApprovalForKey(key, id, input, { now: () => clock.now() }),
    listLedger: listLedgerForKey,
    verifyLedger: verifyLedgerForKey,
    contractExists: contractExistsForKey,
    // Events list, approval, contracts, agents and flows for the SDK and CLI (D-342).
    listEvents: listEventsForKey,
    getApproval: getApprovalForKey,
    listContracts: listContractsForKey,
    listAgents: listAgentsForKey,
    listFlows: listFlowsForKey,
    getFlow: getFlowForKey,
    listFlowVersions: listFlowVersionsForKey,
    getFlowVersion: getFlowVersionForKey,
    createFlow: (key, input) => createFlowForKey(key, input as never),
    saveFlowDraft: (key, id, input) => saveFlowDraftForKey(key, id, input as never),
    validateFlow: validateFlowForKey,
    publishFlow: publishFlowForKey,
    readBuckets: new TokenBuckets(() => clock.now()),
    // Workspace MCP server (T7.8, D-164) and its OAuth (D-263 to D-265).
    // A CLI token never reaches here (/mcp refuses it, D-345); refused again if it did.
    listMcpTools: async (key) => (key.kind === 'cli' ? [] : listMcpToolsForKey(key)),
    listMcpToolsForGrant,
    authenticateMcpToken: (token) => authenticateMcpAccessToken(token, clock),
    recordMcpGrantUse: (grant) => recordMcpGrantUse(grant, clock.now()),
    registerMcpClient: (body) => registerMcpClient(body, { now: () => clock.now() }),
    exchangeMcpToken: (form, auth) => exchangeMcpToken(form, auth, { now: () => clock.now() }),
    revokeMcpToken: (form, auth) => revokeMcpToken(form, auth, { now: () => clock.now() }),
    oauthBuckets: new TokenBuckets(() => clock.now()),
    createListener: (events) => createNotificationListener(events),
    head: liveHead,
    changesAfter: liveChangesAfter,
    session,
    resolveWorkspace: resolveLiveWorkspace,
    isKeyUsable: (key) =>
      key.kind === 'cli' ? isCliSessionUsable(key, clock.now()) : isApiKeyUsable(key, clock.now()),
    // Web chat channels (D-124): the vault opens endpoint secrets; created on first use.
    authenticateHook: (input) => authenticateWebhookDelivery({ ...input, vault: hookVault() }),
    receiveWebchat: (webhook, body) => receiveWebchatMessage(webhook, body, { clock }),
    // Plain webhooks (T7.7, D-165).
    receiveWebhook: (webhook, raw, signedAt) =>
      receiveWebhookDelivery(webhook, raw, signedAt, { clock }),
    listReplies: listWebchatReplies,
    // HubSpot webhooks (D-238): the vault opens the app's client secret.
    receiveHubspot: (input) => receiveHubspotWebhook({ ...input, vault: hookVault() }),
    // Weir's HubSpot app (D-313): signed with the app's client secret, not a pasted one.
    hubspotApp: hubspotAppDeps(clock, hubspotClientSecret),
    // Stripe webhooks (D-350): the vault opens the endpoint's signing secret.
    receiveStripe: (input) => receiveStripeWebhook({ ...input, vault: hookVault() }),
    // Aircall webhooks (D-351): the vault opens the webhook's token.
    receiveAircall: (input) => receiveAircallWebhook({ ...input, vault: hookVault() }, { clock }),
    // SCIM 2.0 (T7.4, ADR 0003).
    authenticateScim: (secret) => authenticateScimToken(secret, clock.now()),
    recordScimUse: (principal) => recordScimTokenUse(principal, clock.now()),
  };
}

let vault: ReturnType<typeof secretsVaultFromEnv> | null = null;
const hookVault = () => {
  vault ??= secretsVaultFromEnv(process.env);
  return vault;
};

export async function buildServer({
  logger,
  clock = systemClock,
  sessionAuth = null,
  streamLimits,
  hubOptions,
  requestTimeoutMs = REQUEST_TIMEOUT_MS,
  deps,
  publicUrl = 'https://api.weir.morganwest.me',
  consoleUrl = null,
  version = '1.0.0',
  hubspotClientSecret = null,
}: BuildServerOptions) {
  const session = sessionAuth
    ? betterAuthSessionLookup(sessionAuth, logger as FastifyBaseLogger)
    : noSessions;
  const resolved: ApiDeps = { ...defaultDeps(clock, session, hubspotClientSecret), ...deps };
  const app = Fastify({
    loggerInstance: logger as FastifyBaseLogger,
    // The access log is written by the request tracing hooks (route pattern only, no raw URL).
    logController: new LogController({ disableRequestLogging: true }),
    // Caddy terminates TLS in front of the api (SPEC §7.1).
    trustProxy: true,
    bodyLimit: 1_048_576,
    requestTimeout: requestTimeoutMs,
    http: {
      // Node's default is 60 seconds, and a longer limit for the headers than for the whole request
      // would leave the body without the shorter one.
      headersTimeout: requestTimeoutMs,
      connectionsCheckingInterval: Math.min(REQUEST_TIMEOUT_CHECK_MS, requestTimeoutMs),
    },
  }).withTypeProvider<ZodTypeProvider>();

  app.setValidatorCompiler(validatorCompiler);
  app.setSerializerCompiler(serializerCompiler);

  registerRequestTracing(app);
  registerProblemDetails(app);
  registerApiKeyAuth(app, resolved);
  await app.register(sensible);
  await registerOpenApi(app, { serverUrl: publicUrl, version: '1.0.0' });
  await app.register(healthRoutes);
  await app.register(eventRoutes(resolved));
  await app.register(v1Routes(resolved));
  await app.register(
    mcpRoutes({ ...resolved, serverVersion: version, oauth: consoleUrl !== null }),
  );
  await app.register(oauthRoutes(resolved, { issuer: publicUrl, consoleUrl }));
  await app.register(hookRoutes({ ...resolved, now: () => clock.now() }));
  await app.register(
    hubspotHookRoutes({
      receiveHubspot: resolved.receiveHubspot,
      hubspotApp: resolved.hubspotApp,
      hookOrigins: hubspotHookOrigins(publicUrl),
      now: () => clock.now(),
    }),
  );
  await app.register(
    stripeHookRoutes({ receiveStripe: resolved.receiveStripe, now: () => clock.now() }),
  );
  await app.register(
    aircallHookRoutes({ receiveAircall: resolved.receiveAircall, now: () => clock.now() }),
  );
  await app.register(scimRoutes({ ...resolved, publicUrl, now: () => clock.now() }), {
    prefix: '/scim/v2',
  });

  const hub = new LiveHub(
    {
      createListener: resolved.createListener,
      head: resolved.head,
      changesAfter: resolved.changesAfter,
      logger: app.log,
    },
    hubOptions,
  );
  app.decorate('liveHub', hub);
  // Open streams never finish on their own: end them first so close() can drain the server.
  app.addHook('preClose', async () => {
    await hub.close();
  });
  await app.register(
    streamRoutes({
      ...resolved,
      hub,
      consoleOrigin: sessionAuth ? new URL(sessionAuth.baseUrl).origin : null,
      now: () => clock.now(),
      limits: { ...DEFAULT_STREAM_LIMITS, ...streamLimits },
    }),
  );

  return app;
}

declare module 'fastify' {
  interface FastifyInstance {
    /** The SSE hub behind GET /v1/stream (D-90). */
    liveHub: LiveHub;
  }
}
