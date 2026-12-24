// What an agent step reads about its agent and workspace (D-125), with the agent turn's queries
// (D-123): the agent, the workspace policy's PII settings, the organisation's fallback model,
// the agent's spend today and its knowledge sources. Read only, in one withTenant() transaction
// as the engine (golden rule 1); handlers never write to the database (CONVENTIONS §7).

import { type AgentId, listPricedModels, type OrgId, type WorkspaceId, withTenant } from '@weir/db';
import {
  cachedPriceBook,
  emptyPriceBook,
  modelAdapterFactoryFromEnv,
  modelProviderMode,
} from '@weir/providers';
import { type ProviderId, type ReplyStyle, readReplyStyle } from '@weir/schemas';
import { engineVaultFromEnv } from '../connection-store';
import type { ConnectorRegistry } from '../connectors';
import { type KnowledgeRetriever, knowledgeRetrieverFromEnv } from '../knowledge-retrieval';
import { storedProviderKeys } from '../provider-keys';
import type { ModelCallDeps, RuntimeSource } from './runtime';
import {
  readAgent,
  readFallbackModel,
  readKnowledgeSources,
  readOrgTimeZone,
  readPolicy,
  spentToday,
} from './turn-store';

/** What the step needs to know about its agent and workspace, read once per attempt. */
export interface AgentStepSetup {
  agent: {
    id: AgentId;
    name: string;
    /** D-256: a Jev (rules-based) cannot decide a step; absent reads as `llm`. */
    kind?: 'llm' | 'jev';
    provider: string;
    model: string;
    systemPrompt: string;
    temperature: number;
    maxTokens: number;
    dailyBudgetPence: number;
    replyStyle: ReplyStyle;
    status: 'active' | 'paused';
    deleted: boolean;
    /** D-261: the agent version read (the newest); null or absent before versions began. */
    version?: number | null;
  } | null;
  redactPii: boolean;
  piiFields: readonly string[];
  /** D-268: the free-text detector also masks what it finds (off when left out). */
  piiDetect?: boolean;
  fallbackModel: { provider: ProviderId; model: string } | null;
  /** The agent's spend today in micro-pence (turns and flow steps, D-123). */
  spentMicroPence: number;
  /** The agent's knowledge sources that are not removed. */
  sources: readonly RuntimeSource[];
  /** The organisation's time zone, for the date line of the prompt. Default Europe/London. */
  timeZone?: string;
}

/** Reads the setup (never writes). */
export type AgentStepLoader = (input: {
  orgId: OrgId;
  workspaceId: WorkspaceId;
  agentId: AgentId;
  now: Date;
}) => Promise<AgentStepSetup>;

export interface AgentStepDeps extends ModelCallDeps {
  load: AgentStepLoader;
  /** Hybrid retrieval (D-122). Without it, steps decide without knowledge. */
  retriever?: KnowledgeRetriever;
  /** Record connectors for live sources (D-22). Default: the v1 registry. */
  connectors?: ConnectorRegistry;
}

const ENGINE_ACTOR = { kind: 'system', id: 'engine', label: 'Engine' } as const;

/** The loader over the database. */
export function storedAgentStepSetup(): AgentStepLoader {
  return ({ orgId, workspaceId, agentId, now }) =>
    withTenant({ orgId, workspaceIds: [workspaceId], actor: ENGINE_ACTOR }, async (tx) => {
      const read = await readAgent(tx, agentId);
      // D-256: a Jev has no model settings; the handler refuses it before reading them.
      const agent =
        read?.kind === 'jev'
          ? {
              id: read.id,
              name: read.name,
              kind: 'jev' as const,
              provider: '',
              model: '',
              systemPrompt: '',
              temperature: 0,
              maxTokens: 0,
              dailyBudgetPence: 0,
              replyStyle: readReplyStyle(null),
              status: read.status,
              deleted: read.deleted,
              version: read.version,
            }
          : read;
      if (!agent || agent.deleted || agent.status !== 'active' || agent.kind === 'jev') {
        return {
          agent,
          redactPii: true,
          piiFields: [],
          fallbackModel: null,
          spentMicroPence: 0,
          sources: [],
        };
      }
      const policy = await readPolicy(tx, workspaceId);
      return {
        agent,
        redactPii: policy.redactPii,
        piiFields: policy.piiFields,
        piiDetect: policy.piiDetect,
        fallbackModel: await readFallbackModel(tx, orgId),
        spentMicroPence: await spentToday(tx, { orgId, workspaceId, agentId }, now),
        sources: await readKnowledgeSources(tx, workspaceId, agentId),
        timeZone: await readOrgTimeZone(tx, orgId),
      };
    });
}

/**
 * Agent step dependencies from the environment, built on first use (nothing reads the environment
 * at import, D-112): the stored setup, keys opened with the engine's vault, live adapters (or the
 * fakes with WEIR_MODEL_PROVIDERS=fake, never in production), the cached price list and the
 * knowledge retriever, as agent turns use them (D-123).
 */
export function agentStepDepsFromEnv(
  env: Readonly<Record<string, string | undefined>> = process.env,
): AgentStepDeps {
  let built: Omit<AgentStepDeps, 'load' | 'retriever'> | undefined;
  const lazy = () => {
    if (!built) {
      const prices = cachedPriceBook(listPricedModels);
      built = {
        keys: storedProviderKeys(engineVaultFromEnv(env)),
        adapters: modelAdapterFactoryFromEnv(env),
        fakeProviders: modelProviderMode(env) === 'fake',
        prices: () => prices.get(),
      };
    }
    return built;
  };
  return {
    load: storedAgentStepSetup(),
    retriever: knowledgeRetrieverFromEnv(env),
    keys: { resolve: (orgId, provider) => lazy().keys.resolve(orgId, provider) },
    adapters: (provider, options) => lazy().adapters(provider, options),
    get fakeProviders() {
      return lazy().fakeProviders;
    },
    prices: () => lazy().prices?.() ?? Promise.resolve(emptyPriceBook()),
  };
}
