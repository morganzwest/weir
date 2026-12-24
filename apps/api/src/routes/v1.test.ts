// Contract tests for the HTTP API v1 routes besides POST /v1/events, and the OpenAPI document
// (SPEC §8, FR-112, D-39, D-87, D-132, D-161): scopes, validation, cursors, RFC 9457 problems and
// the response shapes, with Fastify inject and fake collaborators. packages/core's
// public-api/v1.int.test.ts runs the services behind them against Postgres.

import {
  type ApiCaller,
  type AuthenticatedApiKey,
  type AuthenticatedCliSession,
  apiKeyRequestContext,
} from '@weir/core';
import type { PublishInput, PublishResult } from '@weir/gateway';
import {
  type ApiKeyScope,
  type ApiRun,
  apiApprovalPageSchema,
  apiDecidedApprovalSchema,
  apiEventDetailSchema,
  apiLedgerPageSchema,
  apiLedgerVerificationSchema,
  apiRunActionSchema,
  apiRunDetailSchema,
  apiRunPageSchema,
  blankFlowDraft,
  Conflict,
  type EventCheck,
  encodeSeqCursor,
  encodeTimeCursor,
  Forbidden,
  type LedgerEntry,
  NotFound,
  PROBLEM_CONTENT_TYPE,
  problemDetailsSchema,
  publishEventAcceptedSchema,
  ValidationFailed,
  type WeirEvent,
} from '@weir/schemas';
import { createLogger } from '@weir/telemetry';
import type { FastifyInstance } from 'fastify';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { buildServer } from '../server';
import type { V1RoutesDeps } from './v1';

const ORG = 'org_01kbqz3t5ee8j9w0r5w1y2z3a4';
const WS = 'ws_01kbqz3t5ee8j9w0r5w1y2z3a4';
const RUN = 'run_01kbqz3t5ee8j9w0r5w1y2z3a4';
const FLW = 'flw_01kbqz3t5ee8j9w0r5w1y2z3a4';
const EVT = 'evt_01kbqz3t5ee8j9w0r5w1y2z3a4';
const COR = 'cor_01kbqz3t5ee8j9w0r5w1y2z3a4';
const APR = 'apr_01kbqz3t5ee8j9w0r5w1y2z3a4';
const CTR = 'ctr_01kbqz3t5ee8j9w0r5w1y2z3a4';
const HASH = 'a'.repeat(64);

/** One secret per scope set: `cdt_` + 4 marker characters + padding. */
const SECRETS: Record<string, ApiKeyScope[]> = {};
function secretFor(...scopes: ApiKeyScope[]): string {
  const marker = Object.keys(SECRETS).length.toString(32).padStart(4, '0');
  const secret = `cdt_${marker}${'k'.repeat(36)}`;
  SECRETS[secret] = scopes;
  return secret;
}
const RUNS_READ = secretFor('runs:read');
const RUNS_WRITE = secretFor('runs:write');
const APPROVALS = secretFor('approvals:write');
const LEDGER = secretFor('ledger:read');
const CALLER = secretFor('contracts:call');
const EVENTS_ONLY = secretFor('events:write');
const FLOWS_READ = secretFor('flows:read');
const FLOWS_WRITE = secretFor('flows:write');
const FLOWS_PUBLISH = secretFor('flows:publish');

const FLOW_DETAIL = {
  id: FLW,
  name: 'Early check-in request',
  description: '',
  status: 'active' as const,
  currentVersion: 7,
  trigger: { kind: 'contract' as const, name: 'guest.checkin.early_request' },
  hasUnpublishedChanges: true,
  updatedAt: '2026-12-06T10:00:00.000Z',
  publishedAt: '2026-12-05T10:00:00.000Z',
  draft: { trigger: { kind: 'contract' }, nodes: [], edges: [] },
  draftRevision: 4,
  draftHash: HASH,
  definitionHash: 'b'.repeat(64),
  createdAt: '2026-12-01T10:00:00.000Z',
};
const FLOW_VERSION = {
  version: 8,
  note: 'Pushed from CI',
  definitionHash: HASH,
  publishedAt: '2026-12-06T10:00:00.000Z',
  live: true,
};

/** D-345: a Weir CLI session for a builder, and an MCP client's token (refused on v1). */
const CLI_TOKEN = `wat_${'c'.repeat(40)}`;
const MCP_TOKEN = `wat_${'m'.repeat(40)}`;
const CLI_SESSION: AuthenticatedCliSession = {
  kind: 'cli',
  id: 'ogr_01kbqz3t5ee8j9w0r5w1y2z3a4' as AuthenticatedCliSession['id'],
  orgId: ORG as AuthenticatedCliSession['orgId'],
  workspaceId: WS as AuthenticatedCliSession['workspaceId'],
  prefix: CLI_TOKEN.slice(0, 12),
  scopes: ['events:write', 'runs:read', 'runs:write', 'flows:read', 'flows:write'],
  expiresAt: '2026-12-06T11:00:00.000Z',
  userId: 'usr_01kbqz3t5ee8j9w0r5w1y2z3a4' as AuthenticatedCliSession['userId'],
  userName: 'Sam Example',
  role: 'builder',
  sessionEndsAt: '2027-03-06T10:00:00.000Z',
};

function authenticate(
  secret: string,
): Promise<{ ok: true; key: ApiCaller } | { ok: false; reason: 'invalid' | 'mcp_token' }> {
  if (secret === CLI_TOKEN) return Promise.resolve({ ok: true, key: CLI_SESSION });
  if (secret === MCP_TOKEN) return Promise.resolve({ ok: false, reason: 'mcp_token' });
  const scopes = SECRETS[secret];
  if (!scopes) return Promise.resolve({ ok: false, reason: 'invalid' });
  const key: AuthenticatedApiKey = {
    id: `key_01kbqz3t5ee8j9w0r5w1y2z3${secret.slice(4, 6)}` as AuthenticatedApiKey['id'],
    orgId: ORG as AuthenticatedApiKey['orgId'],
    workspaceId: WS as AuthenticatedApiKey['workspaceId'],
    prefix: secret.slice(0, 12),
    scopes,
    expiresAt: null,
  };
  return Promise.resolve({ ok: true, key });
}

const RUN_ROW: ApiRun = {
  id: RUN,
  flowId: FLW,
  flowName: 'Early check-in request',
  flowVersion: 7,
  status: 'completed',
  test: false,
  eventId: EVT,
  eventName: 'guest.checkin.early_request',
  correlationId: COR,
  error: null,
  createdAt: '2026-12-06 10:00:00.123456+00',
  startedAt: '2026-12-06T10:00:00.200Z',
  endedAt: '2026-12-06T10:00:01.000Z',
  tokens: 0,
  costMicroPence: 0,
};

const ENTRY: LedgerEntry = {
  orgId: ORG,
  workspaceId: WS,
  seq: 1,
  ts: '2026-12-06T10:00:00.000Z',
  type: 'event.received',
  actor: { kind: 'api_key', id: 'key_1', label: 'API key cdt_00000000' },
  subject: { kind: 'event', id: EVT },
  correlationId: COR,
  summary: 'guest.checkin.early_request accepted from an API key',
  payload: {},
  payloadHash: HASH,
  prevHash: '0'.repeat(64),
  hash: HASH,
  redacted: false,
};

const PASSED: EventCheck[] = [{ k: 'Authentication', ok: true, d: 'API key' }];

function storedEvent(input: PublishInput, patch: Partial<WeirEvent> = {}): WeirEvent {
  return {
    id: EVT,
    orgId: ORG,
    workspaceId: input.workspaceId,
    ts: '2026-12-06T10:00:00.000Z',
    name: input.name,
    data: input.data ?? {},
    source: input.source,
    correlationId: COR,
    causationId: null,
    hop: 0,
    status: 'accepted',
    reason: null,
    checks: PASSED,
    contractId: CTR,
    contractVersion: 1,
    idempotencyKey: input.idempotencyKey ?? null,
    test: false,
    meta: {},
    ...patch,
  };
}

let blockPublish = false;
const publish = vi.fn(async (_tenant: unknown, input: PublishInput): Promise<PublishResult> => {
  const routed = { runIds: blockPublish ? [] : [RUN as never], turnIds: [], resumedRunIds: [] };
  if (blockPublish) {
    const checks: EventCheck[] = [
      ...PASSED,
      { k: 'Schema', ok: false, d: 'requestedTime is required' },
    ];
    const event = storedEvent(input, {
      status: 'blocked',
      reason: 'Schema validation failed: requestedTime is required',
      checks,
    });
    return { event, accepted: false, checks, duplicateOf: null, routed, ledgerSeq: 3 };
  }
  return {
    event: storedEvent(input),
    accepted: true,
    checks: PASSED,
    duplicateOf: null,
    routed,
    ledgerSeq: 2,
    rateLimit: { limit: 300, remaining: 299, resetSeconds: 1, retryAfterSeconds: null },
  };
});

const deps = {
  getMe: vi.fn<V1RoutesDeps['getMe']>(async (key) =>
    key.kind === 'cli'
      ? {
          credential: {
            kind: 'oauth',
            client: 'Weir CLI',
            grantId: key.id,
            sessionExpiresAt: key.sessionEndsAt,
          },
          person: { id: key.userId, name: key.userName, email: 'sam@example.com' },
          role: key.role,
          organisation: { id: ORG, name: 'Acme Stays', slug: 'acme' },
          workspace: { id: WS, name: 'Operations' },
          scopes: key.scopes,
        }
      : {
          credential: { kind: 'api_key', name: 'ci', prefix: key.prefix, expiresAt: null },
          person: null,
          role: null,
          organisation: { id: ORG, name: 'Acme Stays', slug: 'acme' },
          workspace: { id: WS, name: 'Operations' },
          scopes: key.scopes,
        },
  ),
  listRuns: vi.fn<V1RoutesDeps['listRuns']>(async () => ({
    items: [RUN_ROW],
    nextCursor: encodeTimeCursor({ t: RUN_ROW.createdAt, id: RUN }),
  })),
  getRun: vi.fn<V1RoutesDeps['getRun']>(async (_key, id) => {
    if (id !== RUN) throw new NotFound('Run not found.');
    return {
      ...RUN_ROW,
      steps: [
        {
          id: 'stp_01kbqz3t5ee8j9w0r5w1y2z3a4',
          nodeId: 'n2',
          name: 'Record request',
          type: 'record',
          status: 'completed',
          attempt: 1,
          startedAt: '2026-12-06T10:00:00.300Z',
          endedAt: '2026-12-06T10:00:00.400Z',
          input: { a: 1 },
          output: { ok: true },
          error: null,
          logs: [{ ts: '2026-12-06T10:00:00.300Z', level: 'info', msg: 'Recorded' }],
        },
      ],
    };
  }),
  cancelRun: vi.fn<V1RoutesDeps['cancelRun']>(async () => {
    throw new Conflict('This run has already finished.');
  }),
  retryRun: vi.fn<V1RoutesDeps['retryRun']>(async () => ({
    runId: RUN as never,
    status: 'queued',
  })),
  getEvent: vi.fn<V1RoutesDeps['getEvent']>(async () => ({
    event: storedEvent({
      workspaceId: WS as never,
      name: 'guest.checkin.early_request',
      data: {},
      source: { kind: 'api', id: 'key_1', label: 'API key cdt_00000000' },
      principal: { kind: 'api_key', keyId: 'key_1' as never, workspaceId: WS as never, via: 'api' },
    }),
    runs: [{ id: RUN }],
  })),
  listApprovals: vi.fn<V1RoutesDeps['listApprovals']>(async () => ({
    items: [
      {
        id: APR,
        runId: RUN,
        flowId: FLW,
        stepName: 'Finance approval',
        title: 'Refund needs Finance approval',
        status: 'pending',
        risk: 'high',
        role: 'approver',
        sla: 'PT4H',
        slaDueAt: '2026-12-06T14:00:00.000Z',
        slaBreachedAt: null,
        createdAt: '2026-12-06T10:00:00.000Z',
        decidedAt: null,
      },
    ],
    nextCursor: null,
  })),
  decideApproval: vi.fn<V1RoutesDeps['decideApproval']>(async (_key, id, input) => {
    if (input.decision === 'rejected' && !input.comment) {
      throw new ValidationFailed('Check the decision and try again.', [
        { path: 'comment', message: 'Add a comment to explain why you are rejecting.' },
      ]);
    }
    if (id !== APR) throw new Forbidden('Only an admin or owner can decide this approval.');
    return {
      approvalId: APR as never,
      runId: RUN as never,
      status: input.decision,
      decidedAt: '2026-12-06T10:05:00.000Z',
    };
  }),
  listLedger: vi.fn<V1RoutesDeps['listLedger']>(async () => ({
    items: [ENTRY],
    nextCursor: encodeSeqCursor(1),
  })),
  verifyLedger: vi.fn<V1RoutesDeps['verifyLedger']>(async () => ({
    ok: true,
    count: 1,
    failures: 0,
    head: HASH,
    headSeq: 1,
    anchor: '0'.repeat(64),
    firstBreak: null,
    recordedSeq: 2,
  })),
  contractExists: vi.fn<V1RoutesDeps['contractExists']>(
    async (_key, name) => name === 'guest.checkin.early_request',
  ),
  listEvents: vi.fn<V1RoutesDeps['listEvents']>(async () => ({ items: [], nextCursor: null })),
  getApproval: vi.fn<V1RoutesDeps['getApproval']>(async () => ({
    id: APR,
    runId: RUN,
    flowId: FLW,
    stepName: 'Approve refund',
    title: 'Refund £40',
    status: 'pending',
    risk: 'medium',
    role: 'approver',
    sla: '4h',
    slaDueAt: '2026-12-06T14:00:00.000Z',
    slaBreachedAt: null,
    createdAt: '2026-12-06T10:00:00.000Z',
    decidedAt: null,
  })),
  listContracts: vi.fn<V1RoutesDeps['listContracts']>(async () => ({
    items: [
      {
        id: CTR,
        name: 'guest.checkin.early_request',
        title: 'Early check-in request',
        description: '',
        risk: 'low',
        status: 'active',
        version: 1,
        jsonSchema: { type: 'object' },
        updatedAt: '2026-12-06T10:00:00.000Z',
      },
    ],
  })),
  listAgents: vi.fn<V1RoutesDeps['listAgents']>(async () => ({
    items: [
      {
        id: 'ag_01kbqz3t5ee8j9w0r5w1y2z3a4',
        name: 'Front desk',
        purpose: 'Answers guest questions',
        provider: 'anthropic',
        model: 'claude-sonnet-5-5',
        status: 'active',
        contracts: ['guest.checkin.early_request'],
        subscribes: [],
        updatedAt: '2026-12-06T10:00:00.000Z',
      },
    ],
  })),
  listFlows: vi.fn<V1RoutesDeps['listFlows']>(async () => ({ items: [] })),
  getFlow: vi.fn<V1RoutesDeps['getFlow']>(async () => FLOW_DETAIL),
  listFlowVersions: vi.fn<V1RoutesDeps['listFlowVersions']>(async () => ({
    items: [FLOW_VERSION],
  })),
  getFlowVersion: vi.fn<V1RoutesDeps['getFlowVersion']>(async () => ({
    ...FLOW_VERSION,
    definition: { nodes: [] },
  })),
  createFlow: vi.fn<V1RoutesDeps['createFlow']>(async () => FLOW_DETAIL),
  saveFlowDraft: vi.fn<V1RoutesDeps['saveFlowDraft']>(async () => FLOW_DETAIL),
  validateFlow: vi.fn<V1RoutesDeps['validateFlow']>(async () => ({
    ok: true,
    errors: [],
    warnings: [],
  })),
  publishFlow: vi.fn<V1RoutesDeps['publishFlow']>(async () => ({
    flow: FLOW_DETAIL,
    version: FLOW_VERSION,
  })),
};

let app: FastifyInstance;

beforeAll(async () => {
  app = await buildServer({
    logger: createLogger({ serviceName: 'weir-api-test', level: 'fatal' }),
    publicUrl: 'https://api.weir.morganwest.me',
    deps: {
      authenticate,
      recordUse: async () => true,
      publish,
      requestContext: (k) => apiKeyRequestContext(k, 'api'),
      ...deps,
    },
  });
  await app.ready();
});

afterAll(async () => {
  await app.close();
});

beforeEach(() => {
  blockPublish = false;
  vi.clearAllMocks();
});

const bearer = (secret: string) => ({ authorization: `Bearer ${secret}` });

function expectProblem(
  res: { statusCode: number; headers: Record<string, unknown>; json: () => unknown },
  status: number,
  code: string,
) {
  expect(res.statusCode).toBe(status);
  expect(res.headers['content-type']).toContain(PROBLEM_CONTENT_TYPE);
  const body = problemDetailsSchema.parse(res.json());
  expect(body).toMatchObject({ status, code });
  return body;
}

describe('authentication and scopes (D-86)', () => {
  const routes = [
    { method: 'GET', url: '/v1/runs', scope: 'runs:read' },
    { method: 'GET', url: `/v1/runs/${RUN}`, scope: 'runs:read' },
    { method: 'POST', url: `/v1/runs/${RUN}/retry`, scope: 'runs:write' },
    { method: 'POST', url: `/v1/runs/${RUN}/cancel`, scope: 'runs:write' },
    { method: 'GET', url: `/v1/events/${EVT}`, scope: 'runs:read' },
    { method: 'GET', url: '/v1/approvals', scope: 'runs:read or approvals:write' },
    { method: 'POST', url: `/v1/approvals/${APR}`, scope: 'approvals:write' },
    { method: 'GET', url: '/v1/ledger', scope: 'ledger:read' },
    { method: 'POST', url: '/v1/ledger/verify', scope: 'ledger:read' },
    { method: 'POST', url: '/v1/contracts/guest.checkin.early_request', scope: 'contracts:call' },
    { method: 'GET', url: '/v1/events', scope: 'runs:read' },
    { method: 'GET', url: `/v1/approvals/${APR}`, scope: 'runs:read or approvals:write' },
    { method: 'GET', url: '/v1/contracts', scope: 'flows:read or contracts:call' },
    { method: 'GET', url: '/v1/agents', scope: 'flows:read' },
    { method: 'GET', url: '/v1/flows', scope: 'flows:read' },
    { method: 'GET', url: `/v1/flows/${FLW}`, scope: 'flows:read' },
    { method: 'GET', url: `/v1/flows/${FLW}/versions`, scope: 'flows:read' },
    { method: 'GET', url: `/v1/flows/${FLW}/versions/2`, scope: 'flows:read' },
    { method: 'POST', url: '/v1/flows', scope: 'flows:write' },
    { method: 'POST', url: '/v1/flows/validate', scope: 'flows:write' },
    { method: 'PUT', url: `/v1/flows/${FLW}/draft`, scope: 'flows:write' },
    { method: 'POST', url: `/v1/flows/${FLW}/publish`, scope: 'flows:publish' },
  ] as const;

  it.each(routes)('$method $url needs a key (401) and $scope (403)', async (route) => {
    const anonymous = await app.inject({ method: route.method, url: route.url });
    expectProblem(anonymous, 401, 'unauthorized');
    expect(anonymous.headers['www-authenticate']).toBe('Bearer realm="weir"');
    const wrong = await app.inject({
      method: route.method,
      url: route.url,
      headers: bearer(EVENTS_ONLY),
    });
    const body = expectProblem(wrong, 403, 'forbidden');
    expect(body.detail).toBe(
      route.scope.includes(' or ')
        ? `This API key needs the ${route.scope} scope.`
        : `This API key does not have the ${route.scope} scope.`,
    );
  });

  it('lets approvals:write list approvals too (D-90)', async () => {
    const res = await app.inject({ url: '/v1/approvals', headers: bearer(APPROVALS) });
    expect(res.statusCode).toBe(200);
  });

  it('rate limits reads per key and says so in RateLimit headers (D-192)', async () => {
    const res = await app.inject({ url: '/v1/approvals', headers: bearer(APPROVALS) });
    expect(res.headers['ratelimit-limit']).toBe('300');
    expect(Number(res.headers['ratelimit-remaining'])).toBeLessThan(300);
    expect(res.headers['ratelimit-reset']).toMatch(/^\d+$/);
  });
});

describe('Weir CLI sessions and GET /v1/me (D-345)', () => {
  it('accepts a CLI access token on v1 and checks its role-narrowed scopes', async () => {
    const ok = await app.inject({ url: '/v1/runs', headers: bearer(CLI_TOKEN) });
    expect(ok.statusCode).toBe(200);
    const refused = await app.inject({ url: '/v1/ledger', headers: bearer(CLI_TOKEN) });
    const body = expectProblem(refused, 403, 'forbidden');
    expect(body.detail).toBe(
      'This CLI session does not have the ledger:read scope. Your role may not allow it, or it was not allowed at sign-in.',
    );
  });

  it('refuses an MCP client token on v1 with its own copy', async () => {
    const res = await app.inject({ url: '/v1/runs', headers: bearer(MCP_TOKEN) });
    const body = expectProblem(res, 401, 'unauthorized');
    expect(body.detail).toContain('MCP client');
    expect(res.headers['www-authenticate']).toBe('Bearer realm="weir", error="invalid_token"');
  });

  it('answers /v1/me for any valid credential, without a scope', async () => {
    const me = await app.inject({ url: '/v1/me', headers: bearer(CLI_TOKEN) });
    expect(me.statusCode).toBe(200);
    expect(me.json()).toMatchObject({ role: 'builder', credential: { kind: 'oauth' } });
    const key = await app.inject({ url: '/v1/me', headers: bearer(EVENTS_ONLY) });
    expect(key.statusCode).toBe(200);
    expect(key.json()).toMatchObject({ person: null, credential: { kind: 'api_key' } });
    expectProblem(await app.inject({ url: '/v1/me' }), 401, 'unauthorized');
  });
});

describe('runs', () => {
  it('lists with filters and returns an opaque nextCursor', async () => {
    const res = await app.inject({
      url: `/v1/runs?status=completed&flowId=${FLW}&limit=10`,
      headers: bearer(RUNS_READ),
    });
    expect(res.statusCode).toBe(200);
    const page = apiRunPageSchema.parse(res.json());
    expect(page.items[0]?.id).toBe(RUN);
    expect(deps.listRuns).toHaveBeenCalledWith(expect.objectContaining({ workspaceId: WS }), {
      status: 'completed',
      flowId: FLW,
      test: false,
      limit: 10,
      cursor: null,
    });

    await app.inject({
      url: `/v1/runs?cursor=${page.nextCursor}`,
      headers: bearer(RUNS_READ),
    });
    expect(deps.listRuns.mock.calls[1]?.[1].cursor).toEqual({ t: RUN_ROW.createdAt, id: RUN });
  });

  it('refuses bad query strings and cursors with 400 problems', async () => {
    const bad = await app.inject({ url: '/v1/runs?status=done', headers: bearer(RUNS_READ) });
    const body = expectProblem(bad, 400, 'invalid_request');
    expect(body.errors?.[0]?.path).toBe('querystring.status');
    const big = await app.inject({ url: '/v1/runs?limit=1000', headers: bearer(RUNS_READ) });
    expectProblem(big, 400, 'invalid_request');
    const cursor = await app.inject({ url: '/v1/runs?cursor=abc', headers: bearer(RUNS_READ) });
    expect(expectProblem(cursor, 400, 'bad_request').detail).toBe(
      'The cursor is not valid. Use the nextCursor of the last page.',
    );
    const apr = encodeTimeCursor({ t: RUN_ROW.createdAt, id: APR });
    const foreign = await app.inject({ url: `/v1/runs?cursor=${apr}`, headers: bearer(RUNS_READ) });
    expectProblem(foreign, 400, 'bad_request');
    expect(deps.listRuns).not.toHaveBeenCalled();
  });

  it('gets a run with steps; unknown is 404 and a malformed ID is 400', async () => {
    const res = await app.inject({ url: `/v1/runs/${RUN}`, headers: bearer(RUNS_READ) });
    expect(res.statusCode).toBe(200);
    expect(apiRunDetailSchema.parse(res.json()).steps).toHaveLength(1);
    const missing = await app.inject({
      url: '/v1/runs/run_01kbqz3t5ee8j9w0r5w1y2z3a5',
      headers: bearer(RUNS_READ),
    });
    expect(expectProblem(missing, 404, 'not_found').detail).toBe('Run not found.');
    const malformed = await app.inject({ url: '/v1/runs/42', headers: bearer(RUNS_READ) });
    expectProblem(malformed, 400, 'invalid_request');
  });

  it('retries and cancels with runs:write; conflicts are 409', async () => {
    const retry = await app.inject({
      method: 'POST',
      url: `/v1/runs/${RUN}/retry`,
      headers: bearer(RUNS_WRITE),
    });
    expect(retry.statusCode).toBe(200);
    expect(apiRunActionSchema.parse(retry.json())).toEqual({ runId: RUN, status: 'queued' });
    const cancel = await app.inject({
      method: 'POST',
      url: `/v1/runs/${RUN}/cancel`,
      headers: bearer(RUNS_WRITE),
    });
    expect(expectProblem(cancel, 409, 'conflict').detail).toBe('This run has already finished.');
  });
});

describe('events', () => {
  it('gets an event with the runs it started', async () => {
    const res = await app.inject({ url: `/v1/events/${EVT}`, headers: bearer(RUNS_READ) });
    expect(res.statusCode).toBe(200);
    expect(apiEventDetailSchema.parse(res.json()).runs).toEqual([{ id: RUN }]);
  });
});

describe('approvals', () => {
  it('lists by status', async () => {
    const res = await app.inject({
      url: '/v1/approvals?status=pending',
      headers: bearer(RUNS_READ),
    });
    expect(res.statusCode).toBe(200);
    expect(apiApprovalPageSchema.parse(res.json()).items[0]?.role).toBe('approver');
    expect(deps.listApprovals.mock.calls[0]?.[1]).toEqual({
      status: 'pending',
      limit: 50,
      cursor: null,
    });
  });

  it('decides with a JSON body; reject needs a comment (422); others are 403', async () => {
    const ok = await app.inject({
      method: 'POST',
      url: `/v1/approvals/${APR}`,
      headers: bearer(APPROVALS),
      payload: { decision: 'approved', comment: 'Fine' },
    });
    expect(ok.statusCode).toBe(200);
    expect(apiDecidedApprovalSchema.parse(ok.json())).toMatchObject({ status: 'approved' });

    const noComment = await app.inject({
      method: 'POST',
      url: `/v1/approvals/${APR}`,
      headers: bearer(APPROVALS),
      payload: { decision: 'rejected' },
    });
    expect(expectProblem(noComment, 422, 'validation_failed').errors).toEqual([
      { path: 'comment', message: 'Add a comment to explain why you are rejecting.' },
    ]);

    const adminLevel = await app.inject({
      method: 'POST',
      url: '/v1/approvals/apr_01kbqz3t5ee8j9w0r5w1y2z3a5',
      headers: bearer(APPROVALS),
      payload: { decision: 'approved' },
    });
    expect(expectProblem(adminLevel, 403, 'forbidden').detail).toBe(
      'Only an admin or owner can decide this approval.',
    );

    const badDecision = await app.inject({
      method: 'POST',
      url: `/v1/approvals/${APR}`,
      headers: bearer(APPROVALS),
      payload: { decision: 'maybe' },
    });
    expectProblem(badDecision, 400, 'invalid_request');

    const text = await app.inject({
      method: 'POST',
      url: `/v1/approvals/${APR}`,
      headers: { ...bearer(APPROVALS), 'content-type': 'text/plain' },
      payload: 'approved',
    });
    expectProblem(text, 415, 'unsupported_media_type');
  });
});

describe('ledger', () => {
  it('lists with filters and a seq cursor', async () => {
    const res = await app.inject({
      url: `/v1/ledger?correlationId=${COR}&type=event.received&cursor=${encodeSeqCursor(7)}`,
      headers: bearer(LEDGER),
    });
    expect(res.statusCode).toBe(200);
    expect(apiLedgerPageSchema.parse(res.json()).items[0]?.hash).toBe(HASH);
    expect(deps.listLedger.mock.calls[0]?.[1]).toEqual({
      correlationId: COR,
      type: 'event.received',
      afterSeq: 7,
      limit: 50,
    });
    const bad = await app.inject({ url: '/v1/ledger?cursor=xyz', headers: bearer(LEDGER) });
    expectProblem(bad, 400, 'bad_request');
  });

  it('verifies', async () => {
    const res = await app.inject({
      method: 'POST',
      url: '/v1/ledger/verify',
      headers: bearer(LEDGER),
    });
    expect(res.statusCode).toBe(200);
    expect(apiLedgerVerificationSchema.parse(res.json())).toMatchObject({ ok: true });
  });
});

describe('POST /v1/contracts/{name}', () => {
  it('publishes the body as the data of the contract event (202)', async () => {
    const res = await app.inject({
      method: 'POST',
      url: '/v1/contracts/guest.checkin.early_request',
      headers: { ...bearer(CALLER), 'idempotency-key': 'AA-24811:early' },
      payload: { reservationId: 'AA-24811', requestedTime: '12:30' },
    });
    expect(res.statusCode).toBe(202);
    expect(res.headers['ratelimit-limit']).toBe('300');
    const body = publishEventAcceptedSchema.parse(res.json());
    expect(body.runs).toEqual([{ id: RUN }]);
    expect(publish).toHaveBeenCalledWith(
      expect.anything(),
      expect.objectContaining({
        name: 'guest.checkin.early_request',
        data: { reservationId: 'AA-24811', requestedTime: '12:30' },
        idempotencyKey: 'AA-24811:early',
        source: expect.objectContaining({ kind: 'api' }),
      }),
    );
  });

  it('answers 404 for an unknown contract and 422 with checks when the gateway blocks', async () => {
    const missing = await app.inject({
      method: 'POST',
      url: '/v1/contracts/no.such_contract',
      headers: bearer(CALLER),
      payload: {},
    });
    expect(expectProblem(missing, 404, 'not_found').detail).toBe(
      'This workspace has no contract named no.such_contract.',
    );
    expect(publish).not.toHaveBeenCalled();

    blockPublish = true;
    const blocked = await app.inject({
      method: 'POST',
      url: '/v1/contracts/guest.checkin.early_request',
      headers: bearer(CALLER),
      payload: { reservationId: 'AA-24811' },
    });
    const body = expectProblem(blocked, 422, 'gateway_blocked');
    expect(body.eventId).toBe(EVT);
    expect(body.checks?.[1]).toMatchObject({ k: 'Schema', ok: false });

    const notObject = await app.inject({
      method: 'POST',
      url: '/v1/contracts/guest.checkin.early_request',
      headers: bearer(CALLER),
      payload: [1, 2],
    });
    expectProblem(notObject, 400, 'invalid_request');
    const badName = await app.inject({
      method: 'POST',
      url: '/v1/contracts/Not-A-Name',
      headers: bearer(CALLER),
      payload: {},
    });
    expectProblem(badName, 400, 'invalid_request');
  });
});

describe('GET /v1/openapi.json', () => {
  it('serves an OpenAPI 3.1 document of every public operation, without a key', async () => {
    const res = await app.inject({ url: '/v1/openapi.json' });
    expect(res.statusCode).toBe(200);
    const doc = res.json() as {
      openapi: string;
      servers: { url: string }[];
      paths: Record<string, Record<string, { operationId: string; security: unknown }>>;
      components: { securitySchemes: Record<string, unknown> };
    };
    expect(doc.openapi).toBe('3.1.0');
    expect(doc.servers).toEqual([{ url: 'https://api.weir.morganwest.me' }]);
    expect(doc.components.securitySchemes.bearerAuth).toMatchObject({ scheme: 'bearer' });
    const operations = Object.entries(doc.paths).flatMap(([path, methods]) =>
      Object.entries(methods).map(
        ([method, op]) => `${method.toUpperCase()} ${path} ${op.operationId}`,
      ),
    );
    expect(operations.sort()).toEqual(
      [
        'GET /v1/agents listAgents',
        'GET /v1/approvals listApprovals',
        'GET /v1/approvals/{id} getApproval',
        'GET /v1/contracts listContracts',
        'GET /v1/events listEvents',
        'GET /v1/events/{id} getEvent',
        'GET /v1/flows listFlows',
        'GET /v1/flows/{id} getFlow',
        'GET /v1/flows/{id}/versions listFlowVersions',
        'GET /v1/flows/{id}/versions/{version} getFlowVersion',
        'POST /v1/flows createFlow',
        'POST /v1/flows/validate validateFlow',
        'POST /v1/flows/{id}/publish publishFlow',
        'PUT /v1/flows/{id}/draft saveFlowDraft',
        'GET /v1/ledger listLedger',
        'GET /v1/me getMe',
        'GET /v1/runs listRuns',
        'GET /v1/runs/{id} getRun',
        'GET /v1/stream streamLiveUpdates',
        'POST /v1/approvals/{id} decideApproval',
        'POST /v1/contracts/{name} callContract',
        'POST /v1/events publishEvent',
        'POST /v1/hooks/{workspaceId}/{slug} receiveWebhook',
        'POST /v1/hooks/{workspaceId}/{slug}/replies listWebchatReplies',
        'POST /v1/ledger/verify verifyLedger',
        'POST /v1/runs/{id}/cancel cancelRun',
        'POST /v1/runs/{id}/retry retryRun',
      ].sort(),
    );
    const runs = doc.paths['/v1/runs']?.get as unknown as {
      parameters: { name: string; in: string }[];
      responses: Record<string, unknown>;
    };
    expect(runs.parameters.map((p) => p.name)).toEqual(
      expect.arrayContaining(['status', 'flowId', 'cursor', 'limit']),
    );
    expect(Object.keys(runs.responses).sort()).toEqual(['200', '400', '401', '403', '429']);
  });

  it('describes errors, rate limit headers, the stream and webhook bodies as sent (D-191)', async () => {
    type Response = {
      content?: Record<string, { schema: unknown }>;
      headers?: Record<string, unknown>;
    };
    type Op = {
      operationId: string;
      responses: Record<string, Response>;
      requestBody?: { content: Record<string, { schema: unknown }> };
      parameters?: { name: string; description?: string }[];
    };
    const doc = (await app.inject({ url: '/v1/openapi.json' })).json() as {
      paths: Record<string, Record<string, Op>>;
      components: { schemas: Record<string, { properties?: Record<string, unknown> }> };
    };
    const ops = Object.values(doc.paths).flatMap((methods) => Object.values(methods));
    const byId = (id: string) => ops.find((op) => op.operationId === id) as Op;

    expect(doc.components.schemas.ProblemDetails?.properties).toHaveProperty('detail');
    for (const op of ops) {
      for (const [status, response] of Object.entries(op.responses)) {
        if (Number(status) < 400) continue;
        expect(response.content, `${op.operationId} ${status}`).toEqual({
          'application/problem+json': { schema: { $ref: '#/components/schemas/ProblemDetails' } },
        });
      }
    }
    for (const id of ['publishEvent', 'callContract']) {
      for (const status of ['202', '422', '429']) {
        expect(byId(id).responses[status]?.headers).toHaveProperty('RateLimit-Remaining');
      }
      expect(byId(id).responses['429']?.headers).toHaveProperty('Retry-After');
    }
    expect(byId('streamLiveUpdates').responses['200']?.content).toHaveProperty('text/event-stream');
    expect(byId('receiveWebhook').requestBody?.content).toHaveProperty('application/json');
    expect(
      JSON.stringify(byId('listWebchatReplies').requestBody?.content['application/json']),
    ).toContain('conversationId');
    const idempotency = byId('publishEvent').parameters?.find((p) => p.name === 'idempotency-key');
    expect(idempotency?.description).toContain('idempotency window');
  });
});

describe('events list and approval (D-342)', () => {
  it('lists events with filters and a cursor issued for events', async () => {
    const res = await app.inject({
      url: '/v1/events?name=guest.checkin.early_request&status=blocked&limit=5',
      headers: bearer(RUNS_READ),
    });
    expect(res.statusCode).toBe(200);
    expect(deps.listEvents.mock.calls[0]?.[1]).toEqual({
      name: 'guest.checkin.early_request',
      status: 'blocked',
      test: false,
      limit: 5,
      cursor: null,
    });
    const bad = await app.inject({ url: '/v1/events?cursor=xyz', headers: bearer(RUNS_READ) });
    expect(bad.statusCode).toBe(400);
  });

  it('gets one approval with runs:read or approvals:write', async () => {
    for (const secret of [RUNS_READ, APPROVALS]) {
      const res = await app.inject({ url: `/v1/approvals/${APR}`, headers: bearer(secret) });
      expect(res.statusCode).toBe(200);
      expect(res.json()).toMatchObject({ id: APR, status: 'pending' });
    }
  });
});

describe('contracts, agents and flows (D-342)', () => {
  it('lists contracts for flows:read and for contracts:call', async () => {
    for (const secret of [FLOWS_READ, CALLER]) {
      const res = await app.inject({ url: '/v1/contracts', headers: bearer(secret) });
      expect(res.statusCode).toBe(200);
      expect(res.json().items[0]).toMatchObject({ name: 'guest.checkin.early_request' });
    }
  });

  it('lists agents with their ag_ IDs', async () => {
    const res = await app.inject({ url: '/v1/agents', headers: bearer(FLOWS_READ) });
    expect(res.statusCode).toBe(200);
    expect(res.json().items[0]).toMatchObject({ id: 'ag_01kbqz3t5ee8j9w0r5w1y2z3a4' });
  });

  it('reads flows and versions with flows:read', async () => {
    const list = await app.inject({ url: '/v1/flows?status=active', headers: bearer(FLOWS_READ) });
    expect(list.statusCode).toBe(200);
    expect(deps.listFlows.mock.calls[0]?.[1]).toEqual({ status: 'active' });
    const one = await app.inject({ url: `/v1/flows/${FLW}`, headers: bearer(FLOWS_READ) });
    expect(one.json()).toMatchObject({ id: FLW, draftRevision: 4 });
    const version = await app.inject({
      url: `/v1/flows/${FLW}/versions/8`,
      headers: bearer(FLOWS_READ),
    });
    expect(version.statusCode).toBe(200);
    expect(deps.getFlowVersion.mock.calls[0]?.slice(1)).toEqual([FLW, 8]);
  });

  it('refuses a flow ID that is not one', async () => {
    const res = await app.inject({ url: '/v1/flows/run_1', headers: bearer(FLOWS_READ) });
    expect(res.statusCode).toBe(400);
    expect(deps.getFlow).not.toHaveBeenCalled();
  });

  it('creates a flow with 201 and saves a draft with its revision', async () => {
    const draft = blankFlowDraft({ kind: 'event', name: 'demo.ping' });
    const created = await app.inject({
      method: 'POST',
      url: '/v1/flows',
      headers: bearer(FLOWS_WRITE),
      payload: { name: 'Demo flow', draft },
    });
    expect(created.statusCode).toBe(201);
    const saved = await app.inject({
      method: 'PUT',
      url: `/v1/flows/${FLW}/draft`,
      headers: bearer(FLOWS_WRITE),
      payload: { expectedRevision: 4, draft },
    });
    expect(saved.statusCode).toBe(200);
    expect(deps.saveFlowDraft.mock.calls[0]?.[1]).toBe(FLW);
    expect(deps.saveFlowDraft.mock.calls[0]?.[2]).toMatchObject({ expectedRevision: 4 });
  });

  it('validates a draft without storing it', async () => {
    const res = await app.inject({
      method: 'POST',
      url: '/v1/flows/validate',
      headers: bearer(FLOWS_WRITE),
      payload: { draft: { nodes: [] } },
    });
    expect(res.json()).toEqual({ ok: true, errors: [], warnings: [] });
  });

  it('publishes only with flows:publish; the note is optional (D-352)', async () => {
    const writeOnly = await app.inject({
      method: 'POST',
      url: `/v1/flows/${FLW}/publish`,
      headers: bearer(FLOWS_WRITE),
      payload: { expectedRevision: 4, note: 'Pushed from CI' },
    });
    expectProblem(writeOnly, 403, 'forbidden');
    const noNote = await app.inject({
      method: 'POST',
      url: `/v1/flows/${FLW}/publish`,
      headers: bearer(FLOWS_PUBLISH),
      payload: { expectedRevision: 4 },
    });
    expect(noNote.statusCode).toBe(200);
    const ok = await app.inject({
      method: 'POST',
      url: `/v1/flows/${FLW}/publish`,
      headers: bearer(FLOWS_PUBLISH),
      payload: { expectedRevision: 4, note: 'Pushed from CI' },
    });
    expect(ok.statusCode).toBe(200);
    expect(ok.json().version).toMatchObject({ version: 8, live: true });
  });
});
