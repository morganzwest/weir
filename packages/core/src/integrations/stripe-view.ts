// What Developers > Integrations shows of a Stripe connection (D-350), with its built-in actions.
// Never the key, the signing secret or Stripe's own words.

import {
  contracts,
  type StripeConnectionId,
  stripeActions,
  stripeConnections,
  type Tx,
  type WorkspaceId,
} from '@weir/db';
import {
  isStripeWeirEvent,
  NotFound,
  STRIPE_ACTION_DEFINITIONS,
  STRIPE_ACTIONS,
  STRIPE_COPY,
  type StripeActionView,
  type StripeConnectionView,
  stripeActionContractName,
} from '@weir/schemas';
import { and, asc, eq, inArray, sql } from 'drizzle-orm';

const stripeViewColumns = {
  id: stripeConnections.id,
  name: stripeConnections.name,
  mode: stripeConnections.mode,
  accountId: stripeConnections.accountId,
  keyHint: stripeConnections.keyHint,
  events: stripeConnections.events,
  status: stripeConnections.status,
  endpointId: stripeConnections.endpointId,
  /** Whether a signing secret is stored; the secret itself is never selected for display. */
  hasSecret: sql<boolean>`${stripeConnections.webhookSecretEnc} is not null`,
  lastEventAt: stripeConnections.lastEventAt,
  lastError: stripeConnections.lastError,
  actionPrefix: stripeConnections.actionPrefix,
  createdAt: stripeConnections.createdAt,
};

type ViewRow = Omit<StripeConnectionView, 'actions' | 'events' | 'webhookSetup'> & {
  events: string[];
  hasSecret: boolean;
};

interface ActionRow {
  connectionId: string;
  action: StripeActionView['name'];
  enabled: boolean;
  contractId: string | null;
  contractName: string | null;
  riskOverride: StripeActionView['riskOverride'];
  requireApproval: boolean;
}

function actionViews(row: ViewRow, actions: readonly ActionRow[]): StripeActionView[] {
  return STRIPE_ACTIONS.map((name) => {
    const definition = STRIPE_ACTION_DEFINITIONS[name];
    const stored = actions.find((a) => a.connectionId === row.id && a.action === name);
    return {
      name,
      title: definition.title,
      description: definition.description,
      enabled: stored?.enabled ?? false,
      contractName:
        stored?.contractName ??
        (row.actionPrefix ? stripeActionContractName(row.actionPrefix, name) : null),
      contractId: stored?.contractId ?? null,
      risk: stored?.riskOverride ?? definition.risk,
      suggestedRisk: definition.risk,
      riskOverride: stored?.riskOverride ?? null,
      requireApproval: stored?.requireApproval ?? false,
      permissions: [...definition.permissions],
    };
  });
}

/** The views of `rows`, each with its actions (one query for all). */
async function stripeViews(tx: Tx, rows: readonly ViewRow[]): Promise<StripeConnectionView[]> {
  if (rows.length === 0) return [];
  const actions = await tx
    .select({
      connectionId: stripeActions.connectionId,
      action: stripeActions.action,
      enabled: stripeActions.enabled,
      contractId: stripeActions.contractId,
      contractName: contracts.name,
      riskOverride: stripeActions.riskOverride,
      requireApproval: stripeActions.requireApproval,
    })
    .from(stripeActions)
    .leftJoin(contracts, eq(contracts.id, stripeActions.contractId))
    .where(
      inArray(
        stripeActions.connectionId,
        rows.map((r) => r.id as StripeConnectionId),
      ),
    );
  return rows.map(({ hasSecret, ...row }) => ({
    ...row,
    events: row.events.filter(isStripeWeirEvent),
    // Weir's endpoint, one the admin added (a secret without an endpoint ID), or none (D-353).
    webhookSetup: row.endpointId !== null ? 'weir' : hasSecret ? 'manual' : 'none',
    actions: actionViews({ ...row, hasSecret }, actions),
  }));
}

/** One connection's view, or NotFound. */
export async function stripeViewOf(
  tx: Tx,
  workspaceId: WorkspaceId,
  connectionId: StripeConnectionId,
): Promise<StripeConnectionView> {
  const rows = await tx
    .select(stripeViewColumns)
    .from(stripeConnections)
    .where(
      and(eq(stripeConnections.id, connectionId), eq(stripeConnections.workspaceId, workspaceId)),
    );
  const [view] = await stripeViews(tx, rows as ViewRow[]);
  if (!view) throw new NotFound(STRIPE_COPY.notFound);
  return view;
}

/** Every connection of a workspace, oldest first. */
export async function stripeWorkspaceViews(
  tx: Tx,
  workspaceId: WorkspaceId,
): Promise<StripeConnectionView[]> {
  const rows = await tx
    .select(stripeViewColumns)
    .from(stripeConnections)
    .where(eq(stripeConnections.workspaceId, workspaceId))
    .orderBy(asc(stripeConnections.createdAt), asc(stripeConnections.id));
  return stripeViews(tx, rows as ViewRow[]);
}
