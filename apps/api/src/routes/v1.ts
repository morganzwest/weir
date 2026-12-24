// HTTP API v1 routes besides POST /v1/events (SPEC §8, FR-20, FR-75, FR-82, FR-90..92, FR-112,
// D-39, D-41, D-87, D-132, D-161, D-342): runs, events, approvals, the ledger, contract calls, and
// the flows, contracts and agents the SDK and CLI read and write. Each
// route names its API key scope, declares its operation and every response for the OpenAPI
// document, and maps the request to one core service acting as the key. Errors are problem
// details rendered by the error handler.

import type {
  ApiApprovalListInput,
  ApiCaller,
  ApiEventListInput,
  ApiLedgerListInput,
  ApiRunListInput,
  DecidedApproval,
  RunActionResult,
} from '@weir/core';
import { blockedError } from '@weir/gateway';
import {
  API_CURSOR_INVALID,
  type ApiAgentList,
  type ApiApproval,
  type ApiApprovalPage,
  type ApiContractList,
  type ApiEventPage,
  type ApiFlowDetail,
  type ApiFlowList,
  type ApiFlowValidation,
  type ApiFlowVersion,
  type ApiFlowVersionDetail,
  type ApiLedgerPage,
  type ApiMe,
  type ApiPublishedFlow,
  type ApiRunDetail,
  type ApiRunPage,
  apiAgentListSchema,
  apiApprovalListQuerySchema,
  apiApprovalPageSchema,
  apiApprovalSchema,
  apiContractListSchema,
  apiContractNotFound,
  apiContractParamsSchema,
  apiCreateFlowBodySchema,
  apiDecideApprovalBodySchema,
  apiDecidedApprovalSchema,
  apiEventDetailSchema,
  apiEventListQuerySchema,
  apiEventPageSchema,
  apiFlowDetailSchema,
  apiFlowListQuerySchema,
  apiFlowListSchema,
  apiFlowValidationSchema,
  apiFlowVersionDetailSchema,
  apiFlowVersionListSchema,
  apiFlowVersionParamsSchema,
  apiLedgerListQuerySchema,
  apiLedgerPageSchema,
  apiLedgerVerificationSchema,
  apiMeSchema,
  apiPublishedFlowSchema,
  apiPublishFlowBodySchema,
  apiRunActionSchema,
  apiRunDetailSchema,
  apiRunListQuerySchema,
  apiRunPageSchema,
  apiSaveFlowDraftBodySchema,
  apiValidateFlowBodySchema,
  decodeSeqCursor,
  decodeTimeCursor,
  eventDataSchema,
  type LedgerVerification,
  NotFound,
  problemDetailsSchema,
  publishEventAcceptedSchema,
  publishEventHeadersSchema,
  type TimeCursor,
  typeIdParams,
  type WeirEvent,
} from '@weir/schemas';
import type { FastifyRequest } from 'fastify';
import type { FastifyPluginAsyncZod } from 'fastify-type-provider-zod';
import {
  enforceReadRateLimit,
  type ReadRateLimitKind,
  type TokenBuckets,
} from '../plugins/read-rate-limit';
import { type EventRoutesDeps, requireJsonBody, setRateLimitHeaders } from './events';

declare module 'fastify' {
  interface FastifyContextConfig {
    /** The in-process bucket of a non-publishing /v1 route (D-192); publishing uses the gateway. */
    readRateLimit?: ReadRateLimitKind;
  }
}

/** What the v1 routes need from core; contract tests pass fakes. */
export interface V1RoutesDeps extends EventRoutesDeps {
  listRuns: (key: ApiCaller, input: ApiRunListInput) => Promise<ApiRunPage>;
  getRun: (key: ApiCaller, id: string) => Promise<ApiRunDetail>;
  cancelRun: (key: ApiCaller, id: string) => Promise<RunActionResult>;
  retryRun: (key: ApiCaller, id: string) => Promise<RunActionResult>;
  getEvent: (key: ApiCaller, id: string) => Promise<{ event: WeirEvent; runs: { id: string }[] }>;
  listApprovals: (key: ApiCaller, input: ApiApprovalListInput) => Promise<ApiApprovalPage>;
  decideApproval: (
    key: ApiCaller,
    id: string,
    input: { decision: 'approved' | 'rejected'; comment?: string | undefined },
  ) => Promise<DecidedApproval>;
  listLedger: (key: ApiCaller, input: ApiLedgerListInput) => Promise<ApiLedgerPage>;
  verifyLedger: (key: ApiCaller) => Promise<LedgerVerification & { recordedSeq: number | null }>;
  /** `GET /v1/me` (D-345). */
  getMe: (key: ApiCaller) => Promise<ApiMe>;
  contractExists: (key: ApiCaller, name: string) => Promise<boolean>;
  listEvents: (key: ApiCaller, input: ApiEventListInput) => Promise<ApiEventPage>;
  getApproval: (key: ApiCaller, id: string) => Promise<ApiApproval>;
  listContracts: (key: ApiCaller) => Promise<ApiContractList>;
  listAgents: (key: ApiCaller) => Promise<ApiAgentList>;
  listFlows: (
    key: ApiCaller,
    input: { status: 'all' | 'active' | 'paused' | 'draft'; search?: string | undefined },
  ) => Promise<ApiFlowList>;
  getFlow: (key: ApiCaller, id: string) => Promise<ApiFlowDetail>;
  listFlowVersions: (key: ApiCaller, id: string) => Promise<{ items: ApiFlowVersion[] }>;
  getFlowVersion: (key: ApiCaller, id: string, version: number) => Promise<ApiFlowVersionDetail>;
  createFlow: (
    key: ApiCaller,
    input: { name: string; description?: string | undefined; draft: unknown },
  ) => Promise<ApiFlowDetail>;
  saveFlowDraft: (
    key: ApiCaller,
    id: string,
    input: {
      expectedRevision: number;
      draft: unknown;
      name?: string | undefined;
      description?: string | undefined;
    },
  ) => Promise<ApiFlowDetail>;
  validateFlow: (
    key: ApiCaller,
    input: { draft: Record<string, unknown>; flowId?: string | undefined },
  ) => Promise<ApiFlowValidation>;
  publishFlow: (
    key: ApiCaller,
    id: string,
    input: { expectedRevision: number; note: string },
  ) => Promise<ApiPublishedFlow>;
  /** Buckets of the non-publishing routes (D-192), on the server's clock. */
  readBuckets: TokenBuckets;
}

const problem = (description: string) => problemDetailsSchema.describe(description);

const AUTH_RESPONSES = (scope: string) => ({
  401: problem('No API key, or the key is not valid, revoked or expired'),
  403: problem(`The API key does not have the ${scope} scope`),
});

const BAD_REQUEST = { 400: problem('The query, path or body is not valid') };

const TOO_MANY = {
  429: problem('This API key made too many requests; wait for Retry-After seconds'),
};

/** The onRequest hook guarantees a key on every route here; this only satisfies the types. */
function keyOf(request: FastifyRequest): ApiCaller {
  const key = request.apiKey;
  if (!key) throw new Error('API key authentication did not run.');
  return key;
}

function timeCursor(
  request: FastifyRequest,
  cursor: string | undefined,
  prefix: string,
): TimeCursor | null {
  if (cursor === undefined) return null;
  const decoded = decodeTimeCursor(cursor, prefix);
  if (!decoded) throw request.server.httpErrors.badRequest(API_CURSOR_INVALID);
  return decoded;
}

const runIdParams = typeIdParams('run', 'The run ID (run_…)');
const flowIdParams = typeIdParams('flw', 'The flow ID (flw_…)');

const FLOW_WRITE_RESPONSES = {
  ...BAD_REQUEST,
  415: problem('The body is not application/json'),
  422: problem('The draft, name or note is not valid; errors lists each field'),
  ...TOO_MANY,
};

const v1RouteSchemas = {
  getMe: {
    operationId: 'getMe',
    summary: 'Who am I',
    description:
      'The credential that made the request: an API key with its name and expiry, or a person signed in through the Weir CLI with their role. Also the organisation, the workspace and the scopes the credential can use now. Needs no scope.',
    tags: ['Account'],
    security: [{ bearerAuth: [] }],
    response: {
      200: apiMeSchema,
      401: problem('No API key or access token, or it is not valid, revoked or expired'),
      ...TOO_MANY,
    },
  },
  listRuns: {
    operationId: 'listRuns',
    summary: 'List runs',
    description:
      'Runs of the key’s workspace, newest first. Pass nextCursor back as cursor for the next page.',
    tags: ['Runs'],
    security: [{ bearerAuth: [] }],
    querystring: apiRunListQuerySchema,
    response: {
      200: apiRunPageSchema.describe('A page of runs'),
      ...BAD_REQUEST,
      ...AUTH_RESPONSES('runs:read'),
      ...TOO_MANY,
    },
  },
  getRun: {
    operationId: 'getRun',
    summary: 'Get a run',
    description: 'The run with its steps, their inputs, outputs and logs.',
    tags: ['Runs'],
    security: [{ bearerAuth: [] }],
    params: runIdParams,
    response: {
      200: apiRunDetailSchema.describe('The run with its steps'),
      ...BAD_REQUEST,
      ...AUTH_RESPONSES('runs:read'),
      ...TOO_MANY,
      404: problem('No such run in this workspace'),
    },
  },
  retryRun: {
    operationId: 'retryRun',
    summary: 'Retry a run',
    description: 'Resumes a failed run from the failed step.',
    tags: ['Runs'],
    security: [{ bearerAuth: [] }],
    params: runIdParams,
    response: {
      200: apiRunActionSchema.describe('The run is running again'),
      ...BAD_REQUEST,
      ...AUTH_RESPONSES('runs:write'),
      ...TOO_MANY,
      404: problem('No such run in this workspace'),
      409: problem('The run has not failed, or cannot be retried'),
    },
  },
  cancelRun: {
    operationId: 'cancelRun',
    summary: 'Cancel a run',
    description:
      'Cancels a queued, running or waiting run. A pending approval of the run is withdrawn.',
    tags: ['Runs'],
    security: [{ bearerAuth: [] }],
    params: runIdParams,
    response: {
      200: apiRunActionSchema.describe('The run is cancelled'),
      ...BAD_REQUEST,
      ...AUTH_RESPONSES('runs:write'),
      ...TOO_MANY,
      404: problem('No such run in this workspace'),
      409: problem('The run has already finished'),
    },
  },
  getEvent: {
    operationId: 'getEvent',
    summary: 'Get an event',
    description: 'A stored event, accepted or blocked, with its checks and the runs it started.',
    tags: ['Events'],
    security: [{ bearerAuth: [] }],
    params: typeIdParams('evt', 'The event ID (evt_…)'),
    response: {
      200: apiEventDetailSchema.describe('The event and the runs it started'),
      ...BAD_REQUEST,
      ...AUTH_RESPONSES('runs:read'),
      ...TOO_MANY,
      404: problem('No such event in this workspace'),
    },
  },
  listApprovals: {
    operationId: 'listApprovals',
    summary: 'List approvals',
    description:
      'Approvals of the key’s workspace, newest first. Needs runs:read or approvals:write.',
    tags: ['Approvals'],
    security: [{ bearerAuth: [] }],
    querystring: apiApprovalListQuerySchema,
    response: {
      200: apiApprovalPageSchema.describe('A page of approvals'),
      ...BAD_REQUEST,
      ...AUTH_RESPONSES('runs:read or approvals:write'),
      ...TOO_MANY,
    },
  },
  decideApproval: {
    operationId: 'decideApproval',
    summary: 'Approve or reject',
    description:
      'Decides a pending approval and resumes its run. API keys decide only approvals whose step asks for an approver; admin and owner approvals need a person in the console. Rejecting needs a comment.',
    tags: ['Approvals'],
    security: [{ bearerAuth: [] }],
    params: typeIdParams('apr', 'The approval ID (apr_…)'),
    body: apiDecideApprovalBodySchema,
    response: {
      200: apiDecidedApprovalSchema.describe('The decision was recorded and the run resumed'),
      ...BAD_REQUEST,
      401: problem('No API key, or the key is not valid, revoked or expired'),
      403: problem(
        'The API key does not have the approvals:write scope, or the approval needs an admin or owner',
      ),
      404: problem('No such approval in this workspace'),
      409: problem('Already decided or withdrawn, or the run is no longer waiting for it'),
      415: problem('The body is not application/json'),
      422: problem('A reject without a comment, or a comment that is too long'),
      ...TOO_MANY,
    },
  },
  listLedger: {
    operationId: 'listLedger',
    summary: 'List ledger entries',
    description:
      'Audit ledger entries with their hashes, oldest first by seq. Pass nextCursor back as cursor to continue after the last entry.',
    tags: ['Ledger'],
    security: [{ bearerAuth: [] }],
    querystring: apiLedgerListQuerySchema,
    response: {
      200: apiLedgerPageSchema.describe('A page of ledger entries'),
      ...BAD_REQUEST,
      ...AUTH_RESPONSES('ledger:read'),
      ...TOO_MANY,
    },
  },
  verifyLedger: {
    operationId: 'verifyLedger',
    summary: 'Verify the ledger',
    description:
      'Recomputes the hash chain of the workspace and records the result as a ledger.verified entry. At most 6 verifications an hour per workspace.',
    tags: ['Ledger'],
    security: [{ bearerAuth: [] }],
    response: {
      200: apiLedgerVerificationSchema.describe('The verification result'),
      ...AUTH_RESPONSES('ledger:read'),
      409: problem('A verification of this workspace is already running'),
      429: problem(
        'The workspace’s ledger was verified 6 times in the last hour; wait for Retry-After seconds',
      ),
    },
  },
  listEvents: {
    operationId: 'listEvents',
    summary: 'List events',
    description:
      'Accepted and blocked events of the key’s workspace, newest first, without their data. Get an event for its data.',
    tags: ['Events'],
    security: [{ bearerAuth: [] }],
    querystring: apiEventListQuerySchema,
    response: {
      200: apiEventPageSchema.describe('A page of events'),
      ...BAD_REQUEST,
      ...AUTH_RESPONSES('runs:read'),
      ...TOO_MANY,
    },
  },
  getApproval: {
    operationId: 'getApproval',
    summary: 'Get an approval',
    description: 'One approval. Needs runs:read or approvals:write.',
    tags: ['Approvals'],
    security: [{ bearerAuth: [] }],
    params: typeIdParams('apr', 'The approval ID (apr_…)'),
    response: {
      200: apiApprovalSchema.describe('The approval'),
      ...BAD_REQUEST,
      ...AUTH_RESPONSES('runs:read or approvals:write'),
      ...TOO_MANY,
      404: problem('No such approval in this workspace'),
    },
  },
  listContracts: {
    operationId: 'listContracts',
    summary: 'List contracts',
    description:
      'Contracts with their live version and input JSON Schema, by name. With flows:read every contract; with only contracts:call the active contracts the key may call.',
    tags: ['Contracts'],
    security: [{ bearerAuth: [] }],
    response: {
      200: apiContractListSchema.describe('The contracts'),
      ...AUTH_RESPONSES('flows:read or contracts:call'),
      ...TOO_MANY,
    },
  },
  listAgents: {
    operationId: 'listAgents',
    summary: 'List agents',
    description:
      'Agents with their model and granted contracts, by name. Prompts stay in the console.',
    tags: ['Agents'],
    security: [{ bearerAuth: [] }],
    response: {
      200: apiAgentListSchema.describe('The agents'),
      ...AUTH_RESPONSES('flows:read'),
      ...TOO_MANY,
    },
  },
  listFlows: {
    operationId: 'listFlows',
    summary: 'List flows',
    description: 'Flows of the key’s workspace, most recently updated first.',
    tags: ['Flows'],
    security: [{ bearerAuth: [] }],
    querystring: apiFlowListQuerySchema,
    response: {
      200: apiFlowListSchema.describe('The flows'),
      ...BAD_REQUEST,
      ...AUTH_RESPONSES('flows:read'),
      ...TOO_MANY,
    },
  },
  getFlow: {
    operationId: 'getFlow',
    summary: 'Get a flow',
    description:
      'A flow with its draft. Send draftRevision back as expectedRevision to save or publish.',
    tags: ['Flows'],
    security: [{ bearerAuth: [] }],
    params: flowIdParams,
    response: {
      200: apiFlowDetailSchema.describe('The flow and its draft'),
      ...BAD_REQUEST,
      ...AUTH_RESPONSES('flows:read'),
      ...TOO_MANY,
      404: problem('No such flow in this workspace'),
    },
  },
  listFlowVersions: {
    operationId: 'listFlowVersions',
    summary: 'List flow versions',
    description: 'Published versions of a flow, newest first.',
    tags: ['Flows'],
    security: [{ bearerAuth: [] }],
    params: flowIdParams,
    response: {
      200: apiFlowVersionListSchema.describe('The versions'),
      ...BAD_REQUEST,
      ...AUTH_RESPONSES('flows:read'),
      ...TOO_MANY,
      404: problem('No such flow in this workspace'),
    },
  },
  getFlowVersion: {
    operationId: 'getFlowVersion',
    summary: 'Get a flow version',
    description: 'One published version with its definition.',
    tags: ['Flows'],
    security: [{ bearerAuth: [] }],
    params: apiFlowVersionParamsSchema,
    response: {
      200: apiFlowVersionDetailSchema.describe('The version and its definition'),
      ...BAD_REQUEST,
      ...AUTH_RESPONSES('flows:read'),
      ...TOO_MANY,
      404: problem('No such flow or version in this workspace'),
    },
  },
  createFlow: {
    operationId: 'createFlow',
    summary: 'Create a flow',
    description: 'Creates a flow as a draft. Publish it to start routing events to it.',
    tags: ['Flows'],
    security: [{ bearerAuth: [] }],
    body: apiCreateFlowBodySchema,
    response: {
      201: apiFlowDetailSchema.describe('The new draft flow'),
      ...AUTH_RESPONSES('flows:write'),
      ...FLOW_WRITE_RESPONSES,
    },
  },
  saveFlowDraft: {
    operationId: 'saveFlowDraft',
    summary: 'Save a flow draft',
    description:
      'Replaces the draft, and the name or description when given. Fails with 409 if someone saved since you read draftRevision.',
    tags: ['Flows'],
    security: [{ bearerAuth: [] }],
    params: flowIdParams,
    body: apiSaveFlowDraftBodySchema,
    response: {
      200: apiFlowDetailSchema.describe('The flow with the saved draft'),
      ...AUTH_RESPONSES('flows:write'),
      ...FLOW_WRITE_RESPONSES,
      404: problem('No such flow in this workspace'),
      409: problem('Someone saved a newer draft; get the flow again'),
    },
  },
  validateFlow: {
    operationId: 'validateFlow',
    summary: 'Validate a flow draft',
    description:
      'Checks a draft against the workspace (contracts, agents, connections) as publishing would. Stores nothing.',
    tags: ['Flows'],
    security: [{ bearerAuth: [] }],
    body: apiValidateFlowBodySchema,
    response: {
      200: apiFlowValidationSchema.describe('Errors block publishing; warnings do not'),
      ...AUTH_RESPONSES('flows:write'),
      ...FLOW_WRITE_RESPONSES,
      404: problem('No such flow in this workspace'),
    },
  },
  publishFlow: {
    operationId: 'publishFlow',
    summary: 'Publish a flow',
    description:
      'Publishes the saved draft as the next immutable version. Runs in flight keep their version.',
    tags: ['Flows'],
    security: [{ bearerAuth: [] }],
    params: flowIdParams,
    body: apiPublishFlowBodySchema,
    response: {
      200: apiPublishedFlowSchema.describe('The flow and the version just published'),
      ...AUTH_RESPONSES('flows:publish'),
      ...FLOW_WRITE_RESPONSES,
      404: problem('No such flow in this workspace'),
      409: problem('The draft changed since you read it, or it is the same as the live version'),
    },
  },
  callContract: {
    operationId: 'callContract',
    summary: 'Call a contract',
    description:
      'Publishes an event named after the contract with the body as its data. The gateway validates the data against the contract schema and checks the key may call it.',
    tags: ['Contracts'],
    security: [{ bearerAuth: [] }],
    params: apiContractParamsSchema,
    headers: publishEventHeadersSchema,
    body: eventDataSchema.describe('The contract data'),
    response: {
      202: publishEventAcceptedSchema.describe(
        'Accepted: the event, the runs it started and every check',
      ),
      ...BAD_REQUEST,
      ...AUTH_RESPONSES('contracts:call'),
      404: problem('This workspace has no contract with that name'),
      415: problem('The body is not application/json'),
      422: problem(
        'A gateway check blocked the call (for example the data does not match the contract, or the key may not call it)',
      ),
      429: problem('The Rate limit check blocked the call; wait for Retry-After seconds'),
    },
  },
} as const;

export function v1Routes(deps: V1RoutesDeps): FastifyPluginAsyncZod {
  return async (app) => {
    // After authentication (onRequest) and validation, before the handler touches the database.
    app.addHook('preHandler', async (request, reply) => {
      const kind = request.routeOptions.config.readRateLimit;
      if (kind === undefined) return;
      const key = keyOf(request);
      enforceReadRateLimit(deps.readBuckets, reply, kind, {
        keyId: key.id,
        workspaceId: key.workspaceId,
      });
    });

    app.get(
      '/v1/me',
      {
        config: { apiKeyScope: 'any', readRateLimit: 'read' },
        schema: v1RouteSchemas.getMe,
      },
      async (request) => deps.getMe(keyOf(request)),
    );

    app.get(
      '/v1/runs',
      {
        config: { apiKeyScope: 'runs:read', readRateLimit: 'read' },
        schema: v1RouteSchemas.listRuns,
      },
      async (request) => {
        const { cursor, ...query } = request.query;
        return deps.listRuns(keyOf(request), {
          ...query,
          cursor: timeCursor(request, cursor, 'run'),
        });
      },
    );

    app.get(
      '/v1/runs/:id',
      {
        config: { apiKeyScope: 'runs:read', readRateLimit: 'read' },
        schema: v1RouteSchemas.getRun,
      },
      async (request) => deps.getRun(keyOf(request), request.params.id),
    );

    app.post(
      '/v1/runs/:id/retry',
      {
        config: { apiKeyScope: 'runs:write', readRateLimit: 'read' },
        schema: v1RouteSchemas.retryRun,
      },
      async (request) => deps.retryRun(keyOf(request), request.params.id),
    );

    app.post(
      '/v1/runs/:id/cancel',
      {
        config: { apiKeyScope: 'runs:write', readRateLimit: 'read' },
        schema: v1RouteSchemas.cancelRun,
      },
      async (request) => deps.cancelRun(keyOf(request), request.params.id),
    );

    app.get(
      '/v1/events/:id',
      {
        config: { apiKeyScope: 'runs:read', readRateLimit: 'read' },
        schema: v1RouteSchemas.getEvent,
      },
      async (request) => deps.getEvent(keyOf(request), request.params.id),
    );

    app.get(
      '/v1/approvals',
      {
        config: { apiKeyScope: ['runs:read', 'approvals:write'], readRateLimit: 'read' },
        schema: v1RouteSchemas.listApprovals,
      },
      async (request) => {
        const { cursor, ...query } = request.query;
        return deps.listApprovals(keyOf(request), {
          ...query,
          cursor: timeCursor(request, cursor, 'apr'),
        });
      },
    );

    app.post(
      '/v1/approvals/:id',
      {
        config: { apiKeyScope: 'approvals:write', readRateLimit: 'read' },
        schema: v1RouteSchemas.decideApproval,
        preValidation: requireJsonBody(app.httpErrors),
      },
      async (request) => deps.decideApproval(keyOf(request), request.params.id, request.body),
    );

    app.get(
      '/v1/ledger',
      {
        config: { apiKeyScope: 'ledger:read', readRateLimit: 'read' },
        schema: v1RouteSchemas.listLedger,
      },
      async (request) => {
        const { cursor, ...query } = request.query;
        let afterSeq: number | null = null;
        if (cursor !== undefined) {
          afterSeq = decodeSeqCursor(cursor);
          if (afterSeq === null) throw app.httpErrors.badRequest(API_CURSOR_INVALID);
        }
        return deps.listLedger(keyOf(request), { ...query, afterSeq });
      },
    );

    app.post(
      '/v1/ledger/verify',
      {
        config: { apiKeyScope: 'ledger:read', readRateLimit: 'verify' },
        schema: v1RouteSchemas.verifyLedger,
      },
      async (request) => deps.verifyLedger(keyOf(request)),
    );

    app.get(
      '/v1/events',
      {
        config: { apiKeyScope: 'runs:read', readRateLimit: 'read' },
        schema: v1RouteSchemas.listEvents,
      },
      async (request) => {
        const { cursor, ...query } = request.query;
        return deps.listEvents(keyOf(request), {
          ...query,
          cursor: timeCursor(request, cursor, 'evt'),
        });
      },
    );

    app.get(
      '/v1/approvals/:id',
      {
        config: { apiKeyScope: ['runs:read', 'approvals:write'], readRateLimit: 'read' },
        schema: v1RouteSchemas.getApproval,
      },
      async (request) => deps.getApproval(keyOf(request), request.params.id),
    );

    app.get(
      '/v1/contracts',
      {
        config: { apiKeyScope: ['flows:read', 'contracts:call'], readRateLimit: 'read' },
        schema: v1RouteSchemas.listContracts,
      },
      async (request) => deps.listContracts(keyOf(request)),
    );

    app.get(
      '/v1/agents',
      {
        config: { apiKeyScope: 'flows:read', readRateLimit: 'read' },
        schema: v1RouteSchemas.listAgents,
      },
      async (request) => deps.listAgents(keyOf(request)),
    );

    app.get(
      '/v1/flows',
      {
        config: { apiKeyScope: 'flows:read', readRateLimit: 'read' },
        schema: v1RouteSchemas.listFlows,
      },
      async (request) => deps.listFlows(keyOf(request), request.query),
    );

    app.get(
      '/v1/flows/:id',
      {
        config: { apiKeyScope: 'flows:read', readRateLimit: 'read' },
        schema: v1RouteSchemas.getFlow,
      },
      async (request) => deps.getFlow(keyOf(request), request.params.id),
    );

    app.get(
      '/v1/flows/:id/versions',
      {
        config: { apiKeyScope: 'flows:read', readRateLimit: 'read' },
        schema: v1RouteSchemas.listFlowVersions,
      },
      async (request) => deps.listFlowVersions(keyOf(request), request.params.id),
    );

    app.get(
      '/v1/flows/:id/versions/:version',
      {
        config: { apiKeyScope: 'flows:read', readRateLimit: 'read' },
        schema: v1RouteSchemas.getFlowVersion,
      },
      async (request) =>
        deps.getFlowVersion(keyOf(request), request.params.id, request.params.version),
    );

    app.post(
      '/v1/flows',
      {
        config: { apiKeyScope: 'flows:write', readRateLimit: 'read' },
        schema: v1RouteSchemas.createFlow,
        preValidation: requireJsonBody(app.httpErrors),
      },
      async (request, reply) =>
        reply.code(201).send(await deps.createFlow(keyOf(request), request.body)),
    );

    app.post(
      '/v1/flows/validate',
      {
        config: { apiKeyScope: 'flows:write', readRateLimit: 'read' },
        schema: v1RouteSchemas.validateFlow,
        preValidation: requireJsonBody(app.httpErrors),
      },
      async (request) => deps.validateFlow(keyOf(request), request.body),
    );

    app.put(
      '/v1/flows/:id/draft',
      {
        config: { apiKeyScope: 'flows:write', readRateLimit: 'read' },
        schema: v1RouteSchemas.saveFlowDraft,
        preValidation: requireJsonBody(app.httpErrors),
      },
      async (request) => deps.saveFlowDraft(keyOf(request), request.params.id, request.body),
    );

    app.post(
      '/v1/flows/:id/publish',
      {
        config: { apiKeyScope: 'flows:publish', readRateLimit: 'read' },
        schema: v1RouteSchemas.publishFlow,
        preValidation: requireJsonBody(app.httpErrors),
      },
      async (request) => deps.publishFlow(keyOf(request), request.params.id, request.body),
    );

    app.post(
      '/v1/contracts/:name',
      {
        config: { apiKeyScope: 'contracts:call' },
        schema: v1RouteSchemas.callContract,
        preValidation: requireJsonBody(app.httpErrors),
      },
      async (request, reply) => {
        const key = keyOf(request);
        const { name } = request.params;
        if (!(await deps.contractExists(key, name))) throw new NotFound(apiContractNotFound(name));
        const { tenant, principal, source } = deps.requestContext(key);
        const idempotencyKey = request.headers['idempotency-key'];
        const result = await deps.publish(tenant, {
          workspaceId: key.workspaceId,
          name,
          data: request.body,
          source,
          principal,
          ...(idempotencyKey === undefined ? {} : { idempotencyKey }),
        });
        setRateLimitHeaders(reply, result);
        if (!result.accepted) throw blockedError(result);
        return reply.code(202).send({
          event: result.event,
          runs: result.routed.runIds.map((id) => ({ id })),
          checks: result.checks,
        });
      },
    );
  };
}
