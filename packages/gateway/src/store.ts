// Database access of the gateway. Every function runs inside the publish() transaction, which
// withTenant() opened, so RLS scopes every statement to the tenant (SEC-01).

import {
  type AgentId,
  type ApiKeyId,
  agentSpendToday,
  type ContractId,
  type CorrelationId,
  type EventId,
  newId,
  type OAuthGrantId,
  type OrgId,
  schema,
  type Tx,
  type WorkspaceId,
} from '@weir/db';
import {
  Conflict,
  DEFAULT_POLICY,
  type EventCheck,
  type EventMeta,
  type EventNotification,
  type EventSource,
  type Policy,
  policySchema,
  SETTINGS_COPY,
  type WeirEvent,
  workspaceChannel,
} from '@weir/schemas';
import { and, desc, eq, gt, isNotNull, isNull, sql } from 'drizzle-orm';
import { returnToken, takeToken } from './rate-bucket';
import type {
  AgentBudgetFacts,
  ApiKeyFacts,
  ContractFacts,
  GatewayFacts,
  OAuthGrantFacts,
} from './types';

const {
  agentContracts,
  agents,
  apiKeys,
  contracts,
  contractVersions,
  events,
  oauthGrants,
  policies,
} = schema;

/**
 * D-159: refuses events of an archived workspace (Conflict). Call it under lockWorkspace(), which
 * archiving also takes, so no event is accepted after an archive commits.
 */
export async function assertWorkspaceActive(tx: Tx, workspaceId: WorkspaceId): Promise<void> {
  const [row] = await tx
    .select({ archivedAt: schema.workspaces.archivedAt })
    .from(schema.workspaces)
    .where(eq(schema.workspaces.id, workspaceId))
    .limit(1);
  if (row?.archivedAt) throw new Conflict(SETTINGS_COPY.archivedWorkspace);
}

/**
 * Serialises publishes of one workspace until the transaction ends (D-77), so the idempotency and
 * agent chain checks cannot race with a concurrent insert. Taken before ledger_append()'s own
 * per-workspace lock, always in this order.
 */
export async function lockWorkspace(tx: Tx, workspaceId: WorkspaceId): Promise<void> {
  await tx.execute(
    sql`select pg_advisory_xact_lock(hashtext('weir.gateway'), hashtext(${workspaceId}))`,
  );
}

/**
 * Inserts the D-05 default policy for a new workspace. Call it in the transaction that creates
 * the workspace, so a workspace never exists without its policy.
 */
export async function insertDefaultPolicy(
  tx: Tx,
  ids: { orgId: OrgId; workspaceId: WorkspaceId },
): Promise<void> {
  await tx.insert(policies).values({
    id: newId('pol'),
    orgId: ids.orgId,
    workspaceId: ids.workspaceId,
    ...DEFAULT_POLICY,
    piiFields: [...DEFAULT_POLICY.piiFields],
    retention: { ...DEFAULT_POLICY.retention },
  });
}

/** Thrown when a workspace has no policy row, which only a broken invariant can cause (D-05). */
export class MissingPolicyError extends Error {
  constructor() {
    super('The workspace has no guardrail policy.');
    this.name = 'MissingPolicyError';
  }
}

/** The workspace's policy, parsed (CONVENTIONS §6: JSONB parsed at the boundary). */
export async function getPolicy(tx: Tx, workspaceId: WorkspaceId): Promise<Policy> {
  const [row] = await tx
    .select({
      loopDetect: policies.loopDetect,
      maxHops: policies.maxHops,
      maxAgents: policies.maxAgents,
      runTokenBudget: policies.runTokenBudget,
      rateLimit: policies.rateLimit,
      sourceRateLimit: policies.sourceRateLimit,
      idemWindowMin: policies.idemWindowMin,
      approvalTier: policies.approvalTier,
      redactPii: policies.redactPii,
      piiFields: policies.piiFields,
      piiDetect: policies.piiDetect,
      retention: policies.retention,
      legalHold: policies.legalHold,
    })
    .from(policies)
    .where(eq(policies.workspaceId, workspaceId))
    .limit(1);
  if (!row) throw new MissingPolicyError();
  return policySchema.parse(row);
}

/** The causation event's chain position, or null when it is not in this workspace. */
export async function findCausation(
  tx: Tx,
  workspaceId: WorkspaceId,
  id: EventId,
): Promise<{ hop: number; correlationId: CorrelationId } | null> {
  const [row] = await tx
    .select({ hop: events.hop, correlationId: events.correlationId })
    .from(events)
    .where(and(eq(events.workspaceId, workspaceId), eq(events.id, id)))
    .limit(1);
  return row ?? null;
}

export async function eventExists(tx: Tx, workspaceId: WorkspaceId, id: EventId): Promise<boolean> {
  const rows = await tx
    .select({ id: events.id })
    .from(events)
    .where(and(eq(events.workspaceId, workspaceId), eq(events.id, id)))
    .limit(1);
  return rows.length === 1;
}

/** Lazy lookups for the checks. `orgId` and `now` place "today" for the Budget check. */
export function gatewayFacts(
  tx: Tx,
  workspaceId: WorkspaceId,
  context: { orgId: OrgId; now: Date },
): GatewayFacts {
  return {
    takeRateToken(bucket) {
      return takeToken(tx, { orgId: context.orgId, workspaceId }, bucket, context.now);
    },
    returnRateToken(bucket) {
      return returnToken(tx, workspaceId, bucket);
    },
    async otherAgentsInChain(correlationId, agentId, limit, test) {
      // Bounded: never reads more distinct agents than the limit needs (events_correlation_idx).
      const result = await tx.execute<{ n: number }>(sql`
        select count(*)::int as n from (
          select distinct ${events.source}->>'id' from ${events}
           where ${events.workspaceId} = ${workspaceId}
             and ${events.correlationId} = ${correlationId}
             and ${events.status} = 'accepted'
             and ${events.test} = ${test}
             and ${events.source}->>'kind' = 'agent'
             and ${events.source}->>'id' <> ${agentId}
           limit ${limit}
        ) agents`);
      return result.rows[0]?.n ?? 0;
    },
    async findAcceptedByKey(key, sinceIso) {
      const [row] = await tx
        .select({ id: events.id })
        .from(events)
        .where(
          and(
            eq(events.workspaceId, workspaceId),
            eq(events.status, 'accepted'),
            isNotNull(events.idempotencyKey),
            eq(events.idempotencyKey, key),
            gt(events.ts, sinceIso),
          ),
        )
        .orderBy(desc(events.ts))
        .limit(1);
      return row?.id ?? null;
    },
    async agentHasContract(agentId, contractId) {
      const rows = await tx
        .select({ agentId: agentContracts.agentId })
        .from(agentContracts)
        .where(
          and(
            eq(agentContracts.workspaceId, workspaceId),
            eq(agentContracts.agentId, agentId as AgentId),
            eq(agentContracts.contractId, contractId),
          ),
        )
        .limit(1);
      return rows.length === 1;
    },
    async agentBudget(agentId): Promise<AgentBudgetFacts | null> {
      const [agent] = await tx
        .select({ budgetPence: agents.dailyBudgetPence })
        .from(agents)
        .where(
          and(
            eq(agents.workspaceId, workspaceId),
            eq(agents.id, agentId as AgentId),
            isNull(agents.deletedAt),
          ),
        )
        .limit(1);
      if (!agent) return null;
      const spend = await agentSpendToday(tx, {
        orgId: context.orgId,
        workspaceId,
        agentIds: [agentId as AgentId],
        now: context.now,
      });
      return {
        budgetPence: agent.budgetPence,
        spentMicroPence: spend.get(agentId as AgentId)?.spentMicroPence ?? 0,
      };
    },
    async apiKey(keyId): Promise<ApiKeyFacts | null> {
      const [row] = await tx
        .select({
          scopes: apiKeys.scopes,
          contractNames: apiKeys.contractNames,
          status: apiKeys.status,
          expiresAt: apiKeys.expiresAt,
        })
        .from(apiKeys)
        .where(and(eq(apiKeys.workspaceId, workspaceId), eq(apiKeys.id, keyId as ApiKeyId)))
        .limit(1);
      return row ?? null;
    },
    async oauthGrant(grantId): Promise<OAuthGrantFacts | null> {
      const [row] = await tx
        .select({
          status: oauthGrants.status,
          scopes: oauthGrants.scopes,
          userId: oauthGrants.userId,
        })
        .from(oauthGrants)
        .where(
          and(
            eq(oauthGrants.workspaceId, workspaceId),
            eq(oauthGrants.id, grantId as OAuthGrantId),
          ),
        )
        .limit(1);
      return row ?? null;
    },
  };
}

/**
 * The contract named like the event, with the pinned (or live) version's schema (D-115). One
 * indexed lookup on `(workspace_id, name)`.
 */
export async function findContract(
  tx: Tx,
  workspaceId: WorkspaceId,
  name: string,
  pinnedVersion: number | null,
): Promise<ContractFacts | null> {
  const [contract] = await tx
    .select({
      id: contracts.id,
      name: contracts.name,
      status: contracts.status,
      risk: contracts.risk,
      currentVersion: contracts.currentVersion,
    })
    .from(contracts)
    .where(and(eq(contracts.workspaceId, workspaceId), eq(contracts.name, name)))
    .limit(1);
  if (!contract) return null;
  const requestedVersion = pinnedVersion ?? contract.currentVersion;
  const [version] = await tx
    .select({
      version: contractVersions.version,
      jsonSchema: contractVersions.jsonSchema,
      schemaHash: contractVersions.schemaHash,
    })
    .from(contractVersions)
    .where(
      and(
        eq(contractVersions.contractId, contract.id as ContractId),
        eq(contractVersions.version, requestedVersion),
      ),
    )
    .limit(1);
  return { ...contract, requestedVersion, version: version ?? null };
}

/** Stores the event as evaluated and returns it in the SPEC §6.2 shape. */
export async function insertEvent(tx: Tx, event: WeirEvent): Promise<WeirEvent> {
  const [row] = await tx
    .insert(events)
    .values({
      id: event.id as EventId,
      orgId: event.orgId as OrgId,
      workspaceId: event.workspaceId as WorkspaceId,
      ts: event.ts,
      name: event.name,
      data: event.data,
      source: event.source,
      correlationId: event.correlationId as CorrelationId,
      causationId: event.causationId as EventId | null,
      hop: event.hop,
      status: event.status,
      reason: event.reason,
      checks: event.checks,
      contractId: event.contractId as ContractId | null,
      contractVersion: event.contractVersion,
      idempotencyKey: event.idempotencyKey,
      test: event.test,
      meta: event.meta,
    })
    .returning();
  if (!row) throw new Error('The event insert returned no row.');
  return {
    id: row.id,
    orgId: row.orgId,
    workspaceId: row.workspaceId,
    ts: row.ts,
    name: row.name,
    data: row.data,
    source: row.source as EventSource,
    correlationId: row.correlationId,
    causationId: row.causationId,
    hop: row.hop,
    status: row.status,
    reason: row.reason,
    checks: row.checks as EventCheck[],
    contractId: row.contractId,
    contractVersion: row.contractVersion,
    idempotencyKey: row.idempotencyKey,
    test: row.test,
    meta: row.meta as EventMeta,
  };
}

/** NOTIFY subscribers of the workspace (SPEC §7.2, D-77): IDs only, delivered on commit. */
export async function notifyWorkspace(
  tx: Tx,
  workspaceId: WorkspaceId,
  eventId: EventId,
): Promise<void> {
  const notification: EventNotification = { t: 'event', id: eventId };
  await tx.execute(
    sql`select pg_notify(${workspaceChannel(workspaceId)}, ${JSON.stringify(notification)})`,
  );
}
