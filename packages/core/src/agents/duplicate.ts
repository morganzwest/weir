// Duplicate agent (D-262, superseding D-70): a new agent of the same kind with the source's
// configuration, named "Copy of …", paused, at version 1. Knowledge, contract grants and
// subscriptions are copied only when asked; high-risk grants need the FR-32 confirmation and
// deprecated contracts are never granted. Writes `agent.created` naming the source agent. Every
// database access goes through withTenant() (golden rule 1), the ledger entry is written in the
// same transaction (golden rule 3) and summaries name no person (D-95).

import {
  type AgentId,
  agentContracts,
  agentKnowledge,
  agentSubscriptions,
  agents,
  type KnowledgeSourceId,
  newId,
  type TenantCtx,
  type Tx,
  type VoiceId,
  type WorkspaceId,
  withTenant,
} from '@weir/db';
import { append } from '@weir/ledger';
import {
  AGENT_COPY,
  AGENT_VERSION_COPY,
  type AgentKind,
  type AgentSnapshot,
  type ContractRisk,
  copyOfName,
  type DuplicateAgentInput,
  duplicateAgentSchema,
  jevRuleContracts,
  jevRuleEvents,
  NotFound,
  type ProviderId,
  readAgentSnapshot,
} from '@weir/schemas';
import { span } from '@weir/telemetry';
import { and, eq, isNull } from 'drizzle-orm';
import { parseInput } from '../flows/access';
import { assertDecisionEngineOn } from '../providers/decision-engines';
import { type AgentActor, assertAgentAccess, assertAgentId } from './access';
import { checkRules, grantedFields } from './jev';
import { workspaceKnowledgeSources } from './knowledge';
import {
  type AgentDeps,
  type ContractChoice,
  checkNewGrants,
  contractsById,
  invalid,
  lockAnyAgent,
  nameConflicts,
  promptHash,
  ref,
  userOf,
} from './manage';
import { assertModelChoice } from './models';
import { buildAgentSnapshot, recordAgentVersion } from './versions';

/** A contract the source agent is granted, as the Duplicate dialog lists it. */
export interface DuplicateContractOption {
  id: string;
  name: string;
  risk: ContractRisk;
  /** A deprecated contract is not granted to the copy. */
  status: 'active' | 'deprecated';
}

/** What the Duplicate dialog offers (D-262). */
export interface DuplicateAgentOptions {
  id: string;
  kind: AgentKind;
  name: string;
  /** "Copy of {name}", numbered when that name is taken. */
  suggestedName: string;
  contracts: DuplicateContractOption[];
  knowledge: { id: string; name: string }[];
  subscribes: string[];
  /** A Jev's rules name events: the copy needs the subscriptions. */
  rulesUseEvents: boolean;
  /** A Jev's rules call contracts: the copy needs the grants. */
  rulesUseContracts: boolean;
}

export interface DuplicatedAgent {
  id: string;
  kind: AgentKind;
  name: string;
}

async function sourceSnapshot(
  tx: Tx,
  workspaceId: WorkspaceId,
  agentId: AgentId,
): Promise<AgentSnapshot> {
  const input = await buildAgentSnapshot(tx, workspaceId, agentId);
  const snapshot = input ? readAgentSnapshot(input) : null;
  if (!snapshot) throw new NotFound(AGENT_COPY.notFound);
  return snapshot;
}

/** The first "Copy of {name}" (then "(2)", "(3)" …) no agent of the workspace has. */
async function freeCopyName(tx: Tx, workspaceId: WorkspaceId, name: string): Promise<string> {
  const rows = await tx
    .select({ name: agents.name })
    .from(agents)
    .where(and(eq(agents.workspaceId, workspaceId), isNull(agents.deletedAt)));
  const taken = new Set(rows.map((r) => r.name.toLowerCase()));
  for (let n = 1; n < 1000; n += 1) {
    const candidate = copyOfName(name, n);
    if (!taken.has(candidate.toLowerCase())) return candidate;
  }
  return copyOfName(name);
}

/** The Duplicate dialog: the source's grants, knowledge and events, and a free name. Every member reads it. */
export async function getDuplicateOptions(
  reader: AgentActor,
  workspaceId: WorkspaceId,
  agentId: string,
): Promise<DuplicateAgentOptions> {
  assertAgentAccess(reader, workspaceId);
  assertAgentId(agentId);
  const { tenant } = reader;
  return span('agent.duplicate_options', { orgId: tenant.orgId, workspaceId }, () =>
    withTenant(tenant, async (tx) => {
      const source = await sourceOrThrow(tx, workspaceId, agentId);
      const snapshot = await sourceSnapshot(tx, workspaceId, agentId);
      const chosen = await contractsById(
        tx,
        workspaceId,
        snapshot.contracts.map((c) => c.id),
      );
      return {
        id: source.id,
        kind: source.kind,
        name: source.name,
        suggestedName: await freeCopyName(tx, workspaceId, source.name),
        contracts: snapshot.contracts.map((c) => {
          const contract = chosen.get(c.id) as ContractChoice;
          return { id: c.id, name: contract.name, risk: contract.risk, status: contract.status };
        }),
        knowledge: snapshot.knowledge,
        subscribes: snapshot.subscribes,
        rulesUseEvents: snapshot.kind === 'jev' && jevRuleEvents(snapshot.rules).size > 0,
        rulesUseContracts: snapshot.kind === 'jev' && jevRuleContracts(snapshot.rules).size > 0,
      };
    }),
  );
}

/** The source agent (not deleted); reading the options locks nothing. */
async function sourceOrThrow(tx: Tx, workspaceId: WorkspaceId, agentId: AgentId) {
  const [row] = await tx
    .select({ id: agents.id, name: agents.name, kind: agents.kind })
    .from(agents)
    .where(
      and(eq(agents.id, agentId), eq(agents.workspaceId, workspaceId), isNull(agents.deletedAt)),
    );
  if (!row) throw new NotFound(AGENT_COPY.notFound);
  return row;
}

/**
 * Duplicates an agent or a Jev (D-262): same kind and configuration, the given name, paused, with
 * the knowledge, grants and subscriptions asked for (deprecated contracts are left out; high-risk
 * grants need `confirmHighRisk`, FR-32). A Jev's rules must still fit what the copy has, so a Jev
 * whose rules name events or call contracts needs those copied. Writes `agent.created` noting the
 * source and records version 1 (`duplicated`). Needs `agents:write`.
 */
export async function duplicateAgent(
  actor: AgentActor,
  workspaceId: WorkspaceId,
  agentId: string,
  input: DuplicateAgentInput,
  deps: AgentDeps = {},
): Promise<DuplicatedAgent> {
  assertAgentAccess(actor, workspaceId, 'agents:write');
  assertAgentId(agentId);
  const parsed = parseInput(
    duplicateAgentSchema,
    input,
    'The agent could not be duplicated. Fix the fields listed in errors and try again.',
  );
  const { tenant } = actor;
  return span('agent.duplicate', { orgId: tenant.orgId, workspaceId }, () =>
    nameConflicts(() =>
      withTenant(tenant, async (tx) => {
        const source = await lockAnyAgent(tx, workspaceId, agentId);
        const snapshot = await sourceSnapshot(tx, workspaceId, agentId);
        const chosen = await contractsById(
          tx,
          workspaceId,
          snapshot.contracts.map((c) => c.id),
        );
        const wanted = parsed.copyContracts
          ? snapshot.contracts.map((c) => chosen.get(c.id) as ContractChoice)
          : [];
        const granted = wanted.filter((c) => c.status === 'active');
        const skippedContracts = wanted.filter((c) => c.status !== 'active');
        const highRisk = checkNewGrants(granted, parsed.confirmHighRisk);
        const subscribes = parsed.copySubscriptions ? snapshot.subscribes : [];
        let knowledgeIds: string[] = [];
        if (snapshot.kind === 'llm' && parsed.copyKnowledge && snapshot.knowledge.length > 0) {
          const listed = await (deps.knowledge ?? workspaceKnowledgeSources).list(tx, workspaceId);
          const catalogue = new Set(listed.map((s) => s.id));
          knowledgeIds = snapshot.knowledge.map((k) => k.id).filter((id) => catalogue.has(id));
        }
        if (snapshot.kind === 'jev') {
          // D-307: no new Jev while the Jev engine is off, even a paused copy.
          await assertDecisionEngineOn(tx, tenant.orgId, 'jev');
          checkCopiedRules(snapshot, subscribes, granted);
          checkRules(
            snapshot.rules,
            subscribes,
            await grantedFields(
              tx,
              workspaceId,
              granted.map((c) => c.name),
            ),
          );
        } else {
          // The copy is paused: its provider need only be connected when it is activated.
          await assertModelChoice(
            tx,
            tenant.orgId,
            snapshot.provider as ProviderId,
            snapshot.model,
            false,
          );
        }
        const id = newId('ag');
        await tx.insert(agents).values({
          id,
          orgId: tenant.orgId,
          workspaceId,
          name: parsed.name,
          purpose: snapshot.purpose,
          status: 'paused',
          createdBy: userOf(tenant),
          ...(snapshot.kind === 'llm'
            ? {
                kind: 'llm' as const,
                provider: snapshot.provider,
                model: snapshot.model,
                systemPrompt: snapshot.systemPrompt,
                temperature: snapshot.temperature,
                maxTokens: snapshot.maxTokens,
                dailyBudgetPence: snapshot.dailyBudgetPence,
                ...(snapshot.maxToolCalls === undefined
                  ? {}
                  : { maxToolCalls: snapshot.maxToolCalls }),
                ...(snapshot.handoffOnFailure === undefined
                  ? {}
                  : { handoffOnFailure: snapshot.handoffOnFailure }),
                // D-230: the copy stays on the same voice, with the same settings of its own.
                voiceId: (snapshot.voice?.id ?? null) as VoiceId | null,
                replyStyle: snapshot.voice
                  ? { ...snapshot.voiceOverrides }
                  : { ...snapshot.replyStyle },
              }
            : {
                kind: 'jev' as const,
                provider: null,
                model: null,
                systemPrompt: null,
                temperature: null,
                maxTokens: null,
                dailyBudgetPence: null,
                jevRules: snapshot.rules as unknown as Record<string, unknown>,
              }),
        });
        await insertLinks(tx, tenant, workspaceId, id, granted, knowledgeIds, subscribes);
        const from = { id: source.id, name: source.name };
        await append(tx, tenant, {
          workspaceId,
          type: 'agent.created',
          actor: tenant.actor,
          subject: { kind: 'agent', id },
          summary: `${parsed.name} created as a copy of ${source.name}`,
          payload: {
            ...(snapshot.kind === 'llm'
              ? {
                  provider: snapshot.provider,
                  model: snapshot.model,
                  temperature: snapshot.temperature,
                  maxTokens: snapshot.maxTokens,
                  dailyBudgetPence: snapshot.dailyBudgetPence,
                  promptHash: promptHash(snapshot.systemPrompt),
                }
              : { kind: 'jev', rules: snapshot.rules }),
            contracts: granted.map(ref),
            knowledge: knowledgeIds,
            subscribes,
            status: 'paused',
            duplicatedFrom: from,
            ...(skippedContracts.length > 0
              ? { skipped: { contracts: skippedContracts.map(ref) } }
              : {}),
            ...(highRisk ? { confirmedHighRisk: true } : {}),
          },
        });
        await recordAgentVersion(tx, tenant, {
          workspaceId,
          agentId: id,
          change: 'duplicated',
          sourceAgentId: source.id,
        });
        return { id, kind: snapshot.kind, name: parsed.name };
      }),
    ),
  );
}

/** A Jev's rules name events and call contracts: the copy must have them (field errors). */
function checkCopiedRules(
  snapshot: Extract<AgentSnapshot, { kind: 'jev' }>,
  subscribes: readonly string[],
  granted: readonly ContractChoice[],
): void {
  for (const [event, rule] of jevRuleEvents(snapshot.rules)) {
    if (!subscribes.includes(event)) {
      throw invalid('copySubscriptions', AGENT_VERSION_COPY.duplicateEventsNeeded(event, rule));
    }
  }
  const names = new Set(granted.map((c) => c.name));
  for (const [contract, rule] of jevRuleContracts(snapshot.rules)) {
    if (!names.has(contract)) {
      throw invalid('copyContracts', AGENT_VERSION_COPY.duplicateContractsNeeded(contract, rule));
    }
  }
}

async function insertLinks(
  tx: Tx,
  tenant: TenantCtx,
  workspaceId: WorkspaceId,
  agentId: AgentId,
  granted: readonly ContractChoice[],
  knowledgeIds: readonly string[],
  subscribes: readonly string[],
): Promise<void> {
  const owner = { agentId, orgId: tenant.orgId, workspaceId };
  if (granted.length > 0) {
    await tx
      .insert(agentContracts)
      .values(granted.map((c) => ({ ...owner, contractId: c.id, grantedBy: userOf(tenant) })));
  }
  if (knowledgeIds.length > 0) {
    await tx.insert(agentKnowledge).values(
      knowledgeIds.map((sourceId) => ({
        ...owner,
        sourceId: sourceId as KnowledgeSourceId,
        grantedBy: userOf(tenant),
      })),
    );
  }
  if (subscribes.length > 0) {
    await tx
      .insert(agentSubscriptions)
      .values(subscribes.map((eventName) => ({ ...owner, eventName, createdBy: userOf(tenant) })));
  }
}
