// Call limits of connector tools (D-227): optional caps per minute and per day, enforced with the
// gateway's token buckets (`rate_buckets`, D-131) under the keys `mcp_minute:<contract id>` and
// `mcp_day:<contract id>`. A take is one atomic upsert per bucket in its own short transaction,
// so concurrent calls from any engine process never exceed a cap.
//
// Golden rule 4: step handlers never write the database. The handler does not: like the gateway
// publish that emit steps call, the limiter is a dependency of ConnectorTools that moves counter
// tokens only. It writes no run state, so the advancer's memoisation is unaffected; a retried
// attempt takes a token again because it calls the server again.

import type { OrgId, WorkspaceId } from '@weir/db';
import { withTenant } from '@weir/db';
import {
  type RateBucketSpec,
  returnRateBucketToken,
  secondsUntilToken,
  takeRateBucketToken,
} from '@weir/gateway';

export interface CallLimits {
  perMinute?: number | undefined;
  perDay?: number | undefined;
}

type CallLimitVerdict =
  | { ok: true }
  | { ok: false; window: 'minute' | 'day'; retryAfterSeconds: number };

export interface CallLimiter {
  /** Takes one call from each set limit of the tool behind `contractId`, or says which is spent. */
  take(
    tenant: { orgId: OrgId; workspaceId: WorkspaceId },
    contractId: string,
    limits: CallLimits,
    now: Date,
  ): Promise<CallLimitVerdict>;
}

const ENGINE_ACTOR = { kind: 'system', id: 'engine', label: 'Engine' } as const;
const DAY_SECONDS = 86_400;

/** The buckets of a tool's limits: per minute refills over 60 s, per day over 24 hours. */
export function callLimitBuckets(
  contractId: string,
  limits: CallLimits,
): { window: 'minute' | 'day'; spec: RateBucketSpec }[] {
  const buckets: { window: 'minute' | 'day'; spec: RateBucketSpec }[] = [];
  if (limits.perMinute) {
    buckets.push({
      window: 'minute',
      spec: { key: `mcp_minute:${contractId}`, limit: limits.perMinute, windowSeconds: 60 },
    });
  }
  if (limits.perDay) {
    buckets.push({
      window: 'day',
      spec: { key: `mcp_day:${contractId}`, limit: limits.perDay, windowSeconds: DAY_SECONDS },
    });
  }
  return buckets;
}

/** Limits in the gateway's token buckets (the default in the engine). */
export function postgresCallLimiter(): CallLimiter {
  return {
    async take(tenant, contractId, limits, now) {
      const buckets = callLimitBuckets(contractId, limits);
      if (buckets.length === 0) return { ok: true };
      return withTenant(
        { orgId: tenant.orgId, workspaceIds: [tenant.workspaceId], actor: ENGINE_ACTOR },
        async (tx) => {
          const taken: RateBucketSpec[] = [];
          for (const { window, spec } of buckets) {
            const state = await takeRateBucketToken(tx, tenant, spec, now);
            if (!state.granted) {
              // The other bucket's token goes back: this call does not happen.
              for (const done of taken) await returnRateBucketToken(tx, tenant.workspaceId, done);
              return {
                ok: false,
                window,
                retryAfterSeconds: secondsUntilToken({
                  ...state,
                  windowSeconds: spec.windowSeconds,
                }),
              };
            }
            taken.push(spec);
          }
          return { ok: true };
        },
      );
    },
  };
}

/** Counts in memory (tests and tools only: limits are per process). */
export function memoryCallLimiter(): CallLimiter {
  const used = new Map<string, number[]>();
  return {
    async take(tenant, contractId, limits, now) {
      const at = now.getTime();
      const checks: { window: 'minute' | 'day'; key: string; limit: number; span: number }[] = [];
      if (limits.perMinute) {
        checks.push({
          window: 'minute',
          key: `m:${tenant.workspaceId}:${contractId}`,
          limit: limits.perMinute,
          span: 60_000,
        });
      }
      if (limits.perDay) {
        checks.push({
          window: 'day',
          key: `d:${tenant.workspaceId}:${contractId}`,
          limit: limits.perDay,
          span: DAY_SECONDS * 1000,
        });
      }
      for (const check of checks) {
        const recent = (used.get(check.key) ?? []).filter((t) => t > at - check.span);
        used.set(check.key, recent);
        if (recent.length >= check.limit) {
          const oldest = recent[0] ?? at;
          return {
            ok: false,
            window: check.window,
            retryAfterSeconds: Math.max(1, Math.ceil((oldest + check.span - at) / 1000)),
          };
        }
      }
      for (const check of checks) used.get(check.key)?.push(at);
      return { ok: true };
    },
  };
}
