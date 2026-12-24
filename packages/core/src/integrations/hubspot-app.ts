// Weir's HubSpot app (D-313): calls HubSpot makes for every account that installed the app,
// signed with the app's client secret (WEIR_HUBSPOT_CLIENT_SECRET), routed by the account
// (portal) to that portal's "Connect with HubSpot" connections through hubspot_app_connections()
// (IDs only); everything else is read and written in withTenant().
//
// - `receiveHubspotAppWebhook`: the app's webhooks. Each portal's new guest messages and tickets
//   are queued as `hubspot.sync` jobs for each of its OAuth connections, exactly as D-238 does for
//   one connection, so instant delivery needs no client secret pasted per connection.
// - `runHubspotCreateEventAction`: the "Create Weir event" custom workflow action. It publishes
//   the chosen event through gateway.publish() (golden rule 2) with the connection as the
//   verified principal and an idempotency key derived from HubSpot's callback ID, so a retried
//   call never publishes twice. A refusal is an answer (FAIL_CONTINUE), never an error.
// - `hubspotWorkflowWorkspaceOptions`: the action's "Weir workspace" choices, for a portal
//   connected in more than one workspace.
//
// Nothing from the request body is logged; event data carries the CRM values the workflow chose,
// as any webhook event does.

import { createHash } from 'node:crypto';
import {
  type HubspotAppConnection,
  type HubspotConnectionId,
  hubspotAppConnections,
  hubspotConnections,
  type JobQueue,
  organisations,
  schema,
  type TenantCtx,
  withTenant,
  workspaces,
} from '@weir/db';
import { type GatewayDeps, publish, resolveIdempotencyKey } from '@weir/gateway';
import {
  type HubspotSignatureCheck,
  type HubspotSignatureHeaders,
  hubspotAppWebhookWork,
  parseHubspotWebhookEvents,
  verifyHubspotAppRequest,
} from '@weir/integrations';
import {
  HUBSPOT_WORKFLOW_COPY as COPY,
  HUBSPOT_WORKFLOW_LIMITS,
  type HubspotWorkflowActionInput,
  type HubspotWorkflowActionResponse,
  hubspotWorkflowEventData,
  hubspotWorkflowOptionsRequestSchema,
  hubspotWorkflowSourceLabel,
  parseHubspotWorkflowAction,
  WeirError,
} from '@weir/schemas';
import { span } from '@weir/telemetry';
import { and, eq } from 'drizzle-orm';
import { queueHubspotWork } from './hubspot-webhooks';

const { events } = schema;

const APP_ACTOR = { kind: 'system', id: 'hubspot.app', label: 'HubSpot app' } as const;

/** Portals one app-level call may name (HubSpot sends at most 100 events per call). */
const PORTALS_PER_CALL_MAX = 100;

/** A signed call to one of the app's endpoints, as the api read it. */
export interface HubspotAppCall {
  method: string;
  /** The URLs the call may have been addressed to (public hosts of the api). */
  uris: readonly string[];
  rawBody: Uint8Array;
  headers: HubspotSignatureHeaders;
  now: Date;
  /** The app's client secret (WEIR_HUBSPOT_CLIENT_SECRET). */
  clientSecret: string;
}

type Refused = { kind: 'unauthorized'; reason: Exclude<HubspotSignatureCheck, 'ok'> };

const verify = (call: HubspotAppCall, allowV2: boolean): Refused | null => {
  const check = verifyHubspotAppRequest({
    secret: call.clientSecret,
    method: call.method,
    uris: call.uris,
    body: call.rawBody,
    headers: call.headers,
    allowV2,
    now: call.now,
  });
  return check === 'ok' ? null : { kind: 'unauthorized', reason: check };
};

const jsonOf = (raw: Uint8Array): unknown => {
  try {
    return JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(raw));
  } catch {
    return undefined;
  }
};

const tenantOf = (target: HubspotAppConnection): TenantCtx => ({
  orgId: target.orgId,
  workspaceIds: [target.workspaceId],
  actor: APP_ACTOR,
});

// ---------------------------------------------------------------------------------------------
// App-level webhooks

export type HubspotAppWebhookResult =
  | Refused
  | { kind: 'invalid' }
  | { kind: 'accepted'; connections: number; threads: number; tickets: number };

/**
 * Verifies one app-level webhook call (v3 only) and queues each portal's work for each of its
 * OAuth connections. A portal with no connection is ignored (HubSpot still gets its 2xx).
 */
export async function receiveHubspotAppWebhook(
  call: HubspotAppCall & { queue?: JobQueue },
): Promise<HubspotAppWebhookResult> {
  const refused = verify(call, false);
  if (refused) return refused;
  const parsed = parseHubspotWebhookEvents(call.rawBody);
  if (!parsed) return { kind: 'invalid' };
  const work = [...hubspotAppWebhookWork(parsed)].slice(0, PORTALS_PER_CALL_MAX);
  const total = { kind: 'accepted' as const, connections: 0, threads: 0, tickets: 0 };
  for (const [portalId, portalWork] of work) {
    for (const target of await hubspotAppConnections(portalId)) {
      const tenant = tenantOf(target);
      const row = await withTenant(tenant, (tx) =>
        tx
          .select({
            status: hubspotConnections.status,
            tickets: hubspotConnections.tickets,
            authKind: hubspotConnections.authKind,
            portalId: hubspotConnections.portalId,
          })
          .from(hubspotConnections)
          .where(eq(hubspotConnections.id, target.connectionId))
          .then((rows) => rows[0]),
      );
      // Switched to a private app token since: its own webhooks (D-238) or polling read it.
      if (row?.authKind !== 'oauth' || row.portalId !== portalId) continue;
      const queued = await queueHubspotWork(tenant, target, row, portalWork, call.now, call.queue);
      total.connections += 1;
      total.threads += queued.threads;
      total.tickets += queued.tickets;
    }
  }
  return total;
}

// ---------------------------------------------------------------------------------------------
// "Create Weir event" workflow action

export type HubspotWorkflowActionResult =
  | Refused
  | { kind: 'invalid' }
  /** The gateway's rate limit: HubSpot retries a 429 after Retry-After. */
  | { kind: 'rate_limited'; retryAfterSeconds: number }
  | { kind: 'answer'; response: HubspotWorkflowActionResponse };

export interface HubspotWorkflowActionDeps {
  clock: { now(): Date };
  /** Gateway overrides (tests). */
  gateway?: Partial<GatewayDeps>;
}

const answer = (
  status: 'accepted' | 'refused',
  message: string,
  eventId = '',
): { kind: 'answer'; response: HubspotWorkflowActionResponse } => ({
  kind: 'answer',
  response: {
    outputFields: {
      weir_event_id: eventId,
      weir_status: status,
      weir_message: message,
      hs_execution_state: status === 'accepted' ? 'SUCCESS' : 'FAIL_CONTINUE',
    },
  },
});

/**
 * The idempotency part of a callback ID: as sent when it is short and plain, else its SHA-256, so
 * the derived key stays within the event's limit and a retried call maps to the same key.
 */
export function hubspotCallbackKey(callbackId: string): string {
  return /^[A-Za-z0-9_.:-]+$/.test(callbackId) &&
    callbackId.length <= HUBSPOT_WORKFLOW_LIMITS.callbackIdPlainMax
    ? callbackId
    : `sha256-${createHash('sha256').update(callbackId, 'utf8').digest('hex')}`;
}

/** Which connection a call is for: the chosen workspace's, or the portal's only one. */
export function pickWorkflowConnection(
  targets: readonly HubspotAppConnection[],
  workspaceId: string | null,
): HubspotAppConnection | { refused: string } {
  if (targets.length === 0) return { refused: COPY.notConnected };
  if (workspaceId) {
    const chosen = targets.find((t) => t.workspaceId === workspaceId);
    return chosen ?? { refused: COPY.workspaceUnknown };
  }
  const [only] = targets;
  if (targets.length > 1 || !only) return { refused: COPY.chooseWorkspace };
  return only;
}

/**
 * Runs one "Create Weir event" call: verifies it (v3, or v2 since HubSpot may sign workflow
 * actions that way), finds the connection and publishes the event. Throws only for transient
 * failures (the api answers 5xx and HubSpot retries).
 */
export async function runHubspotCreateEventAction(
  call: HubspotAppCall,
  deps: HubspotWorkflowActionDeps,
): Promise<HubspotWorkflowActionResult> {
  const refused = verify(call, true);
  if (refused) return refused;
  const parsed = parseHubspotWorkflowAction(jsonOf(call.rawBody));
  if (!parsed.ok) {
    return parsed.reason === 'event_type' ? answer('refused', COPY.eventType) : { kind: 'invalid' };
  }
  const input = parsed.input;
  const picked = pickWorkflowConnection(
    await hubspotAppConnections(input.portalId),
    input.workspaceId,
  );
  if ('refused' in picked) return answer('refused', picked.refused);
  return span(
    'hubspot.workflow_action',
    {
      orgId: picked.orgId,
      workspaceId: picked.workspaceId,
      'weir.hubspot_connection_id': picked.connectionId,
    },
    () => publishWorkflowEvent(picked, input, call.now, deps),
  );
}

async function publishWorkflowEvent(
  target: HubspotAppConnection,
  input: HubspotWorkflowActionInput,
  now: Date,
  deps: HubspotWorkflowActionDeps,
): Promise<HubspotWorkflowActionResult> {
  const base = tenantOf(target);
  const row = await withTenant(base, async (tx) => {
    const [found] = await tx
      .select({
        name: hubspotConnections.name,
        authKind: hubspotConnections.authKind,
        workflowActions: hubspotConnections.workflowActions,
      })
      .from(hubspotConnections)
      .where(eq(hubspotConnections.id, target.connectionId));
    if (found) {
      await tx
        .update(hubspotConnections)
        .set({ lastWorkflowActionAt: now.toISOString() })
        .where(eq(hubspotConnections.id, target.connectionId as HubspotConnectionId));
    }
    return found;
  });
  if (row?.authKind !== 'oauth') return answer('refused', COPY.notConnected);
  if (!row.workflowActions) return answer('refused', COPY.turnedOff);

  const source = {
    kind: 'channel',
    id: target.connectionId,
    label: hubspotWorkflowSourceLabel(row.name),
  } as const;
  const basis = {
    kind: 'channel',
    conversationId: `hubspot-workflow-${input.portalId}`,
    clientMessageId: hubspotCallbackKey(input.callbackId),
  } as const;
  // A call HubSpot delivers again (a retry after a timeout) answers with the first event.
  const key = resolveIdempotencyKey({ source, basis, explicitKey: undefined, replay: false });
  if (key) {
    const [first] = await withTenant(base, (tx) =>
      tx
        .select({ id: events.id })
        .from(events)
        .where(
          and(
            eq(events.workspaceId, target.workspaceId),
            eq(events.status, 'accepted'),
            eq(events.idempotencyKey, key),
          ),
        )
        .limit(1),
    );
    if (first) return answer('accepted', COPY.accepted, first.id);
  }

  try {
    const result = await publish(
      {
        orgId: target.orgId,
        workspaceIds: [target.workspaceId],
        actor: { kind: 'integration', id: target.connectionId, label: row.name },
      },
      {
        workspaceId: target.workspaceId,
        name: input.eventType,
        data: hubspotWorkflowEventData(input),
        source,
        principal: {
          kind: 'integration',
          integration: 'hubspot',
          connectionId: target.connectionId,
          workspaceId: target.workspaceId,
        },
        idempotencyBasis: basis,
      },
      { ...deps.gateway, clock: deps.clock },
    );
    if (result.accepted) return answer('accepted', COPY.accepted, result.event.id);
    if (result.duplicateOf) return answer('accepted', COPY.accepted, result.duplicateOf);
    const failed = result.checks.find((c) => c.ok === false);
    const retryAfter = result.rateLimit?.retryAfterSeconds;
    if (failed?.k === 'Rate limit' && typeof retryAfter === 'number') {
      return { kind: 'rate_limited', retryAfterSeconds: Math.max(1, Math.ceil(retryAfter)) };
    }
    return answer(
      'refused',
      COPY.refused(result.event.reason ?? 'The gateway blocked it.'),
      result.event.id,
    );
  } catch (error) {
    // Input that cannot form an event, or an archived workspace: a refusal HubSpot should not
    // retry. Anything else is transient and answered with 5xx by the api.
    if (error instanceof WeirError && error.httpStatus < 500) {
      return answer('refused', COPY.refused(error.detail));
    }
    throw error;
  }
}

// ---------------------------------------------------------------------------------------------
// "Weir workspace" options

export interface HubspotWorkflowOption {
  label: string;
  value: string;
  description: string;
}

export type HubspotWorkflowOptionsResult =
  | Refused
  | { kind: 'invalid' }
  | { kind: 'options'; options: HubspotWorkflowOption[] };

/** The workspaces that connected the calling portal with "Connect with HubSpot", by name. */
export async function hubspotWorkflowWorkspaceOptions(
  call: HubspotAppCall,
): Promise<HubspotWorkflowOptionsResult> {
  const refused = verify(call, true);
  if (refused) return refused;
  const parsed = hubspotWorkflowOptionsRequestSchema.safeParse(jsonOf(call.rawBody));
  if (!parsed.success) return { kind: 'invalid' };
  const query = parsed.data.fetchOptions?.q?.trim().toLowerCase() ?? '';
  const targets = (await hubspotAppConnections(parsed.data.origin.portalId)).slice(
    0,
    HUBSPOT_WORKFLOW_LIMITS.workspaceOptionsMax,
  );
  const options: HubspotWorkflowOption[] = [];
  for (const target of targets) {
    const found = await withTenant(tenantOf(target), (tx) =>
      tx
        .select({ workspace: workspaces.name, organisation: organisations.name })
        .from(workspaces)
        .innerJoin(organisations, eq(organisations.id, workspaces.orgId))
        .where(eq(workspaces.id, target.workspaceId))
        .then((rows) => rows[0]),
    );
    if (!found) continue;
    const option = {
      label: found.workspace.slice(0, 100),
      value: target.workspaceId,
      description: found.organisation.slice(0, 100),
    };
    if (
      query === '' ||
      option.label.toLowerCase().includes(query) ||
      option.description.toLowerCase().includes(query)
    ) {
      options.push(option);
    }
  }
  return { kind: 'options', options };
}
