// What the "New flow" dialog offers for event and webhook triggers (T5.5, FR-60, D-154): the
// event names accepted in the workspace in the last 7 days with their counts, and the workspace's
// active inbound webhooks with how many signed deliveries reached the gateway today (in the
// organisation's time zone). Both run in withTenant() (RLS, SEC-01), need `flows:write` (the dialog
// is for people who create flows) and `events:read` (they reveal event names and volumes).

import { authorize } from '@weir/auth/authz';
import { schema, type WorkspaceId, withTenant } from '@weir/db';
import { span } from '@weir/telemetry';
import { sql } from 'drizzle-orm';
import { assertFlowAccess, type FlowActor } from './access';

const { events, webhooks } = schema;

export const TRIGGER_OPTION_LIMITS = {
  /** Event name chips shown under the input. */
  recentEventNames: 12,
  /** How far back the chips look. */
  recentDays: 7,
  /**
   * The chips count at most this many of the newest accepted events, so the query stays a bounded
   * range scan of `events_accepted_ts_idx` however busy the workspace is.
   */
  recentScanMax: 5_000,
  webhooks: 50,
} as const;

export interface RecentEventName {
  name: string;
  /** Accepted, non-test events with this name among the newest `recentScanMax` of the window. */
  count: number;
}

export interface TriggerWebhook {
  id: string;
  name: string;
  /** The one event name the endpoint publishes (FR-113). */
  eventName: string;
  /** Webhook-sourced events with this name since midnight in `timeZone`. */
  receivedToday: number;
}

export interface NewFlowTriggerOptions {
  recentEvents: RecentEventName[];
  webhooks: TriggerWebhook[];
}

export interface TriggerOptionsInput {
  /** IANA zone that "today" is counted in (the organisation's, NFR-09). */
  timeZone: string;
  /** Defaults to the system clock. */
  now?: Date;
}

const validZone = (zone: string): string => {
  try {
    new Intl.DateTimeFormat('en-GB', { timeZone: zone });
    return zone;
  } catch {
    return 'UTC';
  }
};

/** Event name suggestions and webhooks for the New flow dialog. */
export async function newFlowTriggerOptions(
  actor: FlowActor,
  workspaceId: WorkspaceId,
  input: TriggerOptionsInput,
): Promise<NewFlowTriggerOptions> {
  assertFlowAccess(actor, workspaceId, 'flows:write');
  authorize(actor, 'events:read');
  const now = (input.now ?? new Date()).toISOString();
  const zone = validZone(input.timeZone);
  const since = new Date(
    Date.parse(now) - TRIGGER_OPTION_LIMITS.recentDays * 86_400_000,
  ).toISOString();
  const { tenant } = actor;
  return span('flow.trigger_options', { orgId: tenant.orgId, workspaceId }, () =>
    withTenant(tenant, async (tx) => {
      const recent = await tx.execute<{ name: string; count: number }>(sql`
        select name, count(*)::int as count from (
          select ${events.name} as name from ${events}
           where ${events.workspaceId} = ${workspaceId}
             and ${events.status} = 'accepted'
             and ${events.ts} >= ${since}::timestamptz
             and ${events.ts} <= ${now}::timestamptz
             and not ${events.test}
           order by ${events.ts} desc
           limit ${TRIGGER_OPTION_LIMITS.recentScanMax}
        ) latest
        group by name
        order by count desc, name
        limit ${TRIGGER_OPTION_LIMITS.recentEventNames}`);
      const hooks = await tx.execute<{
        id: string;
        name: string;
        event_name: string;
        received_today: number;
      }>(sql`
        select w.id, w.name, w.event_name,
          (select count(*)::int from ${events} e
            where e.workspace_id = w.workspace_id
              and e.name = w.event_name
              and e.ts >= (date_trunc('day', ${now}::timestamptz at time zone ${zone}) at time zone ${zone})
              and e.ts <= ${now}::timestamptz
              and e.source->>'kind' = 'webhook'
              and e.source->>'id' = w.id
              and not e.test) as received_today
          from ${webhooks} w
         where w.workspace_id = ${workspaceId}
           and w.status = 'active'
           and w.channel is null
         order by w.name
         limit ${TRIGGER_OPTION_LIMITS.webhooks}`);
      return {
        recentEvents: recent.rows.map((r) => ({ name: r.name, count: Number(r.count) })),
        webhooks: hooks.rows.map((r) => ({
          id: r.id,
          name: r.name,
          eventName: r.event_name,
          receivedToday: Number(r.received_today),
        })),
      };
    }),
  );
}
