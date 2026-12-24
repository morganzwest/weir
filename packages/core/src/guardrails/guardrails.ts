// Guardrails services (T6.1, SPEC FR-100..104, prototype gov-pages §2, D-144): read and save the
// workspace policy settings (`policy.updated` with before and after of the changed keys, FR-100;
// turning loop detection off needs `confirmLoopDetectOff`, FR-101), edit an agent's daily budget
// (`agent.updated`, FR-102), list recent interventions (blocked events, FR-103) and simulate a
// runaway loop through gateway.publish() until it is blocked (FR-104, admin only). Every database
// access goes through withTenant() (golden rule 1) and ledger summaries name no person (D-95).

import { authorize, type Permission } from '@weir/auth/authz';
import {
  type AgentId,
  agents,
  type CorrelationId,
  type EventId,
  isId,
  type JobQueue,
  jobQueue,
  schema,
  type TenantCtx,
  type Tx,
  type UserId,
  type WorkspaceId,
  withTenant,
} from '@weir/db';
import { type Clock, getPolicy, publish, systemClock } from '@weir/gateway';
import { append } from '@weir/ledger';
import {
  AGENT_COPY,
  budgetSummary,
  Conflict,
  GUARDRAILS_COPY,
  NotFound,
  POLICY_SETTING_KEYS,
  POLICY_SETTING_LABELS,
  type PolicySettings,
  policyDiff,
  policySettingsSchema,
  QUEUE_NAMES,
  setAgentBudgetSchema,
  turnsLoopDetectionOff,
  updatePoliciesSchema,
  ValidationFailed,
} from '@weir/schemas';
import { span } from '@weir/telemetry';
import { and, count, desc, eq, gte, isNull, sql } from 'drizzle-orm';
import { recordAgentVersion } from '../agents/versions';
import { parseInput } from '../flows/access';

const { events, ledgerEntries, policies } = schema;

/** Who uses the Guardrails page: the console request's tenant, role, workspace and user. */
export interface GuardrailsActor {
  tenant: TenantCtx;
  workspace: { id: WorkspaceId };
  role: string;
  user: { id: string; name: string };
}

export interface GuardrailsDeps {
  clock?: Clock;
  /** Replaces the process job queue in tests (the subject key re-index, D-156). */
  queue?: JobQueue;
}

/** The Policies card: current settings, the version they were read at and the last change. */
export interface PolicySnapshot {
  settings: PolicySettings;
  updatedAt: string;
  /** From the newest `policy.updated` entry; null when the defaults were never changed. */
  lastChange: { by: string; at: string } | null;
}

/** One row of the Recent interventions card. */
export interface Intervention {
  id: string;
  name: string;
  reason: string;
  ts: string;
}

export interface Interventions {
  items: Intervention[];
  /** Blocked events in the last 24 hours. */
  lastDay: number;
}

export interface LoopSimulation {
  blocked: boolean;
  /** The gateway's block reason; null when the chain ran to the end. */
  reason: string | null;
  /** Events published, the blocked one included. */
  published: number;
  lastEventId: string;
  correlationId: string;
}

export const INTERVENTIONS_LIMIT = 8;
const DAY_MS = 86_400_000;
const LABEL_MAX = 200;

function workspaceOf(actor: GuardrailsActor, permission?: Permission): WorkspaceId {
  if (permission) authorize(actor, permission);
  const workspaceId = actor.workspace.id;
  if (!actor.tenant.workspaceIds.includes(workspaceId)) throw new NotFound('Workspace not found.');
  return workspaceId;
}

const settingsOf = (policy: Awaited<ReturnType<typeof getPolicy>>): PolicySettings =>
  policySettingsSchema.parse(
    Object.fromEntries(POLICY_SETTING_KEYS.map((key) => [key, policy[key]])),
  );

async function policyUpdatedAt(tx: Tx, workspaceId: WorkspaceId, lock: boolean): Promise<string> {
  const query = tx
    .select({ updatedAt: policies.updatedAt })
    .from(policies)
    .where(eq(policies.workspaceId, workspaceId))
    .limit(1);
  const [row] = lock ? await query.for('update') : await query;
  if (!row) throw new NotFound('Workspace not found.');
  return row.updatedAt;
}

async function snapshot(tx: Tx, workspaceId: WorkspaceId): Promise<PolicySnapshot> {
  const updatedAt = await policyUpdatedAt(tx, workspaceId, false);
  const settings = settingsOf(await getPolicy(tx, workspaceId));
  const [last] = await tx
    .select({ actor: ledgerEntries.actor, ts: ledgerEntries.ts })
    .from(ledgerEntries)
    .where(
      and(eq(ledgerEntries.workspaceId, workspaceId), eq(ledgerEntries.type, 'policy.updated')),
    )
    .orderBy(desc(ledgerEntries.seq))
    .limit(1);
  return {
    settings,
    updatedAt,
    lastChange: last ? { by: last.actor.label, at: new Date(last.ts).toISOString() } : null,
  };
}

/** The workspace's policy settings for the Policies card. Every member may read them. */
export async function getPolicySettings(actor: GuardrailsActor): Promise<PolicySnapshot> {
  const workspaceId = workspaceOf(actor);
  return withTenant(actor.tenant, (tx) => snapshot(tx, workspaceId));
}

/**
 * "Save policies" (FR-100, FR-101): validates the settings, refuses a stale form (Conflict) and a
 * loop detection switch-off without `confirmLoopDetectOff`, then writes the row and one
 * `policy.updated` with before and after of the changed keys. Nothing changed: writes nothing and
 * returns `changed: []`. The gateway reads the policy on every publish, so the next event is
 * checked against it. Adding a PII field sends one `subject_keys.reindex` job in the same
 * transaction, so data subject searches also find older rows by it (D-156). Needs
 * `policies:write`.
 */
export async function updatePolicies(
  actor: GuardrailsActor,
  input: unknown,
  deps: Pick<GuardrailsDeps, 'queue'> = {},
): Promise<{ changed: string[]; policy: PolicySnapshot }> {
  const workspaceId = workspaceOf(actor, 'policies:write');
  const parsed = parseInput(updatePoliciesSchema, input, GUARDRAILS_COPY.invalid);
  const { tenant } = actor;
  return span('guardrails.update_policies', { orgId: tenant.orgId, workspaceId }, () =>
    withTenant(tenant, async (tx) => {
      const updatedAt = await policyUpdatedAt(tx, workspaceId, true);
      if (Date.parse(updatedAt) !== Date.parse(parsed.expectedUpdatedAt)) {
        throw new Conflict(GUARDRAILS_COPY.changed);
      }
      const before = settingsOf(await getPolicy(tx, workspaceId));
      const after: PolicySettings = {
        ...parsed.settings,
        piiFields: [...parsed.settings.piiFields],
      };
      const diff = policyDiff(before, after);
      if (diff.keys.length === 0) return { changed: [], policy: await snapshot(tx, workspaceId) };
      if (turnsLoopDetectionOff(before, after) && parsed.confirmLoopDetectOff !== true) {
        throw new ValidationFailed(GUARDRAILS_COPY.confirmOffNeeded, [
          { path: 'confirmLoopDetectOff', message: GUARDRAILS_COPY.confirmOffNeeded },
        ]);
      }
      await tx
        .update(policies)
        .set({ ...after, piiFields: [...after.piiFields] })
        .where(eq(policies.workspaceId, workspaceId));
      await append(tx, tenant, {
        workspaceId,
        type: 'policy.updated',
        actor: tenant.actor,
        subject: { kind: 'policy', id: workspaceId },
        summary: `Policies changed: ${diff.keys.map((k) => POLICY_SETTING_LABELS[k]).join(', ')}`,
        payload: { before: diff.before, after: diff.after },
      });
      if (after.piiFields.some((field) => !before.piiFields.includes(field))) {
        await (deps.queue ?? jobQueue).send(
          tx,
          QUEUE_NAMES.subjectKeysReindex,
          { orgId: tenant.orgId, workspaceId },
          { singletonKey: workspaceId },
        );
      }
      return { changed: diff.keys, policy: await snapshot(tx, workspaceId) };
    }),
  );
}

/**
 * The budget dialog of the Agent budgets card (FR-102): sets one agent's daily budget and writes
 * `agent.updated` with before and after. The same value writes nothing. Needs `agents:write`.
 */
export async function setAgentBudget(
  actor: GuardrailsActor,
  agentId: string,
  input: unknown,
): Promise<{ id: string; name: string; dailyBudgetPence: number; changed: boolean }> {
  const workspaceId = workspaceOf(actor, 'agents:write');
  if (!isId('ag', agentId)) throw new NotFound(AGENT_COPY.notFound);
  const parsed = parseInput(setAgentBudgetSchema, input, 'The budget could not be saved.');
  const { tenant } = actor;
  return span('guardrails.agent_budget', { orgId: tenant.orgId, workspaceId }, () =>
    withTenant(tenant, async (tx) => {
      const [agent] = await tx
        .select({
          id: agents.id,
          name: agents.name,
          dailyBudgetPence: sql<number>`${agents.dailyBudgetPence}`,
        })
        .from(agents)
        .where(
          and(
            eq(agents.id, agentId as AgentId),
            eq(agents.workspaceId, workspaceId),
            isNull(agents.deletedAt),
            // D-257: a Jev has no budget to set.
            eq(agents.kind, 'llm'),
          ),
        )
        .for('update');
      if (!agent) throw new NotFound(AGENT_COPY.notFound);
      const next = parsed.dailyBudgetPence;
      if (next === agent.dailyBudgetPence) return { ...agent, changed: false };
      await tx.update(agents).set({ dailyBudgetPence: next }).where(eq(agents.id, agent.id));
      await append(tx, tenant, {
        workspaceId,
        type: 'agent.updated',
        actor: tenant.actor,
        subject: { kind: 'agent', id: agent.id },
        summary: budgetSummary(agent.name, agent.dailyBudgetPence, next),
        payload: {
          before: { dailyBudgetPence: agent.dailyBudgetPence },
          after: { dailyBudgetPence: next },
        },
      });
      await recordAgentVersion(tx, tenant, {
        workspaceId,
        agentId: agent.id,
        change: 'configuration',
      });
      return { id: agent.id, name: agent.name, dailyBudgetPence: next, changed: true };
    }),
  );
}

/**
 * The Recent interventions card (FR-103): the newest blocked events and the count of the last
 * 24 hours (served by the `events_blocked_ts_idx` partial index). Needs `events:read`.
 */
export async function listInterventions(
  actor: GuardrailsActor,
  deps: GuardrailsDeps = {},
): Promise<Interventions> {
  const workspaceId = workspaceOf(actor, 'events:read');
  const now = (deps.clock ?? systemClock).now();
  const since = new Date(now.getTime() - DAY_MS).toISOString();
  return withTenant(actor.tenant, async (tx) => {
    const blocked = and(eq(events.workspaceId, workspaceId), eq(events.status, 'blocked'));
    const rows = await tx
      .select({ id: events.id, name: events.name, reason: events.reason, ts: events.ts })
      .from(events)
      .where(blocked)
      .orderBy(desc(events.ts), desc(events.id))
      .limit(INTERVENTIONS_LIMIT);
    const [day] = await tx
      .select({ n: count() })
      .from(events)
      .where(and(blocked, gte(events.ts, since)));
    return {
      items: rows.map((r) => ({
        id: r.id,
        name: r.name,
        reason: r.reason ?? '',
        ts: new Date(r.ts).toISOString(),
      })),
      lastDay: Number(day?.n ?? 0),
    };
  });
}

/**
 * "Simulate a runaway loop" (FR-104, gov-pages §2.4): publishes `loop.test.ping` test events
 * through the gateway as the signed-in person, each caused by the previous one, hop 0 to
 * maxHops + 1, and
 * stops at the first blocked event. With loop detection on, the Hop limit check blocks hop
 * maxHops + 1. Admin only (`policies:write`, and `events:send` for the publishes).
 */
export async function simulateRunawayLoop(
  actor: GuardrailsActor,
  deps: GuardrailsDeps = {},
): Promise<LoopSimulation> {
  const workspaceId = workspaceOf(actor, 'policies:write');
  authorize(actor, 'events:send');
  // D-78: the session principal must be the tenant context's user and the source's ID.
  if (!isId('usr', actor.user.id) || actor.tenant.userId !== actor.user.id) {
    throw new NotFound('Workspace not found.');
  }
  const userId = actor.user.id as UserId;
  const clock = deps.clock ?? systemClock;
  const { maxHops } = await withTenant(actor.tenant, (tx) => getPolicy(tx, workspaceId));
  const suffix = ' (loop test)';
  const label = `${(actor.user.name.trim() || 'Person').slice(0, LABEL_MAX - suffix.length)}${suffix}`;
  return span('guardrails.simulate_loop', { orgId: actor.tenant.orgId, workspaceId }, async () => {
    let causationId: EventId | undefined;
    let correlationId: CorrelationId | undefined;
    let published = 0;
    for (let hop = 0; hop <= maxHops + 1; hop += 1) {
      const result = await publish(
        actor.tenant,
        {
          workspaceId,
          name: GUARDRAILS_COPY.loopEventName,
          data: { note: GUARDRAILS_COPY.loopNote, hop },
          source: { kind: 'human', id: userId, label },
          principal: { kind: 'session', userId },
          // A drill, not traffic: test events start no live runs and stay out of live counts.
          test: true,
          ...(causationId ? { causationId } : {}),
        },
        { clock },
      );
      published += 1;
      causationId = result.event.id as EventId;
      correlationId = result.event.correlationId as CorrelationId;
      if (!result.accepted) {
        return {
          blocked: true,
          reason: result.event.reason ?? null,
          published,
          lastEventId: result.event.id,
          correlationId: result.event.correlationId,
        };
      }
    }
    return {
      blocked: false,
      reason: null,
      published,
      lastEventId: causationId as string,
      correlationId: correlationId as string,
    };
  });
}
