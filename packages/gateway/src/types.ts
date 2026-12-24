// Types of the gateway's public surface (SPEC FR-20..24, §6.2, BUILD_PLAN §3.3, D-06, D-77..D-80).

import type {
  AircallConnectionId,
  ApiKeyId,
  ContractId,
  CorrelationId,
  EventId,
  HubspotConnectionId,
  Notifier,
  OAuthGrantId,
  StripeConnectionId,
  TenantCtx,
  Tx,
  UserId,
  WebhookId,
  WorkspaceId,
} from '@weir/db';
import type {
  CallRouteResult,
  EventCheck,
  EventMeta,
  EventSource,
  GatewayCheckName,
  Policy,
  WeirEvent,
} from '@weir/schemas';

/** Time source. Production uses {@link systemClock}; tests inject a fake clock. */
export interface Clock {
  now(): Date;
}

export const systemClock: Clock = { now: () => new Date() };

/**
 * Who the calling edge verified before calling publish() (D-78). The gateway does not re-check
 * credentials; it checks that the principal exists and is bound to the event's source.
 */
export type Principal =
  /** A signed-in console user (session cookie verified by apps/console). */
  | { kind: 'session'; userId: UserId }
  /** An API key verified by apps/api (hash match, not revoked, not expired). */
  | { kind: 'api_key'; keyId: ApiKeyId; workspaceId: WorkspaceId; via: 'api' | 'mcp' }
  /**
   * An OAuth access token apps/api verified for the workspace MCP server (D-263, D-265): a person
   * let an MCP client call contracts in one workspace, and the client acts as that person.
   */
  | { kind: 'oauth'; grantId: OAuthGrantId; userId: UserId; workspaceId: WorkspaceId }
  /** An inbound webhook whose HMAC apps/api verified over the raw body (SEC-08). */
  | { kind: 'webhook'; webhookId: WebhookId; workspaceId: WorkspaceId; signatureVerified: boolean }
  /**
   * A connected help desk the engine polls (D-218): its credentials were opened from the vault in
   * the connection's own tenant, so the connection itself is the verified sender.
   */
  | {
      kind: 'integration';
      integration: 'hubspot';
      connectionId: HubspotConnectionId;
      workspaceId: WorkspaceId;
    }
  /**
   * D-350: a connected Stripe account whose webhook call apps/api verified with the endpoint's
   * signing secret, opened from the vault in the connection's own tenant.
   */
  | {
      kind: 'integration';
      integration: 'stripe';
      connectionId: StripeConnectionId;
      workspaceId: WorkspaceId;
    }
  /**
   * D-351: a connected Aircall company whose webhook call carried the token Aircall gave Weir's
   * webhook (checked by the api in constant time against the sealed copy).
   */
  | {
      kind: 'integration';
      integration: 'aircall';
      connectionId: AircallConnectionId;
      workspaceId: WorkspaceId;
    }
  /** Platform code publishing on behalf of a flow run, an agent turn or the scheduler. */
  | {
      kind: 'internal';
      service: 'flow' | 'agent' | 'scheduler';
      id: string;
      workspaceId: WorkspaceId;
    };

/**
 * What a source contributes to its derived idempotency key (D-06). Required for webhook, agent,
 * flow (emit) and schedule sources; optional for channel; not allowed for the others.
 */
export type IdempotencyBasis =
  | { kind: 'webhook'; bodySha256: string }
  | { kind: 'channel'; conversationId: string; clientMessageId?: string }
  | {
      kind: 'agent';
      triggerEventId: EventId;
      contractName: string;
      /** D-267: which call of this contract in the turn (1 when left out). */
      call?: number;
    }
  | { kind: 'emit'; runId: string; nodeId: string; attempt: number }
  /** D-244: a Run flow or For each call; `item` is the For each index. */
  | { kind: 'call'; runId: string; nodeId: string; attempt: number; item?: number }
  | { kind: 'schedule'; flowId: string; scheduledFor: string };

/** What a caller asks the gateway to publish. Hop is derived, never given (D-79). */
export interface PublishInput {
  workspaceId: WorkspaceId;
  name: string;
  /** JSON object; defaults to `{}`. */
  data?: Record<string, unknown>;
  source: EventSource;
  /** Verified identity of the caller; missing means the Authentication check fails. */
  principal?: Principal | null;
  /** Ignored when it equals the causation's; refused when it differs (D-79). */
  correlationId?: CorrelationId;
  /** The event that directly caused this one, in the same workspace. */
  causationId?: EventId;
  /** `Idempotency-Key` sent by the client. Wins over any derived key (D-06). */
  idempotencyKey?: string;
  idempotencyBasis?: IdempotencyBasis;
  /** Test traffic (FR-67, D-32). */
  test?: boolean;
  /** `replayOf` bypasses the Idempotency check only (FR-25, D-08). */
  meta?: EventMeta;
  /**
   * Pins the contract version the payload is validated against (D-115). Omitted means the live
   * version. Ignored when no contract has the event's name.
   */
  contractVersion?: number;
}

/**
 * Where the event leaves the tighter of its rate limit buckets (FR-22 #5, D-131), for the api's
 * `RateLimit-*` and `Retry-After` headers.
 */
export interface RateLimitStatus {
  /** Events per minute of the bucket. */
  limit: number;
  /** Whole tokens left. */
  remaining: number;
  /** Whole seconds until the bucket is full. */
  resetSeconds: number;
  /** Whole seconds until the next token, when the check refused the event; otherwise null. */
  retryAfterSeconds: number | null;
}

/** A check's verdict. A failing check gives the event its `reason` (FR-24). */
export type CheckOutcome =
  | { ok: true; d: string; rateLimit?: RateLimitStatus }
  | {
      ok: false;
      d: string;
      reason: string;
      duplicateOf?: EventId;
      rateLimit?: RateLimitStatus;
    };

/** A token bucket of the Rate limit check and its size at this publish (D-131). */
export interface RateBucketSpec {
  /**
   * `workspace`, `api_key:<id>`, `agent:<id>`, `webhook:<id>` or `channel:<id>` (D-139); a
   * connector tool's call limits use `mcp_minute:<contract id>` and `mcp_day:<contract id>` (D-227).
   */
  key: string;
  /** Takes per window (events per minute by default), which is also the capacity. */
  limit: number;
  /** Seconds the bucket takes to refill from empty; default 60. */
  windowSeconds?: number;
}

/** A bucket after a take: whether the token was taken and the tokens left. */
export interface RateBucketState {
  granted: boolean;
  /** Fractional while refilling. */
  tokens: number;
  limit: number;
}

/** Lookups a check may need, run lazily so skipped checks cost nothing. */
export interface GatewayFacts {
  /** Takes one token from the bucket, atomically (FR-22 #5, D-131). */
  takeRateToken(bucket: RateBucketSpec): Promise<RateBucketState>;
  /** Gives back a token this publish took (a later bucket refused the event). */
  returnRateToken(bucket: RateBucketSpec): Promise<void>;
  /**
   * Distinct agents other than `agentId` that published an accepted event in the correlation
   * (FR-22 #7, D-131), counted up to `limit`. Only events with the same `test` flag count, so test
   * and live chains never count toward each other (D-32).
   */
  otherAgentsInChain(
    correlationId: string,
    agentId: string,
    limit: number,
    test: boolean,
  ): Promise<number>;
  /** The newest accepted event with this idempotency key and `ts` after `sinceIso`. */
  findAcceptedByKey(key: string, sinceIso: string): Promise<EventId | null>;
  /** Whether the agent is granted the contract (FR-32, `agent_contracts`). */
  agentHasContract(agentId: string, contractId: ContractId): Promise<boolean>;
  /**
   * The agent's daily budget and its spend today (FR-22 #4, D-123), or null when the agent does
   * not exist (or was deleted) in the event's workspace.
   */
  agentBudget(agentId: string): Promise<AgentBudgetFacts | null>;
  /** The API key's scopes and contract list, read in the publish transaction (D-41, D-115). */
  apiKey(keyId: string): Promise<ApiKeyFacts | null>;
  /** An MCP OAuth grant's state and scopes, read in the publish transaction (D-265). */
  oauthGrant(grantId: string): Promise<OAuthGrantFacts | null>;
}

/** What the Permission check needs to know about an MCP OAuth grant (D-265). */
export interface OAuthGrantFacts {
  status: 'active' | 'revoked';
  scopes: readonly string[];
  userId: UserId;
}

/** What the Budget check needs to know about an agent (FR-22 #4, D-120, D-123). */
export interface AgentBudgetFacts {
  /** Daily budget in whole pence; null for a Jev, which calls no model (D-257). */
  budgetPence: number | null;
  /** Spend today in integer micro-pence (1p = 1,000,000), organisation time zone. */
  spentMicroPence: number;
}

/** What the Permission check needs to know about an API key (D-41, D-86, D-115). */
export interface ApiKeyFacts {
  scopes: readonly string[];
  /** Null means every active contract (D-41). */
  contractNames: readonly string[] | null;
  status: 'active' | 'revoked';
  expiresAt: string | null;
}

/**
 * The contract whose name the event carries (FR-22 #2 and #3, D-115), looked up before the checks
 * run. `version` is the pinned or live version, or null when a pinned version does not exist.
 */
export interface ContractFacts {
  id: ContractId;
  name: string;
  status: 'active' | 'deprecated';
  risk: 'low' | 'medium' | 'high';
  currentVersion: number;
  /** The version the caller asked for: the pin, or the live version. */
  requestedVersion: number;
  version: { version: number; jsonSchema: Record<string, unknown>; schemaHash: string } | null;
}

/** The event under evaluation, before it is stored. */
export interface PendingEvent {
  id: EventId;
  workspaceId: WorkspaceId;
  ts: string;
  name: string;
  data: Record<string, unknown>;
  source: EventSource;
  principal: Principal | null;
  correlationId: CorrelationId;
  causationId: EventId | null;
  hop: number;
  idempotencyKey: string | null;
  replayOf: EventId | null;
  test: boolean;
  meta: EventMeta;
}

/** Everything a check can see. */
export interface CheckContext {
  readonly tenant: TenantCtx;
  readonly event: PendingEvent;
  readonly policy: Policy;
  /** The contract with the event's name in its workspace, or null (D-115). */
  readonly contract: ContractFacts | null;
  readonly now: Date;
  readonly facts: GatewayFacts;
}

export type GatewayCheck = (context: CheckContext) => CheckOutcome | Promise<CheckOutcome>;

/** The checks in FR-22 order. */
export type CheckList = readonly (readonly [GatewayCheckName, GatewayCheck])[];

/** What the router started for an accepted event (FR-23). */
export interface RouteResult {
  runIds: string[];
  turnIds: string[];
  resumedRunIds: string[];
  /** D-244: what a Run flow or For each call did (only for events with `meta.call`). */
  call?: CallRouteResult;
}

/**
 * Routes an accepted event inside the publish transaction (FR-23, SPEC §7.2): starts runs of
 * matching flows, queues agent turns, resumes waiting runs. Production: `createFlowRouter()`.
 */
export interface Router {
  route(tx: Tx, tenant: TenantCtx, event: WeirEvent): Promise<RouteResult>;
}

/** Collaborators of publish(). */
export interface GatewayDeps {
  clock: Clock;
  /** Defaults to `createFlowRouter()` (runs of matching flows, FR-23). */
  router?: Router;
  /**
   * Called inside the publish transaction for every blocked event, after its notification
   * (FR-24). A throw rolls the whole publish back.
   */
  onBlocked?: (tx: Tx, tenant: TenantCtx, event: WeirEvent) => Promise<void>;
  /**
   * Raises the FR-24 "Guardrail blocked an event" notification for blocked, non-test events in
   * the publish transaction (D-133). Defaults to @weir/db's `defaultNotifier`.
   */
  notifier?: Notifier;
  /** Replaces the FR-22 checks (tests only). */
  checks?: CheckList;
  /**
   * Called inside the publish transaction right after the workspace lock and before anything is
   * read or checked (D-130), so a caller's precondition (a conversation's owner) cannot race with
   * a concurrent publish of the same workspace. A throw refuses the publish and stores nothing.
   * The correlation ID it returns is used when the input names none.
   */
  prepare?: (tx: Tx, tenant: TenantCtx) => Promise<PreparedPublish | undefined>;
}

/** What {@link GatewayDeps.prepare} may add to the event. */
export interface PreparedPublish {
  correlationId?: CorrelationId;
}

export interface PublishResult {
  event: WeirEvent;
  accepted: boolean;
  checks: EventCheck[];
  /** Original event when the Idempotency check refused this one as a duplicate (FR-22 #8). */
  duplicateOf: EventId | null;
  routed: RouteResult;
  /** `seq` of the `event.received` or `event.blocked` ledger entry. */
  ledgerSeq: number;
  /** The tighter rate limit bucket, when the Rate limit check ran (D-131). */
  rateLimit?: RateLimitStatus;
}
