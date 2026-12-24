// Settings services (T7.9, SPEC FR-04, FR-120, prototype gov-pages §4, D-09, D-42, D-159):
// General (organisation name and time zone), Workspaces (list, create with copied policies,
// rename, archive and restore), Billing and usage (plan, usage counters, manual invoices, plan
// change request) and the organisation export request. Every database access goes through
// withTenant() (golden rule 1); organisation-level ledger entries go to the primary workspace's
// chain (D-09) and summaries never name a person (D-95).

import { authorize, can, type Permission } from '@weir/auth/authz';
import {
  agents,
  flows,
  isId,
  newId,
  type OrgId,
  organisations,
  schema,
  type TenantCtx,
  type Tx,
  type WorkspaceId,
  withTenant,
  workspaces,
} from '@weir/db';
import { lockWorkspace } from '@weir/gateway';
import { append } from '@weir/ledger';
import {
  archiveWorkspaceSchema,
  Conflict,
  createWorkspaceSchema,
  type InvoiceStatus,
  NotFound,
  ORG_TIME_ZONES,
  PLAN_LABELS,
  PLAN_VALUES,
  type Plan,
  renameWorkspaceSchema,
  requestPlanChangeSchema,
  SETTINGS_COPY,
  updateOrgGeneralSchema,
  ValidationFailed,
} from '@weir/schemas';
import { createLogger, span } from '@weir/telemetry';
import { and, asc, count, desc, eq, inArray, isNull, sql } from 'drizzle-orm';
import { parseInput } from '../flows/access';
import { currentUsagePeriod } from './usage';

const { events, invoices, ledgerEntries, policies, usageCounters } = schema;
const logger = createLogger({ serviceName: 'weir-core' }).child({ component: 'settings' });

/** Who uses the Settings pages: the console request's tenant, role, workspace and user. */
export interface SettingsActor {
  tenant: TenantCtx;
  workspace: { id: WorkspaceId };
  role: string;
  user: { id: string; name: string };
}

export interface SettingsDeps {
  clock?: { now(): Date };
}

const systemClock = { now: () => new Date() };
const DAY_MS = 86_400_000;
/** Workspace cards show event counts up to this, then "10,000+" (as the lists, D-159). */
export const WORKSPACE_EVENT_COUNT_CAP = 10_000;

/** Authorises `permission` (when given) and checks the request's workspace is the tenant's. */
export function check(actor: SettingsActor, permission?: Permission): void {
  if (permission) authorize(actor, permission);
  if (!actor.tenant.workspaceIds.includes(actor.workspace.id)) {
    throw new NotFound('Workspace not found.');
  }
}

/** The organisation-wide context: every workspace of the organisation (members are org-wide). */
export async function orgTenant(actor: SettingsActor): Promise<{
  tenant: TenantCtx;
  primaryWorkspaceId: WorkspaceId;
}> {
  const { orgId } = actor.tenant;
  const rows = await withTenant({ ...actor.tenant, workspaceIds: [] }, async (tx) => {
    const ids = await tx
      .select({ id: workspaces.id })
      .from(workspaces)
      .where(eq(workspaces.orgId, orgId));
    const [org] = await tx
      .select({ primary: organisations.primaryWorkspaceId })
      .from(organisations)
      .where(eq(organisations.id, orgId));
    return { ids: ids.map((row) => row.id), primary: org?.primary ?? null };
  });
  if (!rows.primary) throw new NotFound('Organisation not found.');
  return {
    tenant: { ...actor.tenant, workspaceIds: rows.ids },
    primaryWorkspaceId: rows.primary,
  };
}

const actorOf = (actor: SettingsActor) => actor.tenant.actor;

const CHANGE_WORDS: Record<string, string> = { name: 'name', timeZone: 'time zone' };

// ---------------------------------------------------------------------------------------------
// General

export interface OrgGeneral {
  name: string;
  slug: string;
  region: string;
  timeZone: string;
  currency: string;
  plan: Plan;
  updatedAt: string;
}

async function readGeneral(tx: Tx, orgId: OrgId, lock = false): Promise<OrgGeneral> {
  const query = tx
    .select({
      name: organisations.name,
      slug: organisations.slug,
      region: organisations.region,
      timeZone: organisations.timeZone,
      plan: organisations.plan,
      updatedAt: organisations.updatedAt,
    })
    .from(organisations)
    .where(eq(organisations.id, orgId))
    .limit(1);
  const [row] = lock ? await query.for('update') : await query;
  if (!row) throw new NotFound('Organisation not found.');
  const settings = await tx.execute<{ currency: string }>(
    sql`select currency from org_settings where org_id = ${orgId}`,
  );
  const plan = (PLAN_VALUES as readonly string[]).includes(row.plan) ? (row.plan as Plan) : 'trial';
  return { ...row, plan, currency: settings.rows[0]?.currency ?? 'GBP' };
}

/** Settings > General. Every member may read it. */
export async function getOrgGeneral(actor: SettingsActor): Promise<OrgGeneral> {
  check(actor);
  return withTenant(actor.tenant, (tx) => readGeneral(tx, actor.tenant.orgId));
}

/**
 * "Save" on General (`org:update`): name and time zone. Writes one `org.updated` with before and
 * after of the changed keys in the primary workspace's chain (D-09); nothing changed writes
 * nothing. A form loaded before another save is Conflict.
 */
export async function updateOrgGeneral(
  actor: SettingsActor,
  input: unknown,
): Promise<{ changed: string[]; general: OrgGeneral }> {
  check(actor, 'org:update');
  const parsed = parseInput(updateOrgGeneralSchema, input, 'Check the organisation settings.');
  const { tenant, primaryWorkspaceId } = await orgTenant(actor);
  return span('settings.update_general', { orgId: tenant.orgId }, () =>
    withTenant(tenant, async (tx) => {
      const before = await readGeneral(tx, tenant.orgId, true);
      if (Date.parse(before.updatedAt) !== Date.parse(parsed.expectedUpdatedAt)) {
        throw new Conflict(SETTINGS_COPY.stale);
      }
      // New zones come from the list; a stored zone outside it is kept (D-159).
      if (
        parsed.timeZone !== before.timeZone &&
        !(ORG_TIME_ZONES as readonly string[]).includes(parsed.timeZone)
      ) {
        throw new ValidationFailed('Check the organisation settings.', [
          { path: 'timeZone', message: 'Choose a time zone from the list' },
        ]);
      }
      const changes: Record<string, { before: string; after: string }> = {};
      if (before.name !== parsed.name) changes.name = { before: before.name, after: parsed.name };
      if (before.timeZone !== parsed.timeZone) {
        changes.timeZone = { before: before.timeZone, after: parsed.timeZone };
      }
      const changed = Object.keys(changes);
      if (changed.length === 0) return { changed, general: before };
      await tx
        .update(organisations)
        .set({ name: parsed.name, timeZone: parsed.timeZone })
        .where(eq(organisations.id, tenant.orgId));
      await append(tx, tenant, {
        workspaceId: primaryWorkspaceId,
        type: 'org.updated',
        actor: actorOf(actor),
        subject: { kind: 'org', id: tenant.orgId },
        summary: `Organisation settings changed: ${changed.map((key) => CHANGE_WORDS[key] ?? key).join(', ')}`,
        payload: { changes },
      });
      return { changed, general: await readGeneral(tx, tenant.orgId) };
    }),
  );
}

// ---------------------------------------------------------------------------------------------
// Workspaces

export interface WorkspaceCard {
  id: WorkspaceId;
  name: string;
  description: string | null;
  primary: boolean;
  archivedAt: string | null;
  agents: number;
  flows: number;
  /** Capped at WORKSPACE_EVENT_COUNT_CAP + 1 (shown as "10,000+"). */
  events: number;
}

/** Settings > Workspaces: active workspaces oldest first, then archived ones. */
export async function listWorkspaceCards(actor: SettingsActor): Promise<WorkspaceCard[]> {
  check(actor);
  const { tenant, primaryWorkspaceId } = await orgTenant(actor);
  return withTenant(tenant, async (tx) => {
    const rows = await tx
      .select({
        id: workspaces.id,
        name: workspaces.name,
        description: workspaces.description,
        archivedAt: workspaces.archivedAt,
      })
      .from(workspaces)
      .where(eq(workspaces.orgId, tenant.orgId))
      .orderBy(asc(workspaces.createdAt), asc(workspaces.id));
    const ids = rows.map((row) => row.id);
    if (ids.length === 0) return [];
    const agentCounts = await tx
      .select({ ws: agents.workspaceId, n: count() })
      .from(agents)
      .where(and(inArray(agents.workspaceId, ids), isNull(agents.deletedAt)))
      .groupBy(agents.workspaceId);
    const flowCounts = await tx
      .select({ ws: flows.workspaceId, n: count() })
      .from(flows)
      .where(and(inArray(flows.workspaceId, ids), isNull(flows.deletedAt)))
      .groupBy(flows.workspaceId);
    const eventCounts = new Map<string, number>();
    for (const id of ids) {
      const capped = tx
        .select({ one: sql`1` })
        .from(events)
        .where(eq(events.workspaceId, id))
        .limit(WORKSPACE_EVENT_COUNT_CAP + 1)
        .as('capped');
      const [row] = await tx.select({ n: count() }).from(capped);
      eventCounts.set(id, row?.n ?? 0);
    }
    const byWs = (list: { ws: string; n: number }[]) => new Map(list.map((r) => [r.ws, r.n]));
    const agentMap = byWs(agentCounts);
    const flowMap = byWs(flowCounts);
    const cards = rows.map((row) => ({
      ...row,
      primary: row.id === primaryWorkspaceId,
      agents: agentMap.get(row.id) ?? 0,
      flows: flowMap.get(row.id) ?? 0,
      events: eventCounts.get(row.id) ?? 0,
    }));
    return [...cards.filter((c) => !c.archivedAt), ...cards.filter((c) => c.archivedAt)];
  });
}

const sameName = (a: string, b: string) =>
  a.localeCompare(b, 'en-GB', { sensitivity: 'base' }) === 0;

async function assertUniqueName(
  tx: Tx,
  orgId: OrgId,
  name: string,
  except?: WorkspaceId,
): Promise<void> {
  const rows = await tx
    .select({ id: workspaces.id, name: workspaces.name })
    .from(workspaces)
    .where(eq(workspaces.orgId, orgId));
  if (rows.some((row) => row.id !== except && sameName(row.name, name))) {
    throw new ValidationFailed('Check the workspace details.', [
      { path: 'name', message: SETTINGS_COPY.duplicateWorkspace },
    ]);
  }
}

/** Serialises workspace changes of one organisation (unique names, primary checks). */
async function lockOrgWorkspaces(tx: Tx, orgId: OrgId): Promise<void> {
  await tx.execute(
    sql`select pg_advisory_xact_lock(hashtext('weir.workspaces'), hashtext(${orgId}))`,
  );
}

/**
 * "New workspace" (`workspaces:manage`, FR-04): the workspace, its policy (copied from the
 * current workspace or the D-05 defaults) and the genesis `workspace.created` of its chain.
 */
export async function createWorkspace(
  actor: SettingsActor,
  input: unknown,
): Promise<{ id: WorkspaceId; name: string }> {
  check(actor, 'workspaces:manage');
  const parsed = parseInput(createWorkspaceSchema, input, 'Check the workspace details.');
  const id = newId('ws');
  const sourceId = actor.workspace.id;
  const tenant: TenantCtx = { ...actor.tenant, workspaceIds: [sourceId, id] };
  const description = parsed.description || 'New workspace';
  return span('settings.create_workspace', { orgId: tenant.orgId }, () =>
    withTenant(tenant, async (tx) => {
      await lockOrgWorkspaces(tx, tenant.orgId);
      await assertUniqueName(tx, tenant.orgId, parsed.name);
      await tx
        .insert(workspaces)
        .values({ id, orgId: tenant.orgId, name: parsed.name, description });
      let copiedFrom: WorkspaceId | null = null;
      if (parsed.copyPolicies) {
        const [source] = await tx
          .select()
          .from(policies)
          .where(eq(policies.workspaceId, sourceId))
          .limit(1);
        if (!source) throw new NotFound('Workspace not found.');
        const { id: _id, workspaceId: _ws, createdAt: _c, updatedAt: _u, ...settings } = source;
        await tx.insert(policies).values({ ...settings, id: newId('pol'), workspaceId: id });
        copiedFrom = sourceId;
      } else {
        // D-05 default guardrails: the column defaults.
        await tx
          .insert(policies)
          .values({ id: newId('pol'), orgId: tenant.orgId, workspaceId: id });
      }
      await append(tx, tenant, {
        workspaceId: id,
        type: 'workspace.created',
        actor: actorOf(actor),
        subject: { kind: 'workspace', id },
        summary: `Workspace ${parsed.name} created`,
        payload: { name: parsed.name, orgId: tenant.orgId, primary: false, copiedFrom },
      });
      return { id, name: parsed.name };
    }),
  );
}

async function lockedWorkspace(tx: Tx, orgId: OrgId, workspaceId: WorkspaceId) {
  const [row] = await tx
    .select({
      id: workspaces.id,
      name: workspaces.name,
      description: workspaces.description,
      archivedAt: workspaces.archivedAt,
    })
    .from(workspaces)
    .where(and(eq(workspaces.id, workspaceId), eq(workspaces.orgId, orgId)))
    .for('update');
  if (!row) throw new NotFound('Workspace not found.');
  return row;
}

function workspaceIdOf(value: string): WorkspaceId {
  if (!isId('ws', value)) throw new NotFound('Workspace not found.');
  return value;
}

/** "Rename" (`workspaces:manage`): name and description, `workspace.updated` in its chain. */
export async function renameWorkspace(
  actor: SettingsActor,
  input: unknown,
): Promise<{ changed: boolean }> {
  check(actor, 'workspaces:manage');
  const parsed = parseInput(renameWorkspaceSchema, input, 'Check the workspace details.');
  const workspaceId = workspaceIdOf(parsed.workspaceId);
  const tenant: TenantCtx = { ...actor.tenant, workspaceIds: [workspaceId] };
  return withTenant(tenant, async (tx) => {
    await lockOrgWorkspaces(tx, tenant.orgId);
    const before = await lockedWorkspace(tx, tenant.orgId, workspaceId);
    const description = parsed.description || null;
    if (before.name === parsed.name && (before.description ?? null) === description) {
      return { changed: false };
    }
    await assertUniqueName(tx, tenant.orgId, parsed.name, workspaceId);
    await tx
      .update(workspaces)
      .set({ name: parsed.name, description })
      .where(eq(workspaces.id, workspaceId));
    await append(tx, tenant, {
      workspaceId,
      type: 'workspace.updated',
      actor: actorOf(actor),
      subject: { kind: 'workspace', id: workspaceId },
      summary: `Workspace renamed to ${parsed.name}`,
      payload: {
        before: { name: before.name, description: before.description },
        after: { name: parsed.name, description },
      },
    });
    return { changed: true };
  });
}

/**
 * "Archive" (`workspaces:manage`, D-159): the typed name must match; never the primary workspace.
 * Takes the gateway's workspace lock, so no event is accepted after this commits.
 */
export async function archiveWorkspace(
  actor: SettingsActor,
  input: unknown,
): Promise<{ primaryWorkspaceId: WorkspaceId }> {
  check(actor, 'workspaces:manage');
  const parsed = parseInput(archiveWorkspaceSchema, input, 'Check the confirmation.');
  const workspaceId = workspaceIdOf(parsed.workspaceId);
  const { primaryWorkspaceId } = await orgTenant(actor);
  if (workspaceId === primaryWorkspaceId) throw new Conflict(SETTINGS_COPY.primaryArchive);
  const tenant: TenantCtx = { ...actor.tenant, workspaceIds: [workspaceId] };
  const now = new Date().toISOString();
  return withTenant(tenant, async (tx) => {
    await lockOrgWorkspaces(tx, tenant.orgId);
    await lockWorkspace(tx, workspaceId);
    const row = await lockedWorkspace(tx, tenant.orgId, workspaceId);
    if (row.archivedAt) throw new Conflict(SETTINGS_COPY.alreadyArchived);
    if (parsed.confirmName.trim() !== row.name) {
      throw new ValidationFailed('Check the confirmation.', [
        { path: 'confirmName', message: SETTINGS_COPY.confirmName },
      ]);
    }
    await tx.update(workspaces).set({ archivedAt: now }).where(eq(workspaces.id, workspaceId));
    await append(tx, tenant, {
      workspaceId,
      type: 'workspace.archived',
      actor: actorOf(actor),
      subject: { kind: 'workspace', id: workspaceId },
      summary: `Workspace ${row.name} archived`,
      payload: { name: row.name },
    });
    return { primaryWorkspaceId };
  });
}

/** "Restore" (`workspaces:manage`): the archived workspace is back in the switcher and gateway. */
export async function restoreWorkspace(
  actor: SettingsActor,
  rawWorkspaceId: string,
): Promise<void> {
  check(actor, 'workspaces:manage');
  const workspaceId = workspaceIdOf(rawWorkspaceId);
  const tenant: TenantCtx = { ...actor.tenant, workspaceIds: [workspaceId] };
  await withTenant(tenant, async (tx) => {
    await lockOrgWorkspaces(tx, tenant.orgId);
    await lockWorkspace(tx, workspaceId);
    const row = await lockedWorkspace(tx, tenant.orgId, workspaceId);
    if (!row.archivedAt) throw new Conflict(SETTINGS_COPY.notArchived);
    await tx.update(workspaces).set({ archivedAt: null }).where(eq(workspaces.id, workspaceId));
    await append(tx, tenant, {
      workspaceId,
      type: 'workspace.restored',
      actor: actorOf(actor),
      subject: { kind: 'workspace', id: workspaceId },
      summary: `Workspace ${row.name} restored`,
      payload: { name: row.name },
    });
  });
}

// ---------------------------------------------------------------------------------------------
// Billing and usage

export interface UsageView {
  period: string;
  events: number;
  runs: number;
  steps: number;
  tokens: number;
  ledgerBytes: number;
  computedAt: string;
}

export interface InvoiceView {
  number: string;
  periodStart: string;
  periodEnd: string;
  issuedAt: string;
  amountPence: number;
  currency: string;
  status: InvoiceStatus;
}

export interface BillingView {
  plan: Plan;
  planLabel: string;
  timeZone: string;
  /** This month's counters; null before the first nightly count. */
  usage: UsageView | null;
  /** Null when the caller may not see invoices (`org:update`). */
  invoices: InvoiceView[] | null;
  lastPlanRequest: { plan: string; at: string } | null;
}

export const INVOICES_LIMIT = 24;

/** Settings > Billing and usage. Usage and plan for everyone; invoices for Owner and Admin. */
export async function getBilling(
  actor: SettingsActor,
  deps: SettingsDeps = {},
): Promise<BillingView> {
  check(actor);
  const now = (deps.clock ?? systemClock).now();
  const { tenant, primaryWorkspaceId } = await orgTenant(actor);
  const showInvoices = can(actor, 'org:update');
  return withTenant(tenant, async (tx) => {
    const general = await readGeneral(tx, tenant.orgId);
    const period = currentUsagePeriod(now, general.timeZone);
    const [usage] = await tx
      .select({
        period: usageCounters.period,
        events: usageCounters.events,
        runs: usageCounters.runs,
        steps: usageCounters.steps,
        tokens: usageCounters.tokens,
        ledgerBytes: usageCounters.ledgerBytes,
        computedAt: usageCounters.computedAt,
      })
      .from(usageCounters)
      .where(and(eq(usageCounters.orgId, tenant.orgId), eq(usageCounters.period, period)))
      .limit(1);
    const bills = showInvoices
      ? await tx
          .select({
            number: invoices.number,
            periodStart: invoices.periodStart,
            periodEnd: invoices.periodEnd,
            issuedAt: invoices.issuedAt,
            amountPence: invoices.amountPence,
            currency: invoices.currency,
            status: invoices.status,
          })
          .from(invoices)
          .where(eq(invoices.orgId, tenant.orgId))
          .orderBy(desc(invoices.issuedAt), desc(invoices.number))
          .limit(INVOICES_LIMIT)
      : null;
    const [request] = await tx
      .select({ payload: ledgerEntries.payload, ts: ledgerEntries.ts })
      .from(ledgerEntries)
      .where(
        and(
          eq(ledgerEntries.workspaceId, primaryWorkspaceId),
          eq(ledgerEntries.type, 'org.updated'),
          sql`${ledgerEntries.payload} ? 'planChangeRequested'`,
        ),
      )
      .orderBy(desc(ledgerEntries.seq))
      .limit(1);
    const requested = (request?.payload as { planChangeRequested?: unknown } | undefined)
      ?.planChangeRequested;
    return {
      plan: general.plan,
      planLabel: PLAN_LABELS[general.plan],
      timeZone: general.timeZone,
      usage: usage ?? null,
      invoices: bills,
      lastPlanRequest:
        request && typeof requested === 'string'
          ? { plan: requested, at: new Date(request.ts).toISOString() }
          : null,
    };
  });
}

/**
 * "Change plan" (Owner, `org:plan`, D-42): sales-led in v1. Records the request as `org.updated`
 * (`planChangeRequested`) in the primary chain; the plan itself is changed by sales.
 */
export async function requestPlanChange(actor: SettingsActor, input: unknown): Promise<void> {
  check(actor, 'org:plan');
  const parsed = parseInput(requestPlanChangeSchema, input, 'Choose a plan.');
  const { tenant, primaryWorkspaceId } = await orgTenant(actor);
  await withTenant(tenant, async (tx) => {
    const general = await readGeneral(tx, tenant.orgId);
    await append(tx, tenant, {
      workspaceId: primaryWorkspaceId,
      type: 'org.updated',
      actor: actorOf(actor),
      subject: { kind: 'org', id: tenant.orgId },
      summary: `Plan change to ${PLAN_LABELS[parsed.plan]} requested`,
      payload: { planChangeRequested: parsed.plan, currentPlan: general.plan },
    });
  });
  // The signal for sales (D-168): no personal data; `ops:requests` lists the details.
  logger.info(
    { orgId: tenant.orgId, opsRequest: 'plan_change', plan: parsed.plan },
    'ops request: plan change',
  );
}

// ---------------------------------------------------------------------------------------------
// Data and privacy

export interface OrgExportStatus {
  lastRequestedAt: string | null;
}

async function lastExport(tx: Tx, primaryWorkspaceId: WorkspaceId): Promise<string | null> {
  const [row] = await tx
    .select({ ts: ledgerEntries.ts })
    .from(ledgerEntries)
    .where(
      and(
        eq(ledgerEntries.workspaceId, primaryWorkspaceId),
        eq(ledgerEntries.type, 'org.export_requested'),
      ),
    )
    .orderBy(desc(ledgerEntries.seq))
    .limit(1);
  return row ? new Date(row.ts).toISOString() : null;
}

/** When the organisation export was last requested (Data and privacy). */
export async function getOrgExportStatus(actor: SettingsActor): Promise<OrgExportStatus> {
  check(actor);
  const { tenant, primaryWorkspaceId } = await orgTenant(actor);
  return withTenant(tenant, async (tx) => ({
    lastRequestedAt: await lastExport(tx, primaryWorkspaceId),
  }));
}

/**
 * "Request export" (Owner, `org:export`, D-159): writes `org.export_requested` in the primary
 * chain; operations prepare the archive (v1 runbook). One request per 24 hours.
 */
export async function requestOrgExport(
  actor: SettingsActor,
  deps: SettingsDeps = {},
): Promise<OrgExportStatus> {
  check(actor, 'org:export');
  const now = (deps.clock ?? systemClock).now();
  const { tenant, primaryWorkspaceId } = await orgTenant(actor);
  const status = await withTenant(tenant, async (tx) => {
    // Serialise requests of the organisation (two clicks at once give one entry).
    await tx.execute(
      sql`select pg_advisory_xact_lock(hashtext('weir.org_export'), hashtext(${tenant.orgId}))`,
    );
    const last = await lastExport(tx, primaryWorkspaceId);
    if (last && now.getTime() - Date.parse(last) < DAY_MS) {
      throw new Conflict(SETTINGS_COPY.exportTooSoon);
    }
    const workspaceCount = await tx
      .select({ n: count() })
      .from(workspaces)
      .where(eq(workspaces.orgId, tenant.orgId));
    const entry = await append(tx, tenant, {
      workspaceId: primaryWorkspaceId,
      type: 'org.export_requested',
      actor: actorOf(actor),
      subject: { kind: 'org', id: tenant.orgId },
      summary: 'Full organisation export requested',
      payload: { workspaces: workspaceCount[0]?.n ?? 0, delivery: 'owners_by_email' },
    });
    return { lastRequestedAt: new Date(entry.ts).toISOString() };
  });
  // The signal for operations (D-168): no personal data; `ops:requests` lists the details.
  logger.info(
    { orgId: tenant.orgId, opsRequest: 'org_export' },
    'ops request: organisation export',
  );
  return status;
}
