// Hand-offs to people (D-275 to D-278): the console's side.
//
// - Settings (Owner and Admin, `api_keys:manage`, as Settings > Integrations): the bell's role,
//   the Teams point, and the HubSpot point (an assignee per HubSpot account and the internal
//   comment). Saving writes `handoff.settings_updated`; no row reads as the defaults.
// - The `conversation.handoff` contract: added once per workspace through the contracts service,
//   then granted per agent on the Access tab like any contract (golden rule 5).
// - The Hand-offs page (everyone who can read runs) and "Give back to agent" (approvers and
//   everyone above them): the conversation's agents answer again; `handoff.returned` is written in
//   the same transaction. A hand-off is given back once.
//
// Raising a hand-off is not here: the router, the turn worker and the advancer raise them through
// @weir/gateway's raiseHandoff() in their own transactions.

import { authorize, roleCan } from '@weir/auth/authz';
import {
  contracts,
  conversationHandoffs,
  type HandoffId,
  handoffSettings,
  hubspotConnections,
  isId,
  notificationTargets,
  schema,
  type TenantCtx,
  type Tx,
  type WorkspaceId,
  withTenant,
} from '@weir/db';
import { readWorkspaceHandoffSettings } from '@weir/gateway';
import { append } from '@weir/ledger';
import {
  Conflict,
  Forbidden,
  HANDOFF_CONTRACT,
  HANDOFF_CONTRACT_NAME,
  HANDOFF_COPY,
  HANDOFF_LIMITS,
  type HandoffSettingsView,
  type HandoffView,
  type ListHandoffsInput,
  listHandoffsSchema,
  NotFound,
  readHandoffDeliveries,
  type SaveHandoffSettingsInput,
  saveHandoffSettingsSchema,
  ValidationFailed,
} from '@weir/schemas';
import { span } from '@weir/telemetry';
import { and, asc, desc, eq, inArray, sql } from 'drizzle-orm';
import { createContract } from '../contracts/manage';
import { parseInput } from '../flows/access';

const { members, users } = schema;

export interface HandoffActor {
  tenant: TenantCtx;
  role: string;
}

function assertWorkspace(actor: HandoffActor, workspaceId: WorkspaceId): void {
  if (!actor.tenant.workspaceIds.includes(workspaceId)) throw new NotFound('Workspace not found.');
}

/** Settings: Owner and Admin, like the other integrations. */
function assertManage(actor: HandoffActor, workspaceId: WorkspaceId): void {
  authorize(actor, 'api_keys:manage');
  assertWorkspace(actor, workspaceId);
}

/** The list: anyone who can read runs. */
function assertRead(actor: HandoffActor, workspaceId: WorkspaceId): void {
  authorize(actor, 'runs:read');
  assertWorkspace(actor, workspaceId);
}

/** Give back: approvers, builders, admins and owners (not viewers). */
function assertGiveBack(actor: HandoffActor, workspaceId: WorkspaceId): void {
  if (!roleCan(actor.role, 'approvals:decide') && !roleCan(actor.role, 'runs:operate')) {
    throw new Forbidden(HANDOFF_COPY.forbidden);
  }
  assertWorkspace(actor, workspaceId);
}

function assertHandoffId(id: string): asserts id is HandoffId {
  if (!isId('hof', id)) throw new NotFound(HANDOFF_COPY.notFound);
}

// ---------------------------------------------------------------------------------------------
// Settings

async function settingsView(tx: Tx, workspaceId: WorkspaceId): Promise<HandoffSettingsView> {
  const settings = await readWorkspaceHandoffSettings(tx, workspaceId);
  const [contract] = await tx
    .select({ id: contracts.id })
    .from(contracts)
    .where(and(eq(contracts.workspaceId, workspaceId), eq(contracts.name, HANDOFF_CONTRACT_NAME)));
  const teams = await tx
    .select({ name: notificationTargets.name })
    .from(notificationTargets)
    .where(
      and(
        eq(notificationTargets.workspaceId, workspaceId),
        eq(notificationTargets.kind, 'teams'),
        eq(notificationTargets.status, 'active'),
        sql`'handoff_requested' = any(${notificationTargets.kinds})`,
      ),
    )
    .orderBy(asc(notificationTargets.createdAt), asc(notificationTargets.id));
  const hubspot = await tx
    .select({
      id: hubspotConnections.id,
      name: hubspotConnections.name,
      portalId: hubspotConnections.portalId,
    })
    .from(hubspotConnections)
    .where(eq(hubspotConnections.workspaceId, workspaceId))
    .orderBy(asc(hubspotConnections.createdAt), asc(hubspotConnections.id));
  return {
    ...settings,
    contractId: contract?.id ?? null,
    teamsChannels: teams.map((t) => t.name),
    hubspotConnections: hubspot,
  };
}

/** The workspace's hand-off points, the contract and what the points would reach. */
export async function getHandoffSettings(
  actor: HandoffActor,
  workspaceId: WorkspaceId,
): Promise<HandoffSettingsView> {
  assertManage(actor, workspaceId);
  return withTenant(actor.tenant, (tx) => settingsView(tx, workspaceId));
}

/** Saves the hand-off points. Assignees must belong to this workspace's HubSpot accounts. */
export async function saveHandoffSettings(
  actor: HandoffActor,
  workspaceId: WorkspaceId,
  input: SaveHandoffSettingsInput,
): Promise<HandoffSettingsView> {
  assertManage(actor, workspaceId);
  const parsed = parseInput(
    saveHandoffSettingsSchema,
    input,
    'The hand-off settings could not be saved. Fix the fields listed in errors and try again.',
  );
  const { tenant } = actor;
  return span('handoff_settings.save', { orgId: tenant.orgId, workspaceId }, () =>
    withTenant(tenant, async (tx) => {
      const connectionIds = new Set(
        (
          await tx
            .select({ id: hubspotConnections.id })
            .from(hubspotConnections)
            .where(eq(hubspotConnections.workspaceId, workspaceId))
        ).map((c) => c.id as string),
      );
      const unknown = parsed.hubspotAssignees.findIndex((a) => !connectionIds.has(a.connectionId));
      if (unknown >= 0) {
        throw new ValidationFailed(HANDOFF_COPY.settings.assigneeUnknown, [
          { path: `hubspotAssignees.${unknown}`, message: HANDOFF_COPY.settings.assigneeUnknown },
        ]);
      }
      const before = await readWorkspaceHandoffSettings(tx, workspaceId);
      const values = {
        bellRole: parsed.bellRole,
        teams: parsed.teams,
        hubspot: parsed.hubspot,
        hubspotComment: parsed.hubspotComment,
        hubspotAssignees: parsed.hubspotAssignees.map((a) => ({ ...a })),
        updatedBy: tenant.userId ?? null,
      };
      await tx
        .insert(handoffSettings)
        .values({ workspaceId, orgId: tenant.orgId, ...values })
        .onConflictDoUpdate({ target: handoffSettings.workspaceId, set: values });
      const summaryOf = (s: typeof before) => ({
        bellRole: s.bellRole,
        teams: s.teams,
        hubspot: s.hubspot,
        hubspotComment: s.hubspotComment,
        // HubSpot user IDs, never names (D-95).
        hubspotAssignees: s.hubspotAssignees.map((a) => ({
          connectionId: a.connectionId,
          actorId: a.actorId,
        })),
      });
      await append(tx, tenant, {
        workspaceId,
        type: 'handoff.settings_updated',
        actor: tenant.actor,
        subject: { kind: 'workspace', id: workspaceId },
        summary: HANDOFF_COPY.ledger.settings,
        payload: { before: summaryOf(before), after: summaryOf(parsed) },
      });
      return settingsView(tx, workspaceId);
    }),
  );
}

/**
 * D-275: adds the `conversation.handoff` contract to the workspace (through the contracts
 * service, so it is versioned and on the ledger like any other). Conflict when it exists.
 */
export async function addHandoffContract(
  actor: HandoffActor,
  workspaceId: WorkspaceId,
): Promise<HandoffSettingsView> {
  assertManage(actor, workspaceId);
  const existing = await withTenant(actor.tenant, async (tx) => {
    const [row] = await tx
      .select({ id: contracts.id })
      .from(contracts)
      .where(
        and(eq(contracts.workspaceId, workspaceId), eq(contracts.name, HANDOFF_CONTRACT_NAME)),
      );
    return row ?? null;
  });
  if (existing) throw new Conflict(HANDOFF_COPY.settings.contractExists);
  await createContract(actor, workspaceId, HANDOFF_CONTRACT);
  return withTenant(actor.tenant, (tx) => settingsView(tx, workspaceId));
}

// ---------------------------------------------------------------------------------------------
// Hand-offs

const viewColumns = {
  id: conversationHandoffs.id,
  status: conversationHandoffs.status,
  trigger: conversationHandoffs.trigger,
  actor: conversationHandoffs.actor,
  reason: conversationHandoffs.reason,
  summary: conversationHandoffs.summary,
  conversationId: conversationHandoffs.conversationId,
  channel: conversationHandoffs.channel,
  correlationId: conversationHandoffs.correlationId,
  eventId: conversationHandoffs.eventId,
  runId: conversationHandoffs.runId,
  agentId: conversationHandoffs.agentId,
  points: conversationHandoffs.points,
  deliveries: conversationHandoffs.deliveries,
  createdAt: conversationHandoffs.createdAt,
  returnedAt: conversationHandoffs.returnedAt,
  returnedBy: conversationHandoffs.returnedBy,
};

type ViewRow = { [K in keyof typeof viewColumns]: unknown };

/** Names of these users, limited to members of the reader's organisation (RLS on members). */
async function memberNames(tx: Tx, userIds: readonly string[]): Promise<Map<string, string>> {
  const ids = [...new Set(userIds)];
  if (ids.length === 0) return new Map();
  const rows = await tx
    .selectDistinct({ id: users.id, name: users.name })
    .from(members)
    .innerJoin(users, eq(users.id, members.userId))
    .where(inArray(members.userId, ids as never[]));
  return new Map(rows.map((row) => [row.id, row.name]));
}

async function toViews(tx: Tx, rows: ViewRow[]): Promise<HandoffView[]> {
  const names = await memberNames(
    tx,
    rows.map((r) => r.returnedBy).filter((id): id is string => typeof id === 'string'),
  );
  return rows.map((row) => toView(row, names));
}

function toView(row: ViewRow, names: Map<string, string>): HandoffView {
  const actor = (row.actor ?? {}) as { kind?: unknown; id?: unknown; label?: unknown };
  return {
    id: row.id as string,
    status: row.status as HandoffView['status'],
    trigger: row.trigger as HandoffView['trigger'],
    by: {
      kind: typeof actor.kind === 'string' ? actor.kind : 'system',
      id: typeof actor.id === 'string' ? actor.id : '',
      label: typeof actor.label === 'string' ? actor.label : HANDOFF_COPY.weir,
    },
    reason: row.reason as string,
    summary: row.summary as string,
    conversationId: (row.conversationId as string | null) ?? null,
    channel: (row.channel as HandoffView['channel']) ?? null,
    correlationId: (row.correlationId as string | null) ?? null,
    eventId: (row.eventId as string | null) ?? null,
    runId: (row.runId as string | null) ?? null,
    agentId: (row.agentId as string | null) ?? null,
    points: (Array.isArray(row.points) ? row.points : []) as HandoffView['points'],
    deliveries: readHandoffDeliveries(row.deliveries),
    createdAt: row.createdAt as string,
    returnedAt: (row.returnedAt as string | null) ?? null,
    returnedBy:
      typeof row.returnedBy === 'string'
        ? (names.get(row.returnedBy) ?? HANDOFF_COPY.formerMember)
        : null,
  };
}

function selectViews(tx: Tx) {
  return tx.select(viewColumns).from(conversationHandoffs);
}

/** The workspace's hand-offs, newest first (open ones first when no status is chosen). */
export async function listHandoffs(
  actor: HandoffActor,
  workspaceId: WorkspaceId,
  input: ListHandoffsInput = {},
): Promise<HandoffView[]> {
  assertRead(actor, workspaceId);
  const parsed = parseInput(listHandoffsSchema, input, 'The hand-offs could not be listed.');
  return withTenant(actor.tenant, async (tx) => {
    const rows = await selectViews(tx)
      .where(
        and(
          eq(conversationHandoffs.workspaceId, workspaceId),
          parsed.status ? eq(conversationHandoffs.status, parsed.status) : undefined,
        ),
      )
      .orderBy(
        sql`case when ${conversationHandoffs.status} = 'open' then 0 else 1 end`,
        desc(conversationHandoffs.createdAt),
        desc(conversationHandoffs.id),
      )
      .limit(HANDOFF_LIMITS.pageSize);
    return toViews(tx, rows);
  });
}

/**
 * Open hand-offs of the workspace, capped at 100: the Ember count after Hand-offs in the side
 * panel and on the Operate rail button (D-354). Same readers as the Hand-offs page.
 */
export async function countOpenHandoffs(
  actor: HandoffActor,
  workspaceId: WorkspaceId,
): Promise<number> {
  assertRead(actor, workspaceId);
  return span('handoffs.count_open', { orgId: actor.tenant.orgId, workspaceId }, () =>
    withTenant(actor.tenant, async (tx) => {
      const open = tx
        .select({ id: conversationHandoffs.id })
        .from(conversationHandoffs)
        .where(
          and(
            eq(conversationHandoffs.workspaceId, workspaceId),
            eq(conversationHandoffs.status, 'open'),
          ),
        )
        .limit(100)
        .as('open');
      const [row] = await tx.select({ n: sql<number>`count(*)::int` }).from(open);
      return row?.n ?? 0;
    }),
  );
}

/** One hand-off of the workspace. */
export async function getHandoff(
  actor: HandoffActor,
  workspaceId: WorkspaceId,
  handoffId: string,
): Promise<HandoffView> {
  assertRead(actor, workspaceId);
  assertHandoffId(handoffId);
  return withTenant(actor.tenant, async (tx) => {
    const [row] = await selectViews(tx).where(
      and(
        eq(conversationHandoffs.id, handoffId),
        eq(conversationHandoffs.workspaceId, workspaceId),
      ),
    );
    if (!row) throw new NotFound(HANDOFF_COPY.notFound);
    const [view] = await toViews(tx, [row]);
    return view as HandoffView;
  });
}

/**
 * "Give back to agent" (D-276): the conversation's agents answer its next message again. Writes
 * `handoff.returned` in the same transaction. Conflict when it was already given back.
 */
export async function giveBackHandoff(
  actor: HandoffActor,
  workspaceId: WorkspaceId,
  handoffId: string,
  deps: { now?: () => Date } = {},
): Promise<HandoffView> {
  assertGiveBack(actor, workspaceId);
  assertHandoffId(handoffId);
  const { tenant } = actor;
  const now = (deps.now ?? (() => new Date()))().toISOString();
  return span('handoff.give_back', { orgId: tenant.orgId, workspaceId }, () =>
    withTenant(tenant, async (tx) => {
      const [current] = await tx
        .select({
          status: conversationHandoffs.status,
          conversationId: conversationHandoffs.conversationId,
          correlationId: conversationHandoffs.correlationId,
          channel: conversationHandoffs.channel,
        })
        .from(conversationHandoffs)
        .where(
          and(
            eq(conversationHandoffs.id, handoffId),
            eq(conversationHandoffs.workspaceId, workspaceId),
          ),
        )
        .for('update');
      if (!current) throw new NotFound(HANDOFF_COPY.notFound);
      if (current.status !== 'open') throw new Conflict(HANDOFF_COPY.alreadyReturned);
      await tx
        .update(conversationHandoffs)
        .set({ status: 'returned', returnedAt: now, returnedBy: tenant.userId ?? null })
        .where(eq(conversationHandoffs.id, handoffId));
      await append(tx, tenant, {
        workspaceId,
        type: 'handoff.returned',
        actor: tenant.actor,
        subject: { kind: 'handoff', id: handoffId },
        ...(current.correlationId ? { correlationId: current.correlationId as never } : {}),
        summary: current.conversationId
          ? HANDOFF_COPY.ledger.returned
          : HANDOFF_COPY.ledger.returnedRun,
        payload: { handoffId, channel: current.channel },
      });
      const [row] = await selectViews(tx).where(eq(conversationHandoffs.id, handoffId));
      if (!row) throw new NotFound(HANDOFF_COPY.notFound);
      const [view] = await toViews(tx, [row]);
      return view as HandoffView;
    }),
  );
}
