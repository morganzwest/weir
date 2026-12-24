// HubSpot CRM write actions (D-243): an admin turns on built-in actions of a HubSpot connection,
// and each one that is on is a connector contract `<prefix>.<action>`, like an MCP tool (D-167):
// turning it on creates (or reactivates) the contract, turning it off deprecates it (contracts
// are never deleted). Agents are granted the contract like any other; flows call it with the
// `mcp` step; the engine finds the action behind it (packages/engine/src/connectors).
//
// Owner or Admin (`api_keys:manage`). Every change writes the ledger in the same transaction
// (golden rule 3): settings only, never a value.

import { authorize } from '@weir/auth/authz';
import {
  aircallConnections,
  type ContractId,
  contracts,
  contractVersions,
  type HubspotConnectionId,
  hubspotActions,
  hubspotConnections,
  isId,
  mcpConnections,
  newId,
  type TenantCtx,
  type Tx,
  type WorkspaceId,
  withTenant,
} from '@weir/db';
import { append } from '@weir/ledger';
import {
  CONTRACT_COPY,
  Conflict,
  type ContractRisk,
  HUBSPOT_ACTION_COPY,
  HUBSPOT_ACTION_DEFINITIONS,
  HUBSPOT_ACTION_PREFIX,
  type HubspotActionName,
  type HubspotConnectionView,
  hubspotActionContractName,
  INTEGRATION_COPY,
  isHubspotAction,
  NotFound,
  type UpdateHubspotActionInput,
  updateHubspotActionSchema,
} from '@weir/schemas';
import { span } from '@weir/telemetry';
import { and, eq, isNotNull } from 'drizzle-orm';
import {
  approvalPolicyOf,
  buildSchema,
  contractTitle,
  isOrphanConnectorContract,
  syncContractVersion,
} from '../connectors/manage';
import { parseInput } from '../flows/access';
import type { IntegrationActor } from './actor';
import { viewOf } from './hubspot-view';

function assertAccess(actor: IntegrationActor, workspaceId: WorkspaceId): void {
  authorize(actor, 'api_keys:manage');
  if (!actor.tenant.workspaceIds.includes(workspaceId)) throw new NotFound('Workspace not found.');
}

/** The first of `hubspot`, `hubspot_2`, … that no other connection of the workspace uses. */
async function freePrefix(tx: Tx, workspaceId: WorkspaceId): Promise<string> {
  const [hubspot, mcp, aircall] = await Promise.all([
    tx
      .select({ prefix: hubspotConnections.actionPrefix })
      .from(hubspotConnections)
      .where(
        and(
          eq(hubspotConnections.workspaceId, workspaceId),
          isNotNull(hubspotConnections.actionPrefix),
        ),
      ),
    tx
      .select({ prefix: mcpConnections.prefix })
      .from(mcpConnections)
      .where(eq(mcpConnections.workspaceId, workspaceId)),
    // D-351: Aircall connections name their action contracts too.
    tx
      .select({ prefix: aircallConnections.actionPrefix })
      .from(aircallConnections)
      .where(
        and(
          eq(aircallConnections.workspaceId, workspaceId),
          isNotNull(aircallConnections.actionPrefix),
        ),
      ),
  ]);
  const taken = new Set([...hubspot, ...mcp, ...aircall].map((r) => r.prefix));
  for (let n = 1; n < 100; n += 1) {
    const prefix = n === 1 ? HUBSPOT_ACTION_PREFIX : `${HUBSPOT_ACTION_PREFIX}_${n}`;
    if (!taken.has(prefix)) return prefix;
  }
  throw new Conflict(HUBSPOT_ACTION_COPY.prefixTaken(HUBSPOT_ACTION_PREFIX));
}

/** Creates the action's contract, or takes back one a deleted connection left (D-171). */
async function contractFor(
  tx: Tx,
  tenant: TenantCtx,
  workspaceId: WorkspaceId,
  connectionId: HubspotConnectionId,
  action: HubspotActionName,
  name: string,
  settings: { risk: ContractRisk; requireApproval: boolean; existing: ContractId | null },
): Promise<ContractId> {
  const definition = HUBSPOT_ACTION_DEFINITIONS[action];
  let contractId = settings.existing;
  if (!contractId) {
    const [taken] = await tx
      .select({ id: contracts.id, status: contracts.status })
      .from(contracts)
      .where(and(eq(contracts.workspaceId, workspaceId), eq(contracts.name, name)));
    if (taken) {
      if (!(await isOrphanConnectorContract(tx, workspaceId, taken))) {
        throw new Conflict(HUBSPOT_ACTION_COPY.contractTaken(name));
      }
      contractId = taken.id;
    }
  }
  if (contractId) {
    await tx.update(contracts).set({ status: 'active' }).where(eq(contracts.id, contractId));
    await append(tx, tenant, {
      workspaceId,
      type: 'contract.reactivated',
      actor: tenant.actor,
      subject: { kind: 'contract', id: contractId },
      summary: `${name} reactivated`,
      payload: { connector: connectionId, action },
    });
    await syncContractVersion(tx, tenant, workspaceId, contractId, {
      title: definition.title,
      description: definition.description,
      fields: definition.fields,
      note: 'The HubSpot action’s fields changed in Weir.',
    });
    return contractId;
  }
  const id = newId('ctr');
  const { jsonSchema, schemaHash } = buildSchema(name, definition.fields);
  const approvalPolicy = approvalPolicyOf(settings.requireApproval);
  await tx.insert(contracts).values({
    id,
    orgId: tenant.orgId,
    workspaceId,
    name,
    currentVersion: 1,
    risk: settings.risk,
    approvalPolicy,
    createdBy: tenant.userId ?? null,
  });
  await tx.insert(contractVersions).values({
    contractId: id,
    version: 1,
    orgId: tenant.orgId,
    workspaceId,
    title: contractTitle(definition.title),
    description: definition.description.slice(0, 1000),
    fields: definition.fields,
    jsonSchema: jsonSchema as unknown as Record<string, unknown>,
    schemaHash,
    note: CONTRACT_COPY.firstVersionNote,
    publishedBy: tenant.userId ?? null,
  });
  await append(tx, tenant, {
    workspaceId,
    type: 'contract.published',
    actor: tenant.actor,
    subject: { kind: 'contract', id },
    summary: `${name} v1 created`,
    payload: {
      version: 1,
      schemaHash,
      fields: definition.fields.map((f) => f.name),
      risk: settings.risk,
      approvalPolicy,
      connector: connectionId,
      action,
    },
  });
  return id;
}

/**
 * Changes one CRM action of a connection: turn it on (creates or reactivates its connector
 * contract), off (deprecates it), override its risk tier, or require approval for agents' calls.
 * The first action turned on gives the connection its contract prefix. Owner or admin.
 */
export async function updateHubspotAction(
  actor: IntegrationActor,
  workspaceId: WorkspaceId,
  connectionId: string,
  action: string,
  input: UpdateHubspotActionInput,
): Promise<HubspotConnectionView> {
  assertAccess(actor, workspaceId);
  if (!isId('hsc', connectionId)) throw new NotFound(INTEGRATION_COPY.hubspot.notFound);
  if (!isHubspotAction(action)) throw new NotFound(HUBSPOT_ACTION_COPY.notFound);
  const parsed = parseInput(updateHubspotActionSchema, input, 'The change is not valid.');
  const { tenant } = actor;
  const definition = HUBSPOT_ACTION_DEFINITIONS[action];
  return span('hubspot_action.update', { orgId: tenant.orgId, workspaceId }, () =>
    withTenant(tenant, async (tx) => {
      const [connection] = await tx
        .select({
          id: hubspotConnections.id,
          name: hubspotConnections.name,
          actionPrefix: hubspotConnections.actionPrefix,
        })
        .from(hubspotConnections)
        .where(
          and(
            eq(hubspotConnections.id, connectionId),
            eq(hubspotConnections.workspaceId, workspaceId),
          ),
        )
        .for('update');
      if (!connection) throw new NotFound(INTEGRATION_COPY.hubspot.notFound);
      const [current] = await tx
        .select()
        .from(hubspotActions)
        .where(
          and(eq(hubspotActions.connectionId, connectionId), eq(hubspotActions.action, action)),
        )
        .for('update');
      const wasEnabled = current?.enabled ?? false;
      const enabled = parsed.enabled ?? wasEnabled;
      const riskOverride =
        parsed.riskOverride === undefined ? (current?.riskOverride ?? null) : parsed.riskOverride;
      const risk: ContractRisk = riskOverride ?? definition.risk;
      const requireApproval = parsed.requireApproval ?? current?.requireApproval ?? false;
      let contractId = current?.contractId ?? null;

      let prefix = connection.actionPrefix;
      if (enabled && !prefix) {
        prefix = await freePrefix(tx, workspaceId);
        await tx
          .update(hubspotConnections)
          .set({ actionPrefix: prefix })
          .where(eq(hubspotConnections.id, connectionId));
      }
      const name = prefix ? hubspotActionContractName(prefix, action) : null;

      if (enabled && !wasEnabled && name) {
        contractId = await contractFor(tx, tenant, workspaceId, connectionId, action, name, {
          risk,
          requireApproval,
          existing: contractId,
        });
      } else if (!enabled && wasEnabled && contractId) {
        await tx
          .update(contracts)
          .set({ status: 'deprecated' })
          .where(eq(contracts.id, contractId));
        await append(tx, tenant, {
          workspaceId,
          type: 'contract.deprecated',
          actor: tenant.actor,
          subject: { kind: 'contract', id: contractId },
          summary: `${name ?? action} deprecated`,
          payload: { connector: connectionId, action },
        });
      }
      if (contractId) {
        await tx
          .update(contracts)
          .set({ risk, approvalPolicy: approvalPolicyOf(requireApproval) })
          .where(eq(contracts.id, contractId));
      }
      if (current) {
        await tx
          .update(hubspotActions)
          .set({ enabled, contractId, riskOverride, requireApproval })
          .where(
            and(eq(hubspotActions.connectionId, connectionId), eq(hubspotActions.action, action)),
          );
      } else {
        await tx.insert(hubspotActions).values({
          connectionId,
          action,
          orgId: tenant.orgId,
          workspaceId,
          enabled,
          contractId,
          riskOverride,
          requireApproval,
        });
      }
      await append(tx, tenant, {
        workspaceId,
        type: 'integration.updated',
        actor: tenant.actor,
        subject: { kind: 'hubspot_connection', id: connectionId },
        summary: `HubSpot action ${name ?? action} ${
          enabled === wasEnabled ? 'changed' : enabled ? 'turned on' : 'turned off'
        }`,
        payload: {
          kind: 'hubspot',
          action,
          enabled,
          risk,
          riskOverridden: riskOverride !== null,
          requireApproval,
          ...(prefix !== connection.actionPrefix ? { prefix } : {}),
          ...(contractId ? { contractId } : {}),
        },
      });
      return viewOf(tx, workspaceId, connectionId);
    }),
  );
}

/**
 * Deprecates the contracts of a connection's actions that are on (before the connection is
 * deleted; its action rows go with it). Contracts are never deleted, so flows and grants that
 * name them say so, and a connection added again takes them back (D-171).
 */
export async function deprecateHubspotActionContracts(
  tx: Tx,
  tenant: TenantCtx,
  workspaceId: WorkspaceId,
  connectionId: HubspotConnectionId,
): Promise<number> {
  const enabled = await tx
    .select({
      contractId: hubspotActions.contractId,
      action: hubspotActions.action,
      name: contracts.name,
    })
    .from(hubspotActions)
    .innerJoin(contracts, eq(contracts.id, hubspotActions.contractId))
    .where(and(eq(hubspotActions.connectionId, connectionId), eq(hubspotActions.enabled, true)));
  for (const row of enabled) {
    if (!row.contractId) continue;
    await tx
      .update(contracts)
      .set({ status: 'deprecated' })
      .where(eq(contracts.id, row.contractId));
    await append(tx, tenant, {
      workspaceId,
      type: 'contract.deprecated',
      actor: tenant.actor,
      subject: { kind: 'contract', id: row.contractId },
      summary: `${row.name} deprecated`,
      payload: { connector: connectionId, action: row.action, connectionDeleted: true },
    });
  }
  return enabled.length;
}
