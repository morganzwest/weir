// Jev service (D-256, D-257): the rules-based agent type. Create (name, purpose, subscriptions,
// grants and rules), change the rules, replace its access (contracts and subscriptions, no
// knowledge), pause and activate, and read the Jev list, page and form options. A Jev has no
// provider, model, prompt or budget. Its rules may only name events it listens to and call
// contracts it is granted (golden rule 5), with fields that the contract's live version has; the
// gateway checks the call again at run time. Every change writes its ledger entry in the same
// transaction (golden rule 3), every database access goes through withTenant() (golden rule 1),
// and summaries name no person (D-95). Delete is the agents' deleteAgent (either kind).

import {
  type AgentId,
  agentContracts,
  agentSubscriptions,
  agents,
  newId,
  type Tx,
  type WorkspaceId,
  withTenant,
} from '@weir/db';
import { append } from '@weir/ledger';
import {
  AGENT_COPY,
  AGENT_LIMITS,
  type AgentKind,
  type ContractField,
  type CreateJevInput,
  createJevSchema,
  JEV_COPY,
  type JevDetail,
  type JevRules,
  jevRuleContracts,
  jevRuleEvents,
  NotFound,
  readJevRules,
  type SetJevAccessInput,
  setJevAccessSchema,
  type UpdateJevInput,
  updateJevSchema,
} from '@weir/schemas';
import { span } from '@weir/telemetry';
import { and, asc, eq, isNull, sql } from 'drizzle-orm';
import { parseInput } from '../flows/access';
import { assertDecisionEngineOn } from '../providers/decision-engines';
import { type AgentActor, assertAgentAccess, assertAgentId } from './access';
import {
  type AgentDeps,
  assertUnchangedSince,
  type ContractChoice,
  checkNewGrants,
  contractsById,
  invalid,
  lockAnyAgent,
  nameConflicts,
  ref,
  replaceAccess,
  setAgentStatus,
  userOf,
} from './manage';
import {
  type AgentFlowRef,
  type AgentReadDeps,
  type AgentUsage,
  agentLinks,
  contractOptionsWithFields,
  flowsUsingAgent,
  type JevContractOption,
  usageToday,
} from './query';
import { recordAgentVersion } from './versions';

const jevColumns = {
  id: agents.id,
  workspaceId: agents.workspaceId,
  name: agents.name,
  purpose: agents.purpose,
  status: agents.status,
  jevRules: agents.jevRules,
  createdAt: agents.createdAt,
  updatedAt: agents.updatedAt,
};

type JevRow = {
  [K in keyof typeof jevColumns]: (typeof jevColumns)[K]['_']['notNull'] extends true
    ? (typeof jevColumns)[K]['_']['data']
    : (typeof jevColumns)[K]['_']['data'] | null;
};

function toJev(row: JevRow, links: Awaited<ReturnType<typeof agentLinks>>): JevDetail {
  return {
    kind: 'jev',
    id: row.id,
    workspaceId: row.workspaceId,
    name: row.name,
    purpose: row.purpose,
    status: row.status,
    rules: readJevRules(row.jevRules),
    contracts: links.contractsBy.get(row.id) ?? [],
    subscribes: links.subscribesBy.get(row.id) ?? [],
    createdAt: row.createdAt,
    updatedAt: row.updatedAt,
  };
}

/** The Jev (not deleted) with its grants and subscriptions, or null. Runs in the caller's tx. */
async function loadJevDetail(
  tx: Tx,
  workspaceId: WorkspaceId,
  agentId: AgentId,
): Promise<JevDetail | null> {
  const [row] = await tx
    .select(jevColumns)
    .from(agents)
    .where(
      and(
        eq(agents.id, agentId),
        eq(agents.workspaceId, workspaceId),
        isNull(agents.deletedAt),
        eq(agents.kind, 'jev'),
      ),
    );
  if (!row) return null;
  return toJev(row, await agentLinks(tx, [agentId]));
}

async function jevOrThrow(tx: Tx, workspaceId: WorkspaceId, agentId: AgentId): Promise<JevDetail> {
  const jev = await loadJevDetail(tx, workspaceId, agentId);
  if (!jev) throw new NotFound(JEV_COPY.notFound);
  return jev;
}

/** The fields of the contracts a Jev may call, by contract name. */
export type GrantedFields = ReadonlyMap<string, readonly ContractField[]>;

export async function grantedFields(
  tx: Tx,
  workspaceId: WorkspaceId,
  grantedNames: readonly string[],
): Promise<GrantedFields> {
  if (grantedNames.length === 0) return new Map();
  const options = await contractOptionsWithFields(tx, workspaceId);
  return new Map(
    options.filter((c) => grantedNames.includes(c.name)).map((c) => [c.name, c.fields] as const),
  );
}

/**
 * Rules may only name events the Jev listens to and call contracts it is granted, setting fields
 * the contract has and every field it requires (D-256). ValidationFailed names the first problem
 * by its input path (`rules.rules.2.action.contract`).
 */
export function checkRules(
  rules: JevRules,
  subscribes: readonly string[],
  granted: GrantedFields,
): void {
  const checkAction = (action: JevRules['otherwise'], path: string) => {
    if (action?.kind !== 'contract') return;
    const fields = granted.get(action.contract);
    if (!fields) {
      throw invalid(`${path}.contract`, JEV_COPY.contractNotGranted(action.contract));
    }
    const names = new Set(fields.map((f) => f.name));
    for (const key of Object.keys(action.fields)) {
      if (!names.has(key)) {
        throw invalid(`${path}.fields.${key}`, JEV_COPY.contractFieldUnknown(action.contract, key));
      }
    }
    const missing = fields
      .filter((f) => f.required && (action.fields[f.name] ?? '').trim() === '')
      .map((f) => f.name);
    if (missing.length > 0) {
      throw invalid(
        `${path}.fields`,
        JEV_COPY.contractFieldRequired(action.contract, missing.join(', ')),
      );
    }
  };
  rules.rules.forEach((rule, index) => {
    if (rule.event !== undefined && !subscribes.includes(rule.event)) {
      throw invalid(`rules.rules.${index}.event`, JEV_COPY.eventNotSubscribed(rule.event));
    }
    checkAction(rule.action, `rules.rules.${index}.action`);
  });
  checkAction(rules.otherwise, 'rules.otherwise');
}

const ruleCount = (rules: JevRules) =>
  `${rules.rules.length} ${rules.rules.length === 1 ? 'rule' : 'rules'}`;

/**
 * Creates a Jev (D-256): active, with its subscriptions, contract grants and rules, and writes
 * `agent.created` with the whole configuration. Needs `agents:write` and the Jev engine set up
 * (D-307; Conflict otherwise). Newly granted high-risk contracts need `confirmHighRisk`, as for
 * any agent.
 */
export async function createJev(
  actor: AgentActor,
  workspaceId: WorkspaceId,
  input: CreateJevInput,
): Promise<JevDetail> {
  assertAgentAccess(actor, workspaceId, 'agents:write');
  const parsed = parseInput(
    createJevSchema,
    input,
    'The decision agent could not be created. Fix the fields listed in errors and try again.',
  );
  const name = parsed.name;
  const purpose = parsed.purpose || JEV_COPY.purposeDefault;
  const rules: JevRules = parsed.rules ?? { rules: [], otherwise: null };
  const contractIds = parsed.contractIds ?? [];
  const subscribes = parsed.subscribes ?? [];
  const { tenant } = actor;
  return span('agent.create', { orgId: tenant.orgId, workspaceId }, () =>
    nameConflicts(() =>
      withTenant(tenant, async (tx) => {
        // D-307: a Jev is created only while the Jev engine is set up.
        await assertDecisionEngineOn(tx, tenant.orgId, 'jev');
        const chosen = await contractsById(tx, workspaceId, contractIds);
        const granted = contractIds.map((id) => chosen.get(id) as ContractChoice);
        const highRisk = checkNewGrants(granted, parsed.confirmHighRisk);
        checkRules(
          rules,
          subscribes,
          await grantedFields(
            tx,
            workspaceId,
            granted.map((c) => c.name),
          ),
        );
        const id = newId('ag');
        await tx.insert(agents).values({
          id,
          orgId: tenant.orgId,
          workspaceId,
          kind: 'jev',
          name,
          purpose,
          provider: null,
          model: null,
          systemPrompt: null,
          temperature: null,
          maxTokens: null,
          dailyBudgetPence: null,
          jevRules: rules as unknown as Record<string, unknown>,
          createdBy: userOf(tenant),
        });
        if (granted.length > 0) {
          await tx.insert(agentContracts).values(
            granted.map((c) => ({
              agentId: id,
              contractId: c.id,
              orgId: tenant.orgId,
              workspaceId,
              grantedBy: userOf(tenant),
            })),
          );
        }
        if (subscribes.length > 0) {
          await tx.insert(agentSubscriptions).values(
            subscribes.map((eventName) => ({
              agentId: id,
              eventName,
              orgId: tenant.orgId,
              workspaceId,
              createdBy: userOf(tenant),
            })),
          );
        }
        await append(tx, tenant, {
          workspaceId,
          type: 'agent.created',
          actor: tenant.actor,
          subject: { kind: 'agent', id },
          summary: `${name} created as a Jev with ${ruleCount(rules)}`,
          payload: {
            kind: 'jev',
            rules,
            contracts: granted.map(ref),
            knowledge: [],
            subscribes,
            ...(highRisk ? { confirmedHighRisk: true } : {}),
          },
        });
        await recordAgentVersion(tx, tenant, { workspaceId, agentId: id, change: 'created' });
        return jevOrThrow(tx, workspaceId, id);
      }),
    ),
  );
}

/** What `agent.updated` records before and after for a Jev (D-256). */
export const jevConfigOf = (jev: { name: string; purpose: string; rules: JevRules }) => ({
  name: jev.name,
  purpose: jev.purpose,
  rules: jev.rules,
});

/**
 * Saves the Rules tab (name, purpose and rules): applies to the next event. Writes
 * `agent.updated` with before and after; nothing changed writes nothing. Needs `agents:write`.
 */
export async function updateJev(
  actor: AgentActor,
  workspaceId: WorkspaceId,
  agentId: string,
  input: UpdateJevInput,
): Promise<JevDetail> {
  assertAgentAccess(actor, workspaceId, 'agents:write');
  assertAgentId(agentId);
  const parsed = parseInput(
    updateJevSchema,
    input,
    'The rules could not be saved. Fix the fields listed in errors and try again.',
  );
  const { tenant } = actor;
  return span('agent.update', { orgId: tenant.orgId, workspaceId }, () =>
    nameConflicts(() =>
      withTenant(tenant, async (tx) => {
        const locked = await lockAnyAgent(tx, workspaceId, agentId, 'jev');
        assertUnchangedSince(locked, parsed.expectedUpdatedAt);
        const current = await jevOrThrow(tx, workspaceId, agentId);
        const next = {
          name: parsed.name,
          purpose: parsed.purpose || JEV_COPY.purposeDefault,
          rules: parsed.rules,
        };
        checkRules(
          next.rules,
          current.subscribes,
          await grantedFields(
            tx,
            workspaceId,
            current.contracts.map((c) => c.name),
          ),
        );
        const before = jevConfigOf(current);
        const after = jevConfigOf(next);
        if (JSON.stringify(before) === JSON.stringify(after)) return current;
        await tx
          .update(agents)
          .set({
            name: next.name,
            purpose: next.purpose,
            jevRules: next.rules as unknown as Record<string, unknown>,
          })
          .where(eq(agents.id, agentId));
        await append(tx, tenant, {
          workspaceId,
          type: 'agent.updated',
          actor: tenant.actor,
          subject: { kind: 'agent', id: agentId },
          summary: `${next.name} rules updated (${ruleCount(next.rules)})`,
          payload: { kind: 'jev', before, after },
        });
        await recordAgentVersion(tx, tenant, {
          workspaceId,
          agentId,
          change: 'configuration',
          note: parsed.note,
        });
        return jevOrThrow(tx, workspaceId, agentId);
      }),
    ),
  );
}

/**
 * Saves the Access and Subscriptions tabs as one set: the contracts the Jev may call and the
 * events it listens to. A rule that names an event or calls a contract keeps it: change the rule
 * first. Writes one `agent.permissions` (nothing when nothing changed). Needs `agents:write`.
 */
export async function setJevAccess(
  actor: AgentActor,
  workspaceId: WorkspaceId,
  agentId: string,
  input: SetJevAccessInput,
  deps: AgentDeps = {},
): Promise<JevDetail> {
  assertAgentAccess(actor, workspaceId, 'agents:write');
  assertAgentId(agentId);
  const parsed = parseInput(setJevAccessSchema, input, 'The access could not be saved.');
  const { tenant } = actor;
  return span('agent.access', { orgId: tenant.orgId, workspaceId }, () =>
    withTenant(tenant, async (tx) => {
      const locked = await lockAnyAgent(tx, workspaceId, agentId, 'jev');
      assertUnchangedSince(locked, parsed.expectedUpdatedAt);
      const current = await jevOrThrow(tx, workspaceId, agentId);
      for (const [event, rule] of jevRuleEvents(current.rules)) {
        if (!parsed.subscribes.includes(event)) {
          throw invalid('subscribes', JEV_COPY.unsubscribeUsed(event, rule));
        }
      }
      const calls = jevRuleContracts(current.rules);
      for (const contract of current.contracts) {
        const rule = calls.get(contract.name);
        if (rule && !parsed.contractIds.includes(contract.id)) {
          throw invalid('contractIds', JEV_COPY.revokeUsed(contract.name, rule));
        }
      }
      const changed = await replaceAccess(
        tx,
        tenant,
        workspaceId,
        locked,
        { contracts: current.contracts, knowledgeSourceIds: [], subscribes: current.subscribes },
        {
          contractIds: parsed.contractIds,
          knowledgeSourceIds: [],
          subscribes: parsed.subscribes,
          confirmHighRisk: parsed.confirmHighRisk,
        },
        deps,
      );
      if (!changed) return current;
      await recordAgentVersion(tx, tenant, {
        workspaceId,
        agentId,
        change: 'access',
        note: parsed.note,
      });
      return jevOrThrow(tx, workspaceId, agentId);
    }),
  );
}

/** Pauses a Jev (D-25): it ignores new events until activated. */
export function pauseJev(
  actor: AgentActor,
  workspaceId: WorkspaceId,
  agentId: string,
): Promise<JevDetail> {
  return setAgentStatus(actor, workspaceId, agentId, 'paused', 'jev', (tx, id) =>
    jevOrThrow(tx, workspaceId, id),
  );
}

/** Activates a paused Jev; it needs no provider, but the Jev engine must be set up (D-307). */
export function activateJev(
  actor: AgentActor,
  workspaceId: WorkspaceId,
  agentId: string,
): Promise<JevDetail> {
  return setAgentStatus(actor, workspaceId, agentId, 'active', 'jev', (tx, id) =>
    jevOrThrow(tx, workspaceId, id),
  );
}

/** One Jev. NotFound for another workspace, a deleted Jev, an LLM agent or a malformed ID. */
export async function getJev(
  reader: AgentActor,
  workspaceId: WorkspaceId,
  agentId: string,
): Promise<JevDetail> {
  assertAgentAccess(reader, workspaceId);
  assertAgentId(agentId);
  return span('agent.get', { orgId: reader.tenant.orgId, workspaceId }, () =>
    withTenant(reader.tenant, (tx) => jevOrThrow(tx, workspaceId, agentId)),
  );
}

/** Which kind an agent is, so the Agent page can show the right view. NotFound as getAgent. */
export async function getAgentKind(
  reader: AgentActor,
  workspaceId: WorkspaceId,
  agentId: string,
): Promise<AgentKind> {
  assertAgentAccess(reader, workspaceId);
  assertAgentId(agentId);
  return span('agent.kind', { orgId: reader.tenant.orgId, workspaceId }, () =>
    withTenant(reader.tenant, async (tx) => {
      const [row] = await tx
        .select({ kind: agents.kind })
        .from(agents)
        .where(
          and(
            eq(agents.id, agentId),
            eq(agents.workspaceId, workspaceId),
            isNull(agents.deletedAt),
          ),
        );
      if (!row) throw new NotFound(AGENT_COPY.notFound);
      return row.kind;
    }),
  );
}

/** One card of the Jev list: the Jev with its turns today (it spends nothing). */
export interface JevListRow extends JevDetail {
  usage: AgentUsage;
}

/** The Jev section of the Agents page: every Jev that is not deleted, by name. */
export async function listJevRows(
  reader: AgentActor,
  workspaceId: WorkspaceId,
  deps: AgentReadDeps = {},
): Promise<JevListRow[]> {
  assertAgentAccess(reader, workspaceId);
  const now = deps.now?.() ?? new Date();
  return span('agent.list_jev', { orgId: reader.tenant.orgId, workspaceId }, () =>
    withTenant(reader.tenant, async (tx) => {
      const rows = await tx
        .select(jevColumns)
        .from(agents)
        .where(
          and(
            eq(agents.workspaceId, workspaceId),
            isNull(agents.deletedAt),
            eq(agents.kind, 'jev'),
          ),
        )
        .orderBy(asc(sql`lower(${agents.name})`), asc(agents.id))
        .limit(AGENT_LIMITS.listMax);
      const ids = rows.map((row) => row.id);
      const links = await agentLinks(tx, ids);
      const usage = await usageToday(tx, { orgId: reader.tenant.orgId, workspaceId }, ids, now);
      return rows.map((row) => ({
        ...toJev(row, links),
        usage: usage.get(row.id) ?? { spendTodayMicroPence: 0, turnsToday: 0, stepsToday: 0 },
      }));
    }),
  );
}

/** What the New Jev dialog offers: the workspace's contracts with their live fields. */
export interface JevFormOptions {
  contracts: JevContractOption[];
}

export async function getJevFormOptions(
  reader: AgentActor,
  workspaceId: WorkspaceId,
): Promise<JevFormOptions> {
  assertAgentAccess(reader, workspaceId);
  return span('agent.jev_form_options', { orgId: reader.tenant.orgId, workspaceId }, () =>
    withTenant(reader.tenant, async (tx) => ({
      contracts: await contractOptionsWithFields(tx, workspaceId),
    })),
  );
}

/** Everything the Jev page shows besides activity. */
export interface JevPage {
  jev: JevDetail;
  usage: AgentUsage;
  contracts: JevContractOption[];
  /** Flows whose drafts still name it (they fail validation, D-256), for the delete dialog. */
  flows: AgentFlowRef[];
}

/** The Jev page. NotFound for another workspace, a deleted Jev, an LLM agent or a malformed ID. */
export async function getJevPage(
  reader: AgentActor,
  workspaceId: WorkspaceId,
  agentId: string,
  deps: AgentReadDeps = {},
): Promise<JevPage> {
  assertAgentAccess(reader, workspaceId);
  assertAgentId(agentId);
  const now = deps.now?.() ?? new Date();
  return span('agent.jev_page', { orgId: reader.tenant.orgId, workspaceId }, () =>
    withTenant(reader.tenant, async (tx) => {
      const jev = await jevOrThrow(tx, workspaceId, agentId);
      const usage = await usageToday(
        tx,
        { orgId: reader.tenant.orgId, workspaceId },
        [agentId],
        now,
      );
      return {
        jev,
        usage: usage.get(agentId) ?? { spendTodayMicroPence: 0, turnsToday: 0, stepsToday: 0 },
        contracts: await contractOptionsWithFields(tx, workspaceId),
        flows: await flowsUsingAgent(tx, workspaceId, agentId),
      };
    }),
  );
}
