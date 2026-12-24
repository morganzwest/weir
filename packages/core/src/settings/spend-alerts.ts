// Spend alerts (SPEC FR-47, FR-102, D-284): rules on a workspace or one agent that tell owners and
// admins when spend today or this month reaches an amount, or an agent's spend today reaches a
// share of its daily budget. Owners and admins manage them on Settings > Billing and usage
// (`org:update`); every member sees them. Each change is written to the ledger in the rule's
// workspace chain; summaries name the agent or workspace, never a person (D-95).
//
// The engine's `spend_alerts.check` cron job checks every organisation with an active rule every
// few minutes (checkOrgSpendAlerts). A rule fires at most once per day or month: a compare-and-set
// on `last_period` decides which check raises it, and the notifier's dedupe key and Teams flood
// rule (D-219) keep a repeat from reaching anyone twice.

import {
  type AgentId,
  agents,
  defaultNotifier,
  isId,
  type Notifier,
  newId,
  type OrgId,
  type SpendAlertRuleId,
  spendAlertOrgs,
  spendAlertRules,
  type TenantCtx,
  type Tx,
  type WorkspaceId,
  withTenant,
  workspaces,
} from '@weir/db';
import { append } from '@weir/ledger';
import {
  createSpendAlertSchema,
  dayInTimeZone,
  microToPence,
  monthStart,
  NotFound,
  SPEND_ALERT_LIMITS,
  SPEND_COPY,
  type SpendAlertCondition,
  type SpendAlertKind,
  type SpendAlertStatus,
  spendAlertConditionIssues,
  spendAlertConditionText,
  spendAlertPeriod,
  spendAlertReached,
  updateSpendAlertSchema,
  ValidationFailed,
} from '@weir/schemas';
import { span } from '@weir/telemetry';
import { and, asc, count, eq, inArray, isNull, sql } from 'drizzle-orm';
import { parseInput } from '../flows/access';
import { check, orgTenant, type SettingsActor, type SettingsDeps } from './settings';
import { loadSpendRows, orgTimeZone } from './spend';

const systemClock = { now: () => new Date() };

/** Where a rule stands now: spend so far in its period against its limit. */
export interface SpendAlertProgress {
  /** `YYYY-MM-DD` or `YYYY-MM`, organisation time zone. */
  period: string;
  spentMicroPence: number;
  /** The amount, or the agent's daily budget for a budget share. */
  limitPence: number;
  reached: boolean;
}

export interface SpendAlertView {
  id: SpendAlertRuleId;
  workspaceId: WorkspaceId;
  workspaceName: string;
  agentId: AgentId | null;
  agentName: string | null;
  /** The agent was deleted: the rule no longer fires. */
  agentDeleted: boolean;
  kind: SpendAlertKind;
  thresholdPence: number | null;
  percent: number | null;
  status: SpendAlertStatus;
  /** "Daily spend reaches £50.00". */
  condition: string;
  lastFiredAt: string | null;
  /** Null for a paused rule or one whose agent was deleted. */
  progress: SpendAlertProgress | null;
}

interface RuleRow {
  id: SpendAlertRuleId;
  workspaceId: WorkspaceId;
  agentId: AgentId | null;
  kind: SpendAlertKind;
  thresholdPence: number | null;
  percent: number | null;
  status: SpendAlertStatus;
  lastPeriod: string | null;
  lastFiredAt: string | null;
}

const ruleColumns = {
  id: spendAlertRules.id,
  workspaceId: spendAlertRules.workspaceId,
  agentId: spendAlertRules.agentId,
  kind: spendAlertRules.kind,
  thresholdPence: spendAlertRules.thresholdPence,
  percent: spendAlertRules.percent,
  status: spendAlertRules.status,
  lastPeriod: spendAlertRules.lastPeriod,
  lastFiredAt: spendAlertRules.lastFiredAt,
};

interface Scope {
  workspaceName: string;
  agentName: string | null;
  agentDeleted: boolean;
  budgetPence: number | null;
}

/** Workspace and agent names (and budgets) of `rules`. */
async function scopesOf(
  tx: Tx,
  orgId: OrgId,
  rules: readonly RuleRow[],
): Promise<Map<string, Scope>> {
  const wsRows = await tx
    .select({ id: workspaces.id, name: workspaces.name })
    .from(workspaces)
    .where(eq(workspaces.orgId, orgId));
  const wsNames = new Map(wsRows.map((w) => [w.id, w.name]));
  const agentIds = [...new Set(rules.flatMap((r) => (r.agentId ? [r.agentId] : [])))];
  const agentRows =
    agentIds.length > 0
      ? await tx
          .select({
            id: agents.id,
            name: agents.name,
            deletedAt: agents.deletedAt,
            budget: agents.dailyBudgetPence,
          })
          .from(agents)
          .where(inArray(agents.id, agentIds))
      : [];
  const agentById = new Map(agentRows.map((a) => [a.id, a]));
  return new Map(
    rules.map((rule) => {
      const agent = rule.agentId ? agentById.get(rule.agentId) : undefined;
      return [
        rule.id,
        {
          workspaceName: wsNames.get(rule.workspaceId) ?? 'Unknown workspace',
          agentName: rule.agentId ? (agent?.name ?? 'Unknown agent') : null,
          agentDeleted: rule.agentId !== null && (!agent || agent.deletedAt !== null),
          budgetPence: agent?.budget ?? null,
        },
      ];
    }),
  );
}

/** Spend so far in each rule's period, from the same rows as the dashboard (D-283). */
async function progressOf(
  tx: Tx,
  orgId: OrgId,
  rules: readonly RuleRow[],
  scopes: ReadonlyMap<string, Scope>,
  now: Date,
): Promise<Map<string, SpendAlertProgress>> {
  const progress = new Map<string, SpendAlertProgress>();
  const live = rules.filter(
    (rule) => rule.status === 'active' && !scopes.get(rule.id)?.agentDeleted,
  );
  if (live.length === 0) return progress;
  const timeZone = await orgTimeZone(tx, orgId);
  const today = dayInTimeZone(now, timeZone);
  const month = monthStart(today);
  const rows = await loadSpendRows(tx, {
    orgId,
    workspaceIds: [...new Set(live.map((rule) => rule.workspaceId))],
    timeZone,
    from: live.some((rule) => rule.kind === 'monthly') ? month : today,
    today,
  });
  for (const rule of live) {
    const since = rule.kind === 'monthly' ? month : today;
    let spent = 0;
    for (const row of rows) {
      if (row.day < since || row.workspaceId !== rule.workspaceId) continue;
      if (rule.agentId !== null && row.agentId !== rule.agentId) continue;
      spent += row.costMicroPence;
    }
    const budgetPence = scopes.get(rule.id)?.budgetPence ?? null;
    const limitPence =
      rule.kind === 'budget_percent' ? (budgetPence ?? 0) : (rule.thresholdPence ?? 0);
    progress.set(rule.id, {
      period: spendAlertPeriod(rule.kind, today),
      spentMicroPence: spent,
      limitPence,
      reached: spendAlertReached(rule, spent, budgetPence),
    });
  }
  return progress;
}

function viewOf(
  rule: RuleRow,
  scope: Scope | undefined,
  progress: SpendAlertProgress | undefined,
): SpendAlertView {
  return {
    id: rule.id,
    workspaceId: rule.workspaceId,
    workspaceName: scope?.workspaceName ?? 'Unknown workspace',
    agentId: rule.agentId,
    agentName: scope?.agentName ?? null,
    agentDeleted: scope?.agentDeleted ?? false,
    kind: rule.kind,
    thresholdPence: rule.thresholdPence,
    percent: rule.percent,
    status: rule.status,
    condition: spendAlertConditionText(rule),
    lastFiredAt: rule.lastFiredAt,
    progress: progress ?? null,
  };
}

/** What "Add spend alert" offers: live workspaces and their agents. */
export interface SpendAlertScopes {
  id: WorkspaceId;
  name: string;
  agents: { id: AgentId; name: string; dailyBudgetPence: number }[];
}

export interface SpendAlertsView {
  rules: SpendAlertView[];
  workspaces: SpendAlertScopes[];
}

const scopeName = (scope: Scope | undefined): string =>
  scope?.agentName ?? scope?.workspaceName ?? 'Unknown workspace';

/** Settings > Billing and usage, Spend alerts, with what a rule may watch. Every member may read them. */
export async function listSpendAlerts(
  actor: SettingsActor,
  deps: SettingsDeps = {},
): Promise<SpendAlertsView> {
  check(actor);
  const now = (deps.clock ?? systemClock).now();
  const { tenant } = await orgTenant(actor);
  return withTenant(tenant, async (tx) => {
    const rules = (await tx
      .select(ruleColumns)
      .from(spendAlertRules)
      .where(eq(spendAlertRules.orgId, tenant.orgId))
      .orderBy(asc(spendAlertRules.createdAt), asc(spendAlertRules.id))) as RuleRow[];
    const scopes = await scopesOf(tx, tenant.orgId, rules);
    const progress = await progressOf(tx, tenant.orgId, rules, scopes, now);
    const live = await tx
      .select({ id: workspaces.id, name: workspaces.name })
      .from(workspaces)
      .where(and(eq(workspaces.orgId, tenant.orgId), isNull(workspaces.archivedAt)))
      .orderBy(asc(workspaces.name));
    const liveAgents = await tx
      .select({
        id: agents.id,
        name: agents.name,
        workspaceId: agents.workspaceId,
        dailyBudgetPence: agents.dailyBudgetPence,
      })
      .from(agents)
      .where(and(eq(agents.orgId, tenant.orgId), eq(agents.kind, 'llm'), isNull(agents.deletedAt)))
      .orderBy(asc(agents.name));
    return {
      rules: rules.map((rule) => viewOf(rule, scopes.get(rule.id), progress.get(rule.id))),
      workspaces: live.map((w) => ({
        id: w.id,
        name: w.name,
        agents: liveAgents
          .filter((a) => a.workspaceId === w.id)
          .map(({ id, name, dailyBudgetPence }) => ({
            id,
            name,
            dailyBudgetPence: dailyBudgetPence ?? 0,
          })),
      })),
    };
  });
}

async function lockRule(tx: Tx, orgId: OrgId, ruleId: string): Promise<RuleRow> {
  if (!isId('spa', ruleId)) throw new NotFound(SPEND_COPY.notFound);
  const [rule] = (await tx
    .select(ruleColumns)
    .from(spendAlertRules)
    .where(and(eq(spendAlertRules.id, ruleId), eq(spendAlertRules.orgId, orgId)))
    .for('update')) as RuleRow[];
  if (!rule) throw new NotFound(SPEND_COPY.notFound);
  return rule;
}

const conditionOf = (rule: SpendAlertCondition): SpendAlertCondition => ({
  kind: rule.kind,
  thresholdPence: rule.thresholdPence,
  percent: rule.percent,
});

/** "Add spend alert" (`org:update`): a rule on a workspace or one of its agents. */
export async function createSpendAlert(
  actor: SettingsActor,
  input: unknown,
  deps: SettingsDeps = {},
): Promise<SpendAlertView> {
  check(actor, 'org:update');
  const parsed = parseInput(createSpendAlertSchema, input, SPEND_COPY.check);
  const { tenant } = await orgTenant(actor);
  const workspaceId = parsed.workspaceId as WorkspaceId;
  if (!tenant.workspaceIds.includes(workspaceId)) {
    throw new ValidationFailed(SPEND_COPY.check, [
      { path: 'workspaceId', message: SPEND_COPY.workspace },
    ]);
  }
  const now = (deps.clock ?? systemClock).now();
  return span('spend_alert.create', { orgId: tenant.orgId, workspaceId }, () =>
    withTenant(tenant, async (tx) => {
      const [workspace] = await tx
        .select({ id: workspaces.id })
        .from(workspaces)
        .where(and(eq(workspaces.id, workspaceId), isNull(workspaces.archivedAt)));
      if (!workspace) {
        throw new ValidationFailed(SPEND_COPY.check, [
          { path: 'workspaceId', message: SPEND_COPY.workspace },
        ]);
      }
      const agentId = parsed.agentId as AgentId | null;
      if (agentId) {
        const [agent] = await tx
          .select({ id: agents.id })
          .from(agents)
          .where(
            and(
              eq(agents.id, agentId),
              eq(agents.workspaceId, workspaceId),
              // D-256: a Jev calls no model, so it never spends.
              eq(agents.kind, 'llm'),
              isNull(agents.deletedAt),
            ),
          );
        if (!agent) {
          throw new ValidationFailed(SPEND_COPY.check, [
            { path: 'agentId', message: SPEND_COPY.agent },
          ]);
        }
      }
      // Serialise adds in the workspace so the limit holds under concurrent requests.
      await tx.execute(
        sql`select pg_advisory_xact_lock(hashtext(${`spend_alerts:${workspaceId}`}))`,
      );
      const [existing] = await tx
        .select({ n: count() })
        .from(spendAlertRules)
        .where(eq(spendAlertRules.workspaceId, workspaceId));
      if ((existing?.n ?? 0) >= SPEND_ALERT_LIMITS.perWorkspace) {
        throw new ValidationFailed(SPEND_COPY.tooMany, [
          { path: 'workspaceId', message: SPEND_COPY.tooMany },
        ]);
      }
      const id = newId('spa');
      await tx.insert(spendAlertRules).values({
        id,
        orgId: tenant.orgId,
        workspaceId,
        agentId,
        kind: parsed.kind,
        thresholdPence: parsed.thresholdPence,
        percent: parsed.percent,
        createdBy: tenant.userId ?? null,
      });
      const rule: RuleRow = {
        id,
        workspaceId,
        agentId,
        kind: parsed.kind,
        thresholdPence: parsed.thresholdPence,
        percent: parsed.percent,
        status: 'active',
        lastPeriod: null,
        lastFiredAt: null,
      };
      const scopes = await scopesOf(tx, tenant.orgId, [rule]);
      const scope = scopes.get(id);
      await append(tx, tenant, {
        workspaceId,
        type: 'spend_alert.created',
        actor: tenant.actor,
        subject: { kind: 'spend_alert', id },
        summary: `Spend alert added for ${scopeName(scope)}: ${spendAlertConditionText(rule)}`,
        payload: { workspaceId, agentId, ...conditionOf(rule) },
      });
      const progress = await progressOf(tx, tenant.orgId, [rule], scopes, now);
      return viewOf(rule, scope, progress.get(id));
    }),
  );
}

/**
 * "Edit spend alert" (`org:update`): the condition only. A changed condition may fire again in the
 * current period. Nothing changed writes nothing.
 */
export async function updateSpendAlert(
  actor: SettingsActor,
  ruleId: string,
  input: unknown,
): Promise<{ changed: boolean }> {
  check(actor, 'org:update');
  const parsed = parseInput(updateSpendAlertSchema, input, SPEND_COPY.check);
  const { tenant } = await orgTenant(actor);
  return withTenant(tenant, async (tx) => {
    const rule = await lockRule(tx, tenant.orgId, ruleId);
    const issues = spendAlertConditionIssues({ ...parsed, agentId: rule.agentId });
    if (issues.length > 0) throw new ValidationFailed(SPEND_COPY.check, issues);
    const before = conditionOf(rule);
    const after = conditionOf(parsed);
    if (JSON.stringify(before) === JSON.stringify(after)) return { changed: false };
    await tx
      .update(spendAlertRules)
      .set({ ...after, lastPeriod: null })
      .where(eq(spendAlertRules.id, rule.id));
    const scope = (await scopesOf(tx, tenant.orgId, [rule])).get(rule.id);
    await append(tx, tenant, {
      workspaceId: rule.workspaceId,
      type: 'spend_alert.updated',
      actor: tenant.actor,
      subject: { kind: 'spend_alert', id: rule.id },
      summary: `Spend alert for ${scopeName(scope)} changed: ${spendAlertConditionText(after)}`,
      payload: { changes: { condition: { before, after } } },
    });
    return { changed: true };
  });
}

/** "Pause" and "Resume" (`org:update`). A paused rule never fires. */
export async function setSpendAlertPaused(
  actor: SettingsActor,
  ruleId: string,
  paused: boolean,
): Promise<{ changed: boolean }> {
  check(actor, 'org:update');
  const { tenant } = await orgTenant(actor);
  return withTenant(tenant, async (tx) => {
    const rule = await lockRule(tx, tenant.orgId, ruleId);
    const status: SpendAlertStatus = paused ? 'paused' : 'active';
    if (rule.status === status) return { changed: false };
    await tx.update(spendAlertRules).set({ status }).where(eq(spendAlertRules.id, rule.id));
    const scope = (await scopesOf(tx, tenant.orgId, [rule])).get(rule.id);
    await append(tx, tenant, {
      workspaceId: rule.workspaceId,
      type: 'spend_alert.updated',
      actor: tenant.actor,
      subject: { kind: 'spend_alert', id: rule.id },
      summary: `Spend alert for ${scopeName(scope)} ${paused ? 'paused' : 'resumed'}`,
      payload: { changes: { status: { before: rule.status, after: status } } },
    });
    return { changed: true };
  });
}

/** "Delete" (`org:update`). Notifications it raised stay in the bell. */
export async function deleteSpendAlert(actor: SettingsActor, ruleId: string): Promise<void> {
  check(actor, 'org:update');
  const { tenant } = await orgTenant(actor);
  await withTenant(tenant, async (tx) => {
    const rule = await lockRule(tx, tenant.orgId, ruleId);
    const scope = (await scopesOf(tx, tenant.orgId, [rule])).get(rule.id);
    await tx.delete(spendAlertRules).where(eq(spendAlertRules.id, rule.id));
    await append(tx, tenant, {
      workspaceId: rule.workspaceId,
      type: 'spend_alert.deleted',
      actor: tenant.actor,
      subject: { kind: 'spend_alert', id: rule.id },
      summary: `Spend alert for ${scopeName(scope)} deleted: ${spendAlertConditionText(rule)}`,
      payload: { workspaceId: rule.workspaceId, agentId: rule.agentId, ...conditionOf(rule) },
    });
  });
}

// ---------------------------------------------------------------------------------------------
// The check (engine)

export interface SpendAlertCheckTarget {
  orgId: OrgId;
}

/** Every organisation with an active spend alert rule, for the cron job (IDs only). */
export async function spendAlertTargets(): Promise<SpendAlertCheckTarget[]> {
  return (await spendAlertOrgs()).map((orgId) => ({ orgId }));
}

export interface SpendAlertCheckDeps {
  notifier?: Notifier;
}

const checkActor = { kind: 'system', id: 'spend_alerts.check', label: 'Spend alert check' };

/**
 * Checks the organisation's active rules at `now` and raises a `spend_alert` notification for
 * each rule that reached its limit and has not fired in this period yet. Returns the rules fired.
 * Rules on archived workspaces or deleted agents do not fire.
 */
export async function checkOrgSpendAlerts(
  orgId: string,
  now: Date,
  deps: SpendAlertCheckDeps = {},
): Promise<SpendAlertRuleId[]> {
  if (!isId('org', orgId)) return [];
  const notifier = deps.notifier ?? defaultNotifier;
  const base: TenantCtx = { orgId, workspaceIds: [], actor: checkActor };
  return span('spend_alerts.check_org', { orgId }, async () => {
    const ids = await withTenant(base, async (tx) =>
      (
        await tx
          .select({ id: workspaces.id })
          .from(workspaces)
          .where(and(eq(workspaces.orgId, orgId), isNull(workspaces.archivedAt)))
      ).map((row) => row.id),
    );
    if (ids.length === 0) return [];
    const tenant: TenantCtx = { ...base, workspaceIds: ids };
    return withTenant(tenant, async (tx) => {
      const rules = (await tx
        .select(ruleColumns)
        .from(spendAlertRules)
        .where(
          and(
            eq(spendAlertRules.orgId, orgId),
            eq(spendAlertRules.status, 'active'),
            inArray(spendAlertRules.workspaceId, ids),
          ),
        )
        .orderBy(asc(spendAlertRules.id))) as RuleRow[];
      if (rules.length === 0) return [];
      const scopes = await scopesOf(tx, orgId, rules);
      const progress = await progressOf(tx, orgId, rules, scopes, now);
      const fired: SpendAlertRuleId[] = [];
      for (const rule of rules) {
        const state = progress.get(rule.id);
        if (!state?.reached || rule.lastPeriod === state.period) continue;
        // Compare-and-set: only one check fires the rule in a period.
        const claimed = await tx
          .update(spendAlertRules)
          .set({ lastPeriod: state.period, lastFiredAt: now.toISOString() })
          .where(
            and(
              eq(spendAlertRules.id, rule.id),
              eq(spendAlertRules.status, 'active'),
              sql`${spendAlertRules.lastPeriod} is distinct from ${state.period}`,
            ),
          )
          .returning({ id: spendAlertRules.id });
        if (claimed.length === 0) continue;
        await notifier.notify(tx, tenant, {
          workspaceId: rule.workspaceId,
          now,
          notice: {
            kind: 'spend_alert',
            ruleId: rule.id,
            period: state.period,
            scopeName: scopeName(scopes.get(rule.id)),
            ruleKind: rule.kind,
            spentPence: microToPence(state.spentMicroPence),
            limitPence: state.limitPence,
            percent: rule.kind === 'budget_percent' ? rule.percent : null,
            test: false,
          },
        });
        fired.push(rule.id);
      }
      return fired;
    });
  });
}
