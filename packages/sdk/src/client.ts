// Client for the Weir HTTP API v1 (SPEC §8, D-161, D-186, D-342): fetch-based, API key auth,
// problem details as WeirApiError, retries with backoff on 429 and 503 that honour Retry-After,
// cursor pagination on every list, live updates from /v1/stream and `runs.wait()`.
// `API_OPERATIONS` lists every operation the client calls; apps/api checks it against the live
// /v1/openapi.json so the two cannot drift.

import type { FlowDefinition, TriggerKind } from './definition';
import { type ProblemCheck, type ProblemDetails, WeirApiError, WeirSdkError } from './errors';
import type { Flow } from './flow';
import {
  messageOf,
  parseSse,
  STREAM_TIMING,
  type StreamMessage,
  type StreamOptions,
} from './stream';

export type RunStatus =
  | 'queued'
  | 'running'
  | 'waiting'
  | 'completed'
  | 'failed'
  | 'rejected'
  | 'cancelled';

/** A step's type (the definition's node types). */
export type StepType =
  | 'trigger'
  | 'record'
  | 'http'
  | 'message'
  | 'code'
  | 'agent'
  | 'knowledge'
  | 'condition'
  | 'delay'
  | 'wait'
  | 'approval'
  | 'emit'
  | 'mcp'
  | 'subflow'
  | 'foreach'
  // D-278: hands the run's conversation (or the run) to people.
  | 'handoff'
  // D-309: asks Jev, TypeSafe's decision model.
  | 'jev';

export type StepStatus = 'running' | 'retrying' | 'waiting' | 'completed' | 'failed' | 'skipped';

export type ApprovalStatus = 'pending' | 'approved' | 'rejected' | 'withdrawn';

export type ApprovalRisk = 'low' | 'medium' | 'high';

export interface WeirEvent {
  id: string;
  orgId: string;
  workspaceId: string;
  /** ISO 8601 UTC. */
  ts: string;
  name: string;
  data: Record<string, unknown>;
  source: { kind: string; id?: string; label: string };
  correlationId: string;
  causationId: string | null;
  hop: number;
  status: 'accepted' | 'blocked';
  reason: string | null;
  checks: ProblemCheck[];
  contractId: string | null;
  contractVersion: number | null;
  idempotencyKey: string | null;
  test: boolean;
  meta: Record<string, unknown>;
}

/** A row of `events.list`: the event without its data and meta (`events.get` returns them). */
export type EventSummary = Omit<WeirEvent, 'data' | 'meta'>;

export interface ListEventsQuery {
  name?: string;
  status?: 'accepted' | 'blocked';
  correlationId?: string;
  /** true lists test events instead of live events. */
  test?: boolean;
  cursor?: string;
  limit?: number;
}

export interface PublishEventInput {
  /** Event name, for example `guest.checkin.early_request`. */
  name: string;
  data?: Record<string, unknown>;
  correlationId?: string;
  causationId?: string;
}

export interface PublishOptions {
  /** Sent as `Idempotency-Key`: the same key within the window is blocked as a duplicate. */
  idempotencyKey?: string;
  signal?: AbortSignal;
}

export interface PublishEventAccepted {
  event: WeirEvent;
  runs: { id: string }[];
  checks: ProblemCheck[];
}

export interface Run {
  id: string;
  flowId: string;
  flowName: string;
  flowVersion: number | null;
  status: RunStatus;
  test: boolean;
  eventId: string;
  eventName: string;
  correlationId: string;
  error: string | null;
  createdAt: string;
  startedAt: string | null;
  endedAt: string | null;
  tokens: number;
  /** Model cost in millionths of a penny. */
  costMicroPence: number;
}

export interface RunStep {
  id: string;
  nodeId: string;
  name: string;
  type: StepType;
  status: StepStatus;
  attempt: number;
  startedAt: string;
  endedAt: string | null;
  input: unknown;
  output: unknown;
  error: string | null;
  logs: unknown[];
}

export interface RunDetail extends Run {
  steps: RunStep[];
}

export interface Page<T> {
  items: T[];
  /** Pass back as `cursor` for the next page; null on the last page. */
  nextCursor: string | null;
}

export interface ListRunsQuery {
  status?: RunStatus;
  flowId?: string;
  /** true lists test runs instead of live runs. */
  test?: boolean;
  cursor?: string;
  limit?: number;
}

export interface RunAction {
  runId: string;
  /** The run's status after the action: cancelled, or queued until the engine resumes it. */
  status: 'cancelled' | 'queued';
}

export interface Approval {
  id: string;
  runId: string;
  flowId: string;
  stepName: string;
  title: string;
  status: ApprovalStatus;
  risk: ApprovalRisk;
  role: string;
  sla: string;
  slaDueAt: string;
  slaBreachedAt: string | null;
  createdAt: string;
  decidedAt: string | null;
}

export interface ListApprovalsQuery {
  status?: ApprovalStatus;
  cursor?: string;
  limit?: number;
}

export interface DecideApprovalInput {
  decision: 'approved' | 'rejected';
  /** Required to reject. */
  comment?: string;
}

export interface DecidedApproval {
  approvalId: string;
  runId: string;
  status: 'approved' | 'rejected';
  decidedAt: string;
}

export interface LedgerEntry {
  orgId: string;
  workspaceId: string;
  seq: number;
  ts: string;
  type: string;
  actor: { kind: string; id: string; label: string };
  subject: { kind: string; id: string; [key: string]: unknown };
  correlationId: string | null;
  summary: string;
  payload: Record<string, unknown>;
  payloadHash: string;
  prevHash: string;
  hash: string;
  redacted: boolean;
}

export interface ListLedgerQuery {
  correlationId?: string;
  type?: string;
  cursor?: string;
  limit?: number;
}

export interface LedgerVerification {
  ok: boolean;
  count: number;
  failures: number;
  head: string | null;
  headSeq: number | null;
  anchor: string | null;
  /** `seq` of the `ledger.verified` entry that records this check. */
  recordedSeq: number | null;
  [key: string]: unknown;
}

export type ContractRisk = 'low' | 'medium' | 'high';

/** A contract with its live version and the JSON Schema its data must match. */
export interface Contract {
  id: string;
  name: string;
  title: string;
  description: string;
  risk: ContractRisk;
  status: 'active' | 'deprecated';
  version: number;
  jsonSchema: Record<string, unknown>;
  updatedAt: string;
}

/** An agent, without its prompt and settings. */
export interface Agent {
  id: string;
  name: string;
  purpose: string;
  provider: string;
  model: string;
  status: 'active' | 'paused';
  /** Names of the contracts it may call. */
  contracts: string[];
  /** Event names it subscribes to. */
  subscribes: string[];
  updatedAt: string;
}

export type FlowStatus = 'draft' | 'active' | 'paused';

export interface FlowSummary {
  id: string;
  name: string;
  description: string;
  status: FlowStatus;
  /** The live version; null until the first publish. */
  currentVersion: number | null;
  trigger: { kind: TriggerKind; name: string };
  hasUnpublishedChanges: boolean;
  updatedAt: string;
  publishedAt: string | null;
}

export interface FlowDetail extends FlowSummary {
  draft: Record<string, unknown>;
  /** Send back as `expectedRevision` to save or publish. */
  draftRevision: number;
  draftHash: string;
  definitionHash: string | null;
  createdAt: string;
}

export interface FlowVersion {
  version: number;
  /** The change note, or '' when the version was published without one. */
  note: string;
  definitionHash: string;
  publishedAt: string;
  live: boolean;
}

export interface FlowVersionDetail extends FlowVersion {
  definition: FlowDefinition;
}

export interface ListFlowsQuery {
  status?: 'all' | FlowStatus;
  search?: string;
}

/** A definition from `flow(...).toDefinition()`, or a draft read from the API. */
export type FlowDraftInput = FlowDefinition | Record<string, unknown>;

export interface CreateFlowInput {
  name: string;
  description?: string;
  draft: FlowDraftInput;
}

export interface SaveFlowDraftInput {
  expectedRevision: number;
  draft: FlowDraftInput;
  name?: string;
  description?: string;
}

export interface FlowIssue {
  severity: 'error' | 'warning';
  code: string;
  message: string;
  nodeId?: string;
  edgeId?: string;
  path?: string;
}

export interface FlowValidation {
  /** True when there is no error: the draft can be published. */
  ok: boolean;
  errors: FlowIssue[];
  warnings: FlowIssue[];
}

export interface PublishedFlow {
  flow: FlowDetail;
  version: FlowVersion;
}

export interface PushFlowOptions {
  /** Publish after saving, with an optional change note (up to 500 characters). */
  publish?: { note?: string };
}

export interface PushedFlow {
  flow: FlowDetail;
  /** True when the flow did not exist and was created. */
  created: boolean;
  /** The version published, when `publish` was given and the draft differed from the live one. */
  published: FlowVersion | null;
}

/** Statuses after which a run never changes again. */
export const FINAL_RUN_STATUSES: readonly RunStatus[] = [
  'completed',
  'failed',
  'rejected',
  'cancelled',
];

export interface WaitForRunOptions {
  /** Stop waiting when this returns true (default: the run reached a final status). */
  until?: (run: RunDetail) => boolean;
  /** Give up after this many milliseconds with a WeirSdkError (default: wait for ever). */
  timeoutMs?: number;
  /** Re-read the run at least this often, in case the live stream is unavailable (default 15 s). */
  pollIntervalMs?: number;
  signal?: AbortSignal;
}

export interface WeirClientOptions {
  /** A workspace API key (`cdt_…`). Keep it on the server. */
  apiKey: string;
  /** The API origin, for example `https://api.your-domain.example`. */
  baseUrl: string;
  /** Retries after a 429 or 503 (default 2, so at most 3 attempts). */
  maxRetries?: number;
  /** Longest wait between attempts in milliseconds (default 30 000). */
  maxRetryDelayMs?: number;
  /** Per-attempt timeout in milliseconds (default 30 000). */
  timeoutMs?: number;
  /** Defaults to the global fetch. */
  fetch?: typeof fetch;
  /** Waits between retries; tests pass a fake. */
  sleep?: (ms: number) => Promise<void>;
}

/** Every API operation the client calls (method, OpenAPI path and operationId). */
export const API_OPERATIONS = [
  { operationId: 'publishEvent', method: 'POST', path: '/v1/events' },
  { operationId: 'getEvent', method: 'GET', path: '/v1/events/{id}' },
  { operationId: 'listRuns', method: 'GET', path: '/v1/runs' },
  { operationId: 'getRun', method: 'GET', path: '/v1/runs/{id}' },
  { operationId: 'cancelRun', method: 'POST', path: '/v1/runs/{id}/cancel' },
  { operationId: 'retryRun', method: 'POST', path: '/v1/runs/{id}/retry' },
  { operationId: 'listApprovals', method: 'GET', path: '/v1/approvals' },
  { operationId: 'decideApproval', method: 'POST', path: '/v1/approvals/{id}' },
  { operationId: 'listLedger', method: 'GET', path: '/v1/ledger' },
  { operationId: 'verifyLedger', method: 'POST', path: '/v1/ledger/verify' },
  { operationId: 'callContract', method: 'POST', path: '/v1/contracts/{name}' },
  { operationId: 'listEvents', method: 'GET', path: '/v1/events' },
  { operationId: 'getApproval', method: 'GET', path: '/v1/approvals/{id}' },
  { operationId: 'listContracts', method: 'GET', path: '/v1/contracts' },
  { operationId: 'listAgents', method: 'GET', path: '/v1/agents' },
  { operationId: 'listFlows', method: 'GET', path: '/v1/flows' },
  { operationId: 'getFlow', method: 'GET', path: '/v1/flows/{id}' },
  { operationId: 'listFlowVersions', method: 'GET', path: '/v1/flows/{id}/versions' },
  { operationId: 'getFlowVersion', method: 'GET', path: '/v1/flows/{id}/versions/{version}' },
  { operationId: 'createFlow', method: 'POST', path: '/v1/flows' },
  { operationId: 'validateFlow', method: 'POST', path: '/v1/flows/validate' },
  { operationId: 'saveFlowDraft', method: 'PUT', path: '/v1/flows/{id}/draft' },
  { operationId: 'publishFlow', method: 'POST', path: '/v1/flows/{id}/publish' },
  { operationId: 'streamLiveUpdates', method: 'GET', path: '/v1/stream' },
] as const;

const RETRY_STATUSES = new Set([429, 503]);
const BASE_DELAY_MS = 500;

/** Seconds from `Retry-After` (delta seconds or an HTTP date), or undefined. */
export function parseRetryAfter(
  header: string | null,
  now: number = Date.now(),
): number | undefined {
  if (header === null) return undefined;
  const text = header.trim();
  if (/^\d+$/.test(text)) return Number(text);
  const at = Date.parse(text);
  return Number.isNaN(at) ? undefined : Math.max(0, Math.ceil((at - now) / 1000));
}

interface RequestOptions {
  query?: Record<string, string | number | boolean | undefined>;
  body?: unknown;
  headers?: Record<string, string>;
  signal?: AbortSignal | undefined;
}

const sleepFor = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));

const segment = (value: string) => encodeURIComponent(value);

export class WeirClient {
  readonly #apiKey: string;
  readonly #baseUrl: string;
  readonly #fetch: typeof fetch;
  readonly #sleep: (ms: number) => Promise<void>;
  readonly #maxRetries: number;
  readonly #maxDelay: number;
  readonly #timeoutMs: number;

  constructor(options: WeirClientOptions) {
    if (!options.apiKey) throw new TypeError('WeirClient needs an apiKey.');
    if (!options.baseUrl) throw new TypeError('WeirClient needs a baseUrl.');
    this.#apiKey = options.apiKey;
    this.#baseUrl = options.baseUrl.replace(/\/+$/, '');
    this.#fetch = options.fetch ?? globalThis.fetch.bind(globalThis);
    this.#sleep = options.sleep ?? sleepFor;
    this.#maxRetries = Math.max(0, options.maxRetries ?? 2);
    this.#maxDelay = options.maxRetryDelayMs ?? 30_000;
    this.#timeoutMs = options.timeoutMs ?? 30_000;
  }

  readonly events = {
    /** Publishes an event through the gateway checks (`POST /v1/events`). */
    publish: (
      input: PublishEventInput,
      options: PublishOptions = {},
    ): Promise<PublishEventAccepted> =>
      this.#request<PublishEventAccepted>('POST', '/v1/events', {
        body: input,
        headers: idempotencyHeader(options.idempotencyKey),
        signal: options.signal,
      }),
    /** A stored event, accepted or blocked, and the runs it started. */
    get: (id: string): Promise<{ event: WeirEvent; runs: { id: string }[] }> =>
      this.#request<{ event: WeirEvent; runs: { id: string }[] }>(
        'GET',
        `/v1/events/${segment(id)}`,
      ),
    /** Events newest first, without their data (`get` returns it). */
    list: (query: ListEventsQuery = {}): Promise<Page<EventSummary>> =>
      this.#request<Page<EventSummary>>('GET', '/v1/events', { query: { ...query } }),
    /** Every event matching the query, page by page. */
    all: (
      query: Omit<ListEventsQuery, 'cursor'> = {},
    ): AsyncGenerator<EventSummary, void, undefined> =>
      this.#paginate<EventSummary>((cursor) => this.events.list({ ...query, ...cursor })),
  };

  readonly runs = {
    list: (query: ListRunsQuery = {}): Promise<Page<Run>> =>
      this.#request<Page<Run>>('GET', '/v1/runs', { query: { ...query } }),
    /** Every run matching the query, page by page. */
    all: (query: Omit<ListRunsQuery, 'cursor'> = {}): AsyncGenerator<Run, void, undefined> =>
      this.#paginate<Run>((cursor) => this.runs.list({ ...query, ...cursor })),
    get: (id: string): Promise<RunDetail> =>
      this.#request<RunDetail>('GET', `/v1/runs/${segment(id)}`),
    cancel: (id: string): Promise<RunAction> =>
      this.#request<RunAction>('POST', `/v1/runs/${segment(id)}/cancel`),
    retry: (id: string): Promise<RunAction> =>
      this.#request<RunAction>('POST', `/v1/runs/${segment(id)}/retry`),
    /**
     * Waits until the run reaches a final status (or `until` holds) and returns it. Follows the
     * live stream to notice changes at once, and re-reads the run every `pollIntervalMs` anyway.
     */
    wait: (id: string, options: WaitForRunOptions = {}): Promise<RunDetail> =>
      this.#waitForRun(id, options),
  };

  readonly approvals = {
    list: (query: ListApprovalsQuery = {}): Promise<Page<Approval>> =>
      this.#request<Page<Approval>>('GET', '/v1/approvals', { query: { ...query } }),
    /** Every approval matching the query, page by page. */
    all: (
      query: Omit<ListApprovalsQuery, 'cursor'> = {},
    ): AsyncGenerator<Approval, void, undefined> =>
      this.#paginate<Approval>((cursor) => this.approvals.list({ ...query, ...cursor })),
    get: (id: string): Promise<Approval> =>
      this.#request<Approval>('GET', `/v1/approvals/${segment(id)}`),
    decide: (id: string, input: DecideApprovalInput): Promise<DecidedApproval> =>
      this.#request<DecidedApproval>('POST', `/v1/approvals/${segment(id)}`, { body: input }),
  };

  readonly ledger = {
    list: (query: ListLedgerQuery = {}): Promise<Page<LedgerEntry>> =>
      this.#request<Page<LedgerEntry>>('GET', '/v1/ledger', { query: { ...query } }),
    /** Every entry after the cursor, oldest first, page by page (an export or sync). */
    all: (
      query: Omit<ListLedgerQuery, 'cursor'> & { after?: string } = {},
    ): AsyncGenerator<LedgerEntry, void, undefined> => {
      const { after, ...rest } = query;
      return this.#paginate<LedgerEntry>(
        (cursor) => this.ledger.list({ ...rest, ...cursor }),
        after,
      );
    },
    verify: (): Promise<LedgerVerification> =>
      this.#request<LedgerVerification>('POST', '/v1/ledger/verify'),
  };

  readonly contracts = {
    /** Calls a contract: publishes an event named after it with `data` as its data. */
    call: (
      name: string,
      data: Record<string, unknown>,
      options: PublishOptions = {},
    ): Promise<PublishEventAccepted> =>
      this.#request<PublishEventAccepted>('POST', `/v1/contracts/${segment(name)}`, {
        body: data,
        headers: idempotencyHeader(options.idempotencyKey),
        signal: options.signal,
      }),
    /**
     * Contracts with their JSON Schema. A key with `flows:read` sees every contract; a key with
     * only `contracts:call` sees the active ones it may call.
     */
    list: (): Promise<{ items: Contract[] }> =>
      this.#request<{ items: Contract[] }>('GET', '/v1/contracts'),
  };

  readonly agents = {
    /** Agents with their model and granted contracts (`flows:read`). */
    list: (): Promise<{ items: Agent[] }> => this.#request<{ items: Agent[] }>('GET', '/v1/agents'),
  };

  readonly flows = {
    list: (query: ListFlowsQuery = {}): Promise<{ items: FlowSummary[] }> =>
      this.#request<{ items: FlowSummary[] }>('GET', '/v1/flows', { query: { ...query } }),
    get: (id: string): Promise<FlowDetail> =>
      this.#request<FlowDetail>('GET', `/v1/flows/${segment(id)}`),
    versions: (id: string): Promise<{ items: FlowVersion[] }> =>
      this.#request<{ items: FlowVersion[] }>('GET', `/v1/flows/${segment(id)}/versions`),
    version: (id: string, version: number): Promise<FlowVersionDetail> =>
      this.#request<FlowVersionDetail>(
        'GET',
        `/v1/flows/${segment(id)}/versions/${segment(String(version))}`,
      ),
    /** Creates a draft flow (`flows:write`). */
    create: (input: CreateFlowInput): Promise<FlowDetail> =>
      this.#request<FlowDetail>('POST', '/v1/flows', { body: input }),
    /** Checks a draft against the workspace as publishing would; stores nothing (`flows:write`). */
    validate: (draft: FlowDraftInput, options: { flowId?: string } = {}): Promise<FlowValidation> =>
      this.#request<FlowValidation>('POST', '/v1/flows/validate', {
        body: { draft, ...options },
      }),
    /** Replaces the draft; 409 if someone saved since `expectedRevision` (`flows:write`). */
    saveDraft: (id: string, input: SaveFlowDraftInput): Promise<FlowDetail> =>
      this.#request<FlowDetail>('PUT', `/v1/flows/${segment(id)}/draft`, { body: input }),
    /** Publishes the saved draft as the next version (`flows:publish`). */
    publish: (
      id: string,
      input: { expectedRevision: number; note?: string },
    ): Promise<PublishedFlow> =>
      this.#request<PublishedFlow>('POST', `/v1/flows/${segment(id)}/publish`, { body: input }),
    /**
     * Saves a flow written with `flow(...)` as the draft: by its `id` when it has one, else the
     * flow with the same name, else a new flow. With `publish`, publishes the draft too unless it
     * is already the live version.
     */
    push: (code: Flow, options: PushFlowOptions = {}): Promise<PushedFlow> =>
      this.#pushFlow(code, options),
  };

  /**
   * Live updates of the workspace (`GET /v1/stream`): IDs of what happened, as it happens.
   * Reconnects and resumes on its own; end it with `signal` or by breaking out of the loop.
   */
  stream(options: StreamOptions = {}): AsyncGenerator<StreamMessage, void, undefined> {
    return this.#stream(options);
  }

  async #pushFlow(code: Flow, options: PushFlowOptions): Promise<PushedFlow> {
    const draft = code.toDefinition();
    let id = code.id;
    if (id === undefined) {
      const { items } = await this.flows.list({ search: code.name });
      id = items.find((item) => item.name === code.name)?.id;
    }
    let flow: FlowDetail;
    let created = false;
    if (id === undefined) {
      flow = await this.flows.create({
        name: code.name,
        ...(code.description === undefined ? {} : { description: code.description }),
        draft,
      });
      created = true;
    } else {
      const current = await this.flows.get(id);
      const unchanged =
        stableJson(current.draft) === stableJson(draft) &&
        current.name === code.name &&
        (code.description === undefined || current.description === code.description);
      // Saving an unchanged draft would only move draftRevision and make an open canvas
      // editor's next save fail with a conflict.
      flow = unchanged
        ? current
        : await this.flows.saveDraft(id, {
            expectedRevision: current.draftRevision,
            draft,
            name: code.name,
            ...(code.description === undefined ? {} : { description: code.description }),
          });
    }
    if (!options.publish || !flow.hasUnpublishedChanges) return { flow, created, published: null };
    const published = await this.flows.publish(flow.id, {
      expectedRevision: flow.draftRevision,
      ...(options.publish.note === undefined ? {} : { note: options.publish.note }),
    });
    return { flow: published.flow, created, published: published.version };
  }

  async *#stream(options: StreamOptions): AsyncGenerator<StreamMessage, void, undefined> {
    const topics = options.topics ?? ['events', 'runs', 'approvals'];
    let lastEventId = options.lastEventId;
    let failures = 0;
    while (!options.signal?.aborted) {
      const controller = new AbortController();
      const stop = () => controller.abort();
      options.signal?.addEventListener('abort', stop, { once: true });
      let stall: ReturnType<typeof setTimeout> | undefined;
      const arm = () => {
        clearTimeout(stall);
        stall = setTimeout(stop, STREAM_TIMING.stallMs);
      };
      let retryAfter: number | undefined;
      try {
        const url = new URL(`${this.#baseUrl}/v1/stream`);
        url.searchParams.set('topics', topics.join(','));
        const headers: Record<string, string> = {
          accept: 'text/event-stream',
          authorization: `Bearer ${this.#apiKey}`,
        };
        if (lastEventId !== undefined) headers['last-event-id'] = lastEventId;
        arm();
        const response = await this.#fetch(url, {
          method: 'GET',
          headers,
          signal: controller.signal,
        });
        if (!response.ok) {
          retryAfter = parseRetryAfter(response.headers.get('retry-after'));
          const error = new WeirApiError(await problemOf(response), retryAfter);
          if (!RETRY_STATUSES.has(response.status)) throw error;
        } else if (response.body) {
          failures = 0;
          const reader = response.body.pipeThrough(new TextDecoderStream()).getReader();
          // Ending the stream (signal, stall or `break`) must also end a pending read.
          controller.signal.addEventListener('abort', () => {
            reader.cancel().catch(() => undefined);
          });
          let buffer = '';
          for (;;) {
            const { done, value } = await reader.read();
            if (done) break;
            arm();
            buffer += value;
            const { frames, rest } = parseSse(buffer);
            buffer = rest;
            for (const frame of frames) {
              if (frame.id !== undefined) lastEventId = frame.id;
              const message = messageOf(frame);
              if (message) yield message;
            }
          }
        }
      } catch (error) {
        if (options.signal?.aborted) return;
        if (error instanceof WeirApiError) throw error;
        // A dropped connection or a stalled stream: reconnect below.
      } finally {
        clearTimeout(stall);
        options.signal?.removeEventListener('abort', stop);
        controller.abort();
      }
      if (options.reconnect === false || options.signal?.aborted) return;
      failures += 1;
      const backoff =
        Math.random() * Math.min(STREAM_TIMING.maxMs, STREAM_TIMING.baseMs * 2 ** failures);
      await this.#sleep(retryAfter === undefined ? backoff : retryAfter * 1000);
    }
  }

  async #waitForRun(id: string, options: WaitForRunOptions): Promise<RunDetail> {
    const done = options.until ?? ((run: RunDetail) => FINAL_RUN_STATUSES.includes(run.status));
    const pollMs = options.pollIntervalMs ?? 15_000;
    const controller = new AbortController();
    const stop = () => controller.abort();
    options.signal?.addEventListener('abort', stop, { once: true });
    let timedOut = false;
    const deadline =
      options.timeoutMs === undefined
        ? undefined
        : setTimeout(() => {
            timedOut = true;
            controller.abort();
          }, options.timeoutMs);

    // A change that arrives while the run is being read must not be lost: `dirty` remembers it.
    let dirty = false;
    let notify: (() => void) | undefined;
    const wake = () => {
      dirty = true;
      notify?.();
    };
    const follow = (async () => {
      try {
        for await (const message of this.#stream({ topics: ['runs'], signal: controller.signal })) {
          const subject =
            message.kind === 'entry'
              ? message.entry.subject
              : message.kind === 'touch'
                ? message.subject
                : null;
          if (message.kind === 'reset' || subject === null || subject.id === id) wake();
        }
      } catch {
        // No live stream (for example the key cannot read it): polling still works.
      }
    })();

    try {
      for (;;) {
        dirty = false;
        const run = await this.runs.get(id);
        if (done(run)) return run;
        if (!dirty && !controller.signal.aborted) {
          await new Promise<void>((resolve) => {
            const timer = setTimeout(finish, pollMs);
            function finish() {
              clearTimeout(timer);
              controller.signal.removeEventListener('abort', finish);
              notify = undefined;
              resolve();
            }
            notify = finish;
            controller.signal.addEventListener('abort', finish, { once: true });
          });
        }
        if (controller.signal.aborted) {
          if (timedOut) throw new WeirSdkError(`Run ${id} did not finish in time.`);
          throw options.signal?.reason ?? new WeirSdkError('Waiting for the run was cancelled.');
        }
      }
    } finally {
      clearTimeout(deadline);
      options.signal?.removeEventListener('abort', stop);
      controller.abort();
      await follow;
    }
  }

  async *#paginate<T>(
    load: (cursor: { cursor?: string }) => Promise<Page<T>>,
    start?: string,
  ): AsyncGenerator<T, void, undefined> {
    let cursor: string | null = start ?? null;
    do {
      const page: Page<T> = await load(cursor === null ? {} : { cursor });
      yield* page.items;
      cursor = page.nextCursor;
    } while (cursor !== null);
  }

  async #request<T>(method: string, path: string, options: RequestOptions = {}): Promise<T> {
    const url = new URL(`${this.#baseUrl}${path}`);
    for (const [key, value] of Object.entries(options.query ?? {})) {
      if (value !== undefined) url.searchParams.set(key, String(value));
    }
    const headers: Record<string, string> = {
      accept: 'application/json, application/problem+json',
      authorization: `Bearer ${this.#apiKey}`,
      ...options.headers,
    };
    let body: string | undefined;
    if (options.body !== undefined) {
      headers['content-type'] = 'application/json';
      body = JSON.stringify(options.body);
    }

    for (let attempt = 0; ; attempt += 1) {
      const timeout = AbortSignal.timeout(this.#timeoutMs);
      const signal = options.signal ? AbortSignal.any([options.signal, timeout]) : timeout;
      const response = await this.#fetch(url, {
        method,
        headers,
        signal,
        ...(body === undefined ? {} : { body }),
      });
      if (response.ok) return (await response.json()) as T;

      const retryAfter = parseRetryAfter(response.headers.get('retry-after'));
      if (RETRY_STATUSES.has(response.status) && attempt < this.#maxRetries) {
        // Drain the body so the connection can be reused.
        await response.body?.cancel().catch(() => undefined);
        const backoff = BASE_DELAY_MS * 2 ** attempt * (1 + Math.random() * 0.25);
        const wait = retryAfter === undefined ? backoff : retryAfter * 1000;
        await this.#sleep(Math.min(wait, this.#maxDelay));
        continue;
      }
      throw new WeirApiError(await problemOf(response), retryAfter);
    }
  }
}

/** JSON with object keys sorted, so two drafts compare equal whatever their key order. */
function stableJson(value: unknown): string {
  return JSON.stringify(value, (_key, inner: unknown) =>
    inner && typeof inner === 'object' && !Array.isArray(inner)
      ? Object.fromEntries(
          Object.entries(inner as Record<string, unknown>).sort(([a], [b]) => (a < b ? -1 : 1)),
        )
      : inner,
  );
}

function idempotencyHeader(key: string | undefined): Record<string, string> {
  return key === undefined ? {} : { 'idempotency-key': key };
}

async function problemOf(response: Response): Promise<ProblemDetails> {
  const text = await response.text().catch(() => '');
  try {
    const parsed: unknown = JSON.parse(text);
    if (parsed && typeof parsed === 'object' && 'status' in parsed && 'title' in parsed) {
      return parsed as ProblemDetails;
    }
  } catch {
    // Not JSON: a proxy or load balancer answered.
  }
  return {
    type: 'about:blank',
    title: response.statusText || `HTTP ${response.status}`,
    status: response.status,
    code: 'http_error',
    detail: `The API answered ${response.status} without problem details.`,
  };
}
