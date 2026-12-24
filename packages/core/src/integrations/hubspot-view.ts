// What Settings > Integrations shows of a HubSpot connection (D-218, D-237), with how it signs
// in (D-242), its CRM actions (D-243) and the HubSpot app's workflow action switch (D-313). Never a token, a secret or HubSpot's own words.

import {
  contracts,
  type HubspotConnectionId,
  hubspotActions,
  hubspotConnections,
  type Tx,
  type WorkspaceId,
} from '@weir/db';
import {
  HUBSPOT_ACTION_DEFINITIONS,
  HUBSPOT_ACTIONS,
  type HubspotActionView,
  type HubspotConnectionView,
  hubspotActionContractName,
  INTEGRATION_COPY,
  missingHubspotScopes,
  NotFound,
  readHubspotChannelAccounts,
} from '@weir/schemas';
import { and, asc, eq, inArray } from 'drizzle-orm';

const viewColumns = {
  id: hubspotConnections.id,
  name: hubspotConnections.name,
  authKind: hubspotConnections.authKind,
  scopes: hubspotConnections.scopes,
  actionPrefix: hubspotConnections.actionPrefix,
  portalId: hubspotConnections.portalId,
  uiDomain: hubspotConnections.uiDomain,
  replyAs: hubspotConnections.replyAsActor,
  replyAsName: hubspotConnections.replyAsName,
  inboxIds: hubspotConnections.inboxIds,
  allInboxes: hubspotConnections.allInboxes,
  tickets: hubspotConnections.tickets,
  handoff: hubspotConnections.handoff,
  status: hubspotConnections.status,
  lastPolledAt: hubspotConnections.lastPolledAt,
  lastError: hubspotConnections.lastError,
  createdAt: hubspotConnections.createdAt,
  channelAccounts: hubspotConnections.channelAccounts,
  webhooks: hubspotConnections.webhooks,
  lastWebhookAt: hubspotConnections.lastWebhookAt,
  workflowActions: hubspotConnections.workflowActions,
  lastWorkflowActionAt: hubspotConnections.lastWorkflowActionAt,
};

type ViewRow = Omit<HubspotConnectionView, 'channelAccounts' | 'actions'> & {
  channelAccounts: unknown;
};

type ActionRow = {
  connectionId: string;
  action: HubspotActionView['name'];
  enabled: boolean;
  contractId: string | null;
  contractName: string | null;
  riskOverride: HubspotActionView['riskOverride'];
  requireApproval: boolean;
};

/** Every built-in action of a connection: stored settings where there are any, else off. */
function actionViews(row: ViewRow, stored: readonly ActionRow[]): HubspotActionView[] {
  return HUBSPOT_ACTIONS.map((name) => {
    const definition = HUBSPOT_ACTION_DEFINITIONS[name];
    const found = stored.find((a) => a.action === name);
    const riskOverride = found?.riskOverride ?? null;
    return {
      name,
      title: definition.title,
      description: definition.description,
      enabled: found?.enabled ?? false,
      contractName:
        found?.contractName ??
        (row.actionPrefix ? hubspotActionContractName(row.actionPrefix, name) : null),
      contractId: found?.contractId ?? null,
      risk: riskOverride ?? definition.risk,
      suggestedRisk: definition.risk,
      riskOverride,
      requireApproval: found?.requireApproval ?? false,
      scopes: [...definition.scopes],
      missingScopes: missingHubspotScopes(name, row.authKind === 'oauth' ? row.scopes : null),
    };
  });
}

async function storedActions(
  tx: Tx,
  connectionIds: readonly HubspotConnectionId[],
): Promise<ActionRow[]> {
  if (connectionIds.length === 0) return [];
  return tx
    .select({
      connectionId: hubspotActions.connectionId,
      action: hubspotActions.action,
      enabled: hubspotActions.enabled,
      contractId: hubspotActions.contractId,
      contractName: contracts.name,
      riskOverride: hubspotActions.riskOverride,
      requireApproval: hubspotActions.requireApproval,
    })
    .from(hubspotActions)
    .leftJoin(contracts, eq(contracts.id, hubspotActions.contractId))
    .where(inArray(hubspotActions.connectionId, [...connectionIds]));
}

/** The view of a row: stored channel accounts read leniently (D-237), actions filled in. */
const toView = (row: ViewRow, actions: readonly ActionRow[]): HubspotConnectionView => ({
  ...row,
  channelAccounts: readHubspotChannelAccounts(row.channelAccounts),
  actions: actionViews(
    row,
    actions.filter((a) => a.connectionId === row.id),
  ),
});

export async function viewOf(
  tx: Tx,
  workspaceId: WorkspaceId,
  id: HubspotConnectionId,
): Promise<HubspotConnectionView> {
  const [row] = await tx
    .select(viewColumns)
    .from(hubspotConnections)
    .where(and(eq(hubspotConnections.id, id), eq(hubspotConnections.workspaceId, workspaceId)));
  if (!row) throw new NotFound(INTEGRATION_COPY.hubspot.notFound);
  return toView(row, await storedActions(tx, [id]));
}

/** The workspace's connections, oldest first. */
export async function listViews(
  tx: Tx,
  workspaceId: WorkspaceId,
): Promise<HubspotConnectionView[]> {
  const rows = await tx
    .select(viewColumns)
    .from(hubspotConnections)
    .where(eq(hubspotConnections.workspaceId, workspaceId))
    .orderBy(asc(hubspotConnections.createdAt), asc(hubspotConnections.id));
  const actions = await storedActions(
    tx,
    rows.map((r) => r.id),
  );
  return rows.map((row) => toView(row, actions));
}
