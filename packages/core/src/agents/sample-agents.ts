// The reference tenant's agents (prototype `data.js`, agents-pages.md §7, D-120) and
// `seedSampleAgents()`, which stores them through the agents service for `pnpm db:seed` and tests,
// with their contract grants and subscriptions. Idempotent: agents whose name already exists in
// the workspace are left alone. The demo tenant has no provider keys, so the seed skips the
// connected-provider check (D-120). Knowledge grants wait for knowledge sources (T3.6, T4.6).

import { type AgentId, agents, type ContractId, type WorkspaceId, withTenant } from '@weir/db';
import type { ProviderId } from '@weir/schemas';
import { and, eq, isNull } from 'drizzle-orm';
import type { SampleContractKey, SeededContract } from '../contracts/sample-contracts';
import type { SampleFlowRefs, SampleWorkspace } from '../flows/sample-flows';
import { type AgentActor, assertAgentAccess } from './access';
import { createAgent } from './manage';

/** Symbolic keys, as in `SampleFlowRefs.agents`. */
export type SampleAgentKey = keyof SampleFlowRefs['agents'];

export interface SampleAgent {
  /** The prototype's ID without `ag_` (`guest`). */
  key: SampleAgentKey;
  workspace: SampleWorkspace;
  name: string;
  provider: ProviderId;
  model: string;
  temperature: number;
  maxTokens: number;
  dailyBudgetPence: number;
  subscribes: string[];
  contracts: SampleContractKey[];
  purpose: string;
  systemPrompt: string;
}

/** agents-pages.md §7, verbatim. */
export const SAMPLE_AGENTS: readonly SampleAgent[] = [
  {
    key: 'guest',
    workspace: 'arvel',
    name: 'Guest Experience',
    provider: 'anthropic',
    model: 'claude-sonnet-5-5',
    temperature: 0.3,
    maxTokens: 4000,
    dailyBudgetPence: 4000,
    subscribes: ['guest.message.received'],
    contracts: ['checkin', 'issue', 'refund'],
    purpose:
      'Front line for guest conversations on WhatsApp and web chat. Answers from the knowledge base and triggers processes through contracts.',
    systemPrompt:
      "You are the Guest Experience agent for Arvel Apartments in London. Be warm, brief and precise. Answer only from the knowledge sources you are given. When a guest needs something done (early check-in, a fault, a refund), call the matching contract instead of promising an outcome. Never share another guest's details.",
  },
  {
    key: 'ops',
    workspace: 'arvel',
    name: 'Operations Policy',
    provider: 'google',
    model: 'gemini-2.5-pro',
    temperature: 0,
    maxTokens: 1500,
    dailyBudgetPence: 1500,
    subscribes: [],
    contracts: [],
    purpose:
      'Applies the arrival and departure policy to requests and recommends an outcome with a reason.',
    systemPrompt:
      "You apply Arvel's check-in and check-out policy. Return one decision: approve_free, approve_with_fee or needs_review, with a one-line reason citing the policy clause.",
  },
  {
    key: 'maint',
    workspace: 'arvel',
    name: 'Maintenance Coordinator',
    provider: 'openai',
    model: 'gpt-5-mini',
    temperature: 0.2,
    maxTokens: 2000,
    dailyBudgetPence: 2000,
    subscribes: [],
    contracts: [],
    purpose: 'Triages reported faults by severity and books the right contractor within the SLA.',
    systemPrompt:
      'Classify faults as urgent, standard or cosmetic using the maintenance SLA. Choose a contractor from the approved list and propose the earliest slot that meets the SLA.',
  },
  {
    key: 'rev',
    workspace: 'arvel',
    name: 'Revenue and Billing',
    provider: 'anthropic',
    model: 'claude-haiku-5-5',
    temperature: 0,
    maxTokens: 1500,
    dailyBudgetPence: 1000,
    subscribes: [],
    contracts: [],
    purpose:
      'Assesses refund requests against the cancellation policy and drafts a recommendation for Finance.',
    systemPrompt:
      'Assess refund requests strictly against the cancellation and refund policy. Recommend full, partial or decline, with the clause and amount.',
  },
  {
    key: 'dk',
    workspace: 'ndk',
    name: 'Guest Experience DK',
    provider: 'openai',
    model: 'gpt-5',
    temperature: 0.3,
    maxTokens: 4000,
    dailyBudgetPence: 2500,
    subscribes: ['guest.message.received'],
    contracts: ['dkIssue'],
    purpose: 'Guest conversations for Nordly Apartments in Copenhagen, in Danish and English.',
    systemPrompt:
      "You are the Nordly Apartments guest agent. Reply in the guest's language. Report faults through the guest.issue.report contract.",
  },
  {
    key: 'report',
    workspace: 'ndk',
    name: 'Operations Reporter',
    provider: 'google',
    model: 'gemini-2.5-flash',
    temperature: 0.2,
    maxTokens: 2000,
    dailyBudgetPence: 500,
    subscribes: [],
    contracts: [],
    purpose: 'Writes the daily occupancy and arrivals digest for the Copenhagen team.',
    systemPrompt:
      'Summarise occupancy, arrivals, departures and open maintenance in five bullet points for the morning briefing.',
  },
  {
    key: 'source',
    workspace: 'ngn',
    name: 'Supplier Sourcing',
    provider: 'anthropic',
    model: 'claude-sonnet-5-5',
    temperature: 0.2,
    maxTokens: 6000,
    dailyBudgetPence: 3000,
    subscribes: ['ngn.client.request.received'],
    contracts: ['quote'],
    purpose:
      'Reads client relocation requests and shortlists accommodation suppliers by budget, location and dates.',
    systemPrompt:
      'Read the relocation brief. Shortlist three suppliers that meet budget, commute and dates, with the trade-offs of each.',
  },
];

export interface SeededAgent {
  key: SampleAgentKey;
  agentId: AgentId;
  created: boolean;
}

/**
 * Creates the workspace's sample agents that do not exist yet, granting the seeded contracts
 * (high-risk grants confirmed, as the prototype's seed has them) and subscribing them.
 */
export async function seedSampleAgents(
  actor: AgentActor,
  workspaceId: WorkspaceId,
  workspace: SampleWorkspace,
  seededContracts: SeededContract[],
): Promise<SeededAgent[]> {
  assertAgentAccess(actor, workspaceId, 'agents:write');
  const samples = SAMPLE_AGENTS.filter((a) => a.workspace === workspace);
  const contractId = (key: SampleContractKey): ContractId | undefined =>
    seededContracts.find((c) => c.key === key)?.contractId;
  const seeded: SeededAgent[] = [];
  for (const sample of samples) {
    const [found] = await withTenant(actor.tenant, (tx) =>
      tx
        .select({ id: agents.id })
        .from(agents)
        .where(
          and(
            eq(agents.workspaceId, workspaceId),
            eq(agents.name, sample.name),
            isNull(agents.deletedAt),
          ),
        ),
    );
    if (found) {
      seeded.push({ key: sample.key, agentId: found.id, created: false });
      continue;
    }
    const contractIds = sample.contracts.flatMap((key) => {
      const id = contractId(key);
      return id ? [id] : [];
    });
    const created = await createAgent(
      actor,
      workspaceId,
      {
        name: sample.name,
        provider: sample.provider,
        model: sample.model,
        purpose: sample.purpose,
        systemPrompt: sample.systemPrompt,
        temperature: sample.temperature,
        maxTokens: sample.maxTokens,
        dailyBudgetPence: sample.dailyBudgetPence,
        subscribes: sample.subscribes,
        contractIds,
        confirmHighRisk: true,
      },
      { requireConnectedProvider: false },
    );
    seeded.push({ key: sample.key, agentId: created.id as AgentId, created: true });
  }
  return seeded;
}
