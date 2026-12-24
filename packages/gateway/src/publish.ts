// gateway.publish(): the only way an event enters Weir (CLAUDE.md golden rule 2, SPEC FR-20..24,
// §7.2, BUILD_PLAN §3.3). One transaction stores the event with every check result, appends the
// ledger entry, routes it when accepted and notifies live subscribers; nothing is visible unless
// all of it commits.

import {
  defaultNotifier,
  type EventId,
  newId,
  startJobQueue,
  type TenantCtx,
  withTenant,
} from '@weir/db';
import { append } from '@weir/ledger';
import { GatewayBlocked, NotFound, RateLimited, type WeirEvent } from '@weir/schemas';
import { getMeter, span } from '@weir/telemetry';
import { GATEWAY_CHECKS } from './checks';
import { resolveIdempotencyKey } from './idempotency-key';
import { invalidEvent, parsePublishInput } from './input';
import { eventLedgerEntry } from './ledger-entry';
import { createFlowRouter } from './routing/router';
import { runChecks } from './run-checks';
import {
  assertWorkspaceActive,
  eventExists,
  findCausation,
  findContract,
  gatewayFacts,
  getPolicy,
  insertEvent,
  lockWorkspace,
  notifyWorkspace,
} from './store';
import type {
  GatewayDeps,
  PendingEvent,
  PublishInput,
  PublishResult,
  RouteResult,
  Router,
} from './types';

const emptyRoute = (): RouteResult => ({ runIds: [], turnIds: [], resumedRunIds: [] });

/** A router that starts nothing (tests of the gateway alone). */
export const noRouting: Router = { route: async () => emptyRoute() };

/** The production router (FR-23, T2.3), used when the caller passes none. */
const defaultRouter: Router = createFlowRouter();

function clockNow(deps: GatewayDeps): Date {
  const now = deps.clock.now();
  if (!(now instanceof Date) || Number.isNaN(now.getTime())) {
    throw new TypeError('The gateway clock returned an invalid date.');
  }
  return now;
}

/**
 * Evaluates `input` against the FR-22 checks and stores it as accepted or blocked. Returns the
 * stored event for both outcomes (a blocked event is a result, not an error; see
 * {@link assertAccepted}). Throws ValidationFailed, before storing anything, for input that cannot
 * form an event, and NotFound when the workspace is not in `tenant`.
 *
 * Opens its own withTenant() transaction at READ COMMITTED. Never call it while holding another
 * transaction that appended to the same workspace's ledger: the two would wait on each other
 * (D-77).
 */
export async function publish(
  tenant: TenantCtx,
  input: PublishInput,
  deps: GatewayDeps,
): Promise<PublishResult> {
  const parsed = parsePublishInput(input);
  const { workspaceId } = parsed;
  if (!tenant.workspaceIds.includes(workspaceId)) throw new NotFound('Workspace not found.');
  const started = performance.now();
  // D-180: the router sends jobs under the workspace lock; the producer must be up before that.
  await startJobQueue();

  const result = await span(
    'gateway.publish',
    { orgId: tenant.orgId, workspaceId, 'weir.event.source_kind': parsed.source.kind },
    async (s) => {
      const outcome = await withTenant(tenant, async (tx): Promise<PublishResult> => {
        await lockWorkspace(tx, workspaceId);
        // D-159: an archived workspace accepts no events (read under the lock archiving takes).
        await assertWorkspaceActive(tx, workspaceId);
        // D-130: the caller's precondition, serialised with every publish of the workspace.
        const prepared = await deps.prepare?.(tx, tenant);
        const policy = await getPolicy(tx, workspaceId);

        // D-79: hop and correlation come from the causation event.
        let hop = 0;
        let correlationId = parsed.correlationId ?? prepared?.correlationId ?? null;
        if (parsed.causationId) {
          const cause = await findCausation(tx, workspaceId, parsed.causationId);
          if (!cause) {
            throw invalidEvent([
              { path: 'causationId', message: 'Causation event not found in this workspace' },
            ]);
          }
          if (correlationId && correlationId !== cause.correlationId) {
            throw invalidEvent([
              {
                path: 'correlationId',
                message: 'The correlation ID does not match the causation event',
              },
            ]);
          }
          hop = cause.hop + 1;
          correlationId = cause.correlationId;
        }

        // FR-25, D-08: a replay is a human action on an existing event of this workspace.
        const replayOf = (parsed.meta.replayOf ?? null) as EventId | null;
        if (replayOf) {
          if (parsed.source.kind !== 'human') {
            throw invalidEvent([
              { path: 'meta.replayOf', message: 'Only people can replay events' },
            ]);
          }
          if (!(await eventExists(tx, workspaceId, replayOf))) {
            throw invalidEvent([
              { path: 'meta.replayOf', message: 'Replayed event not found in this workspace' },
            ]);
          }
        }

        const idempotencyKey = resolveIdempotencyKey({
          source: parsed.source,
          explicitKey: parsed.idempotencyKey,
          basis: parsed.idempotencyBasis,
          replay: replayOf !== null,
        });

        const now = clockNow(deps);
        const pending: PendingEvent = {
          id: newId('evt'),
          workspaceId,
          ts: now.toISOString(),
          name: parsed.name,
          data: parsed.data,
          source: parsed.source,
          principal: parsed.principal,
          correlationId: correlationId ?? newId('cor'),
          causationId: parsed.causationId,
          hop,
          idempotencyKey,
          replayOf,
          test: parsed.test,
          meta: parsed.meta,
        };
        s.setAttributes({
          'weir.event_id': pending.id,
          'weir.correlation_id': pending.correlationId,
        });

        // D-115: the contract named like the event, at the pinned or live version.
        const contract = await findContract(tx, workspaceId, pending.name, parsed.contractVersion);
        if (contract) s.setAttribute('weir.contract_id', contract.id);

        const verdict = await runChecks(deps.checks ?? GATEWAY_CHECKS, {
          tenant,
          event: pending,
          policy,
          contract,
          now,
          facts: gatewayFacts(tx, workspaceId, { orgId: tenant.orgId, now }),
        });

        const event = await insertEvent(tx, {
          id: pending.id,
          orgId: tenant.orgId,
          workspaceId,
          ts: pending.ts,
          name: pending.name,
          data: pending.data,
          source: pending.source,
          correlationId: pending.correlationId,
          causationId: pending.causationId,
          hop,
          status: verdict.blocked ? 'blocked' : 'accepted',
          reason: verdict.blocked?.reason ?? null,
          checks: verdict.checks,
          contractId: contract?.id ?? null,
          contractVersion: contract?.version?.version ?? null,
          idempotencyKey,
          test: pending.test,
          meta: pending.meta,
        } satisfies WeirEvent);

        let routed = emptyRoute();
        if (verdict.blocked) {
          // FR-24, D-133: owners and admins hear about it (test events raise nothing, D-32).
          await (deps.notifier ?? defaultNotifier).notify(tx, tenant, {
            workspaceId,
            now: new Date(event.ts),
            notice: {
              kind: 'event_blocked',
              eventId: event.id,
              eventName: event.name,
              reason: event.reason ?? verdict.blocked.reason,
              check: event.checks.find((check) => check.ok === false)?.k ?? 'Gateway',
              test: event.test,
            },
          });
          await deps.onBlocked?.(tx, tenant, event);
        } else {
          routed = await (deps.router ?? defaultRouter).route(tx, tenant, event);
        }

        // Last, so the workspace's ledger lock (held until commit) does not cover the routing
        // (D-179, T8.3); the gateway lock above already orders publishes of the workspace.
        const entry = await append(tx, tenant, eventLedgerEntry(event));
        await notifyWorkspace(tx, workspaceId, pending.id);

        return {
          event,
          accepted: !verdict.blocked,
          checks: verdict.checks,
          duplicateOf: verdict.blocked?.duplicateOf ?? null,
          routed,
          ledgerSeq: entry.seq,
          ...(verdict.rateLimit ? { rateLimit: verdict.rateLimit } : {}),
        };
      });
      s.setAttribute('weir.event.status', outcome.event.status);
      if (!outcome.accepted) {
        const failed = outcome.checks.find((c) => c.ok === false);
        if (failed) s.setAttribute('weir.gateway.blocked_by', failed.k);
      }
      return outcome;
    },
  );

  const meter = getMeter('@weir/gateway');
  meter.createCounter('weir_events_total').add(1, { status: result.event.status });
  meter
    .createHistogram('weir_gateway_duration_ms', { unit: 'ms' })
    .record(performance.now() - started);
  return result;
}

/**
 * The error for a blocked publish: RateLimited (429 with `retryAfter`, D-131) when the Rate limit
 * check refused it, otherwise GatewayBlocked (422). Both carry every check and the stored event.
 */
export function blockedError(
  result: PublishResult,
  fallbackDetail = 'The gateway blocked the event.',
): GatewayBlocked | RateLimited {
  const detail = result.event.reason ?? fallbackDetail;
  const failed = result.checks.find((c) => c.ok === false);
  const retryAfter = result.rateLimit?.retryAfterSeconds;
  if (failed?.k === 'Rate limit' && typeof retryAfter === 'number') {
    return new RateLimited(detail, result.checks, retryAfter, { eventId: result.event.id });
  }
  return new GatewayBlocked(detail, result.checks, {
    eventId: result.event.id,
    duplicateOf: result.duplicateOf,
  });
}

/**
 * Throws GatewayBlocked (RFC 9457, 422 with `checks`), or RateLimited (429) for a rate-limited
 * event, when the event was blocked.
 */
export function assertAccepted(result: PublishResult): void {
  if (!result.accepted) throw blockedError(result);
}
