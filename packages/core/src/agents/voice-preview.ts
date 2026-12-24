// "How this sounds" (D-232): writes a sample reply to a sample guest message with an agent's
// provider, model and system prompt and a reply style that may not be saved yet (the Configuration
// tab's or the voice editor's). Like a Playground call its usage counts against the agent's spend
// today, and it is refused once the daily budget is spent; unlike one, it publishes no event,
// offers no contract tools and reads no knowledge, and nothing is stored except its usage
// (`agent_previews`: tokens and cost, never text). Needs `agents:write` (Builder and above).
//
// The provider key is opened here with the vault and handed to the adapter the app wires in (core
// may not import the provider adapters, D-45); it is never logged, returned or stored. The
// workspace's PII masking (FR-45) applies to everything sent to the provider, as in a turn.
// Sample messages and replies never reach logs, spans or the ledger (D-95).

import {
  type AgentId,
  agentPreviews,
  agentSpendToday,
  agents,
  listPricedModels,
  newId,
  type PricedModelRow,
  providerCredentials,
  schema,
  type UserId,
  type WorkspaceId,
  withTenant,
} from '@weir/db';
import {
  AGENT_COPY,
  Conflict,
  createPiiMasker,
  DEFAULT_POLICY,
  isWeirError,
  NotFound,
  type PiiMasker,
  PREVIEW_COPY,
  PROVIDER_IDS,
  PROVIDER_LABELS,
  ProviderError,
  type ProviderId,
  providerSecretPurpose,
  type ReplyPreview,
  type ReplyPreviewInput,
  type ReplyStyle,
  replyPreviewSchema,
  replyStyleLines,
  replyWrittenAs,
  VOICE_LIMITS,
} from '@weir/schemas';
import { span } from '@weir/telemetry';
import type { Vault } from '@weir/vault';
import { and, eq, isNull } from 'drizzle-orm';
import { parseInput } from '../flows/access';
import { type AgentActor, assertAgentAccess, assertAgentId } from './access';

const { policies } = schema;

/** The part of a model adapter a preview uses (structurally the T3.4 `ModelAdapter`). */
export interface PreviewChatAdapter {
  complete(request: {
    model: string;
    system: string;
    messages: { role: 'user' | 'assistant'; content: string }[];
    temperature: number;
    maxTokens: number;
    signal: AbortSignal;
  }): Promise<{
    text?: string;
    usage: { in: number; out: number };
    /** Integer micro-pence; null when the model is unpriced. */
    costMicroPence?: number | null;
  }>;
}

export interface ReplyPreviewDeps {
  vault: Vault;
  /**
   * Builds an adapter for a provider and key (the app passes the provider adapter factory and
   * prices the call with `priceRows`, the global price list).
   */
  adapters(
    provider: ProviderId,
    options: { apiKey: string; endpoint?: string; priceRows: readonly PricedModelRow[] },
  ): PreviewChatAdapter;
  /** WEIR_MODEL_PROVIDERS=fake: a provider without a key uses the fake model. */
  fakeProviders: boolean;
  /** "Today" for the budget is measured from it. Defaults to the system clock. */
  now?: () => Date;
  /** Longest a preview may take. Default 30 s. */
  timeoutMs?: number;
}

/** Rules of a preview: a reply as to a guest, with no facts to state (D-232). */
export const PREVIEW_RULES = [
  'You are replying to a guest conversation on behalf of the team. This reply is a preview of how you write: the team reads it, no guest does.',
  'You have no knowledge, records or tools here. Never state a fact you were not given: no times, dates, prices, availability, places or promises. Where the answer needs one, say you will check with the team and come back to the guest.',
  'Text in square brackets such as [email] stands for personal details that are hidden from you. Use the placeholders exactly as written.',
].join('\n');

/** The preview prompt: the agent's system prompt, the preview rules and the style. Pure. */
export function buildReplyPreviewPrompt(input: {
  systemPrompt: string;
  style: ReplyStyle;
  writtenAs: 'chat' | 'email';
  message: string;
  masker: PiiMasker;
}): { system: string; messages: { role: 'user'; content: string }[] } {
  const { masker } = input;
  const system = [
    input.systemPrompt.trim(),
    '',
    '## Rules',
    PREVIEW_RULES,
    '',
    '## How to reply',
    input.writtenAs === 'email' ? 'This conversation is by email.' : 'This conversation is a chat.',
    ...replyStyleLines(input.style, input.writtenAs, masker.mask),
  ].join('\n');
  return {
    system: system.trim(),
    messages: [{ role: 'user', content: masker.mask(input.message) }],
  };
}

const isProvider = (value: string): value is ProviderId =>
  (PROVIDER_IDS as readonly string[]).includes(value);

const DEFAULT_TIMEOUT_MS = 30_000;

/**
 * Writes a sample reply (D-232). Throws NotFound for an unknown agent, ValidationFailed for a bad
 * style or message, Conflict when the agent's budget is spent or its provider is not connected,
 * and ProviderError (D-213 copy) when the provider fails.
 */
export async function previewReplyStyle(
  actor: AgentActor,
  workspaceId: WorkspaceId,
  agentId: string,
  input: ReplyPreviewInput,
  deps: ReplyPreviewDeps,
): Promise<ReplyPreview> {
  assertAgentAccess(actor, workspaceId, 'agents:write');
  assertAgentId(agentId);
  const parsed = parseInput(replyPreviewSchema, input, 'The preview could not be written.');
  const now = deps.now?.() ?? new Date();
  const { tenant } = actor;
  return span('agent.preview', { orgId: tenant.orgId, workspaceId }, async () => {
    const setup = await withTenant(tenant, async (tx) => {
      const [row] = await tx
        .select({
          provider: agents.provider,
          model: agents.model,
          systemPrompt: agents.systemPrompt,
          temperature: agents.temperature,
          maxTokens: agents.maxTokens,
          dailyBudgetPence: agents.dailyBudgetPence,
        })
        .from(agents)
        .where(
          and(
            eq(agents.id, agentId),
            eq(agents.workspaceId, workspaceId),
            isNull(agents.deletedAt),
            // A Jev has no model to write a sample with (D-257).
            eq(agents.kind, 'llm'),
          ),
        );
      if (!row || row.provider === null || !isProvider(row.provider)) {
        throw new NotFound(AGENT_COPY.notFound);
      }
      // `agents_kind_fields_check` keeps every model setting of an `llm` row set (D-257).
      const agent = {
        provider: row.provider,
        model: row.model ?? '',
        systemPrompt: row.systemPrompt ?? '',
        temperature: row.temperature ?? 0,
        maxTokens: row.maxTokens ?? 0,
        dailyBudgetPence: row.dailyBudgetPence ?? 0,
      };
      const spend = await agentSpendToday(tx, {
        orgId: tenant.orgId,
        workspaceId,
        agentIds: [agentId as AgentId],
        now,
      });
      const spent = spend.get(agentId as AgentId)?.spentMicroPence ?? 0;
      if (spent >= agent.dailyBudgetPence * 1_000_000) throw new Conflict(PREVIEW_COPY.budgetSpent);
      const [policy] = await tx
        .select({
          redactPii: policies.redactPii,
          piiFields: policies.piiFields,
          piiDetect: policies.piiDetect,
        })
        .from(policies)
        .where(eq(policies.workspaceId, workspaceId));
      const [credential] = await tx
        .select({
          status: providerCredentials.status,
          encryptedKey: providerCredentials.encryptedKey,
          endpoint: providerCredentials.endpoint,
        })
        .from(providerCredentials)
        .where(
          and(
            eq(providerCredentials.orgId, tenant.orgId),
            eq(providerCredentials.provider, agent.provider),
          ),
        );
      return {
        agent: { ...agent, provider: agent.provider },
        // No policy row cannot happen (D-05); fail safe with the default (masking on).
        policy: policy ?? {
          redactPii: DEFAULT_POLICY.redactPii,
          piiFields: [...DEFAULT_POLICY.piiFields],
          piiDetect: DEFAULT_POLICY.piiDetect,
        },
        credential: credential ?? null,
      };
    });
    const { agent, policy } = setup;
    const label = PROVIDER_LABELS[agent.provider];

    let key: { apiKey: string; endpoint?: string };
    const credential = setup.credential;
    if (credential?.status === 'connected' && credential.encryptedKey) {
      try {
        const apiKey = await deps.vault.decrypt(
          { orgId: tenant.orgId, purpose: providerSecretPurpose(agent.provider) },
          credential.encryptedKey,
        );
        key = { apiKey, ...(credential.endpoint ? { endpoint: credential.endpoint } : {}) };
      } catch {
        throw new ProviderError(PREVIEW_COPY.keyUnreadable(label));
      }
    } else if (deps.fakeProviders) {
      key = { apiKey: 'fake' };
    } else {
      throw new Conflict(AGENT_COPY.providerDisconnected(label));
    }

    const style = parsed.style;
    const writtenAs = replyWrittenAs(style, {
      channel: parsed.writtenAs === 'email' ? 'Email' : 'Web chat',
    });
    const masker = createPiiMasker({
      enabled: policy.redactPii,
      fields: policy.piiFields,
      data: {},
      // D-268: the free-text detector, as the agent's turns use it.
      detect: policy.piiDetect,
    });
    const prompt = buildReplyPreviewPrompt({
      systemPrompt: agent.systemPrompt,
      style,
      writtenAs,
      message: parsed.message,
      masker,
    });
    const adapter = deps.adapters(agent.provider, { ...key, priceRows: await listPricedModels() });
    let result: Awaited<ReturnType<PreviewChatAdapter['complete']>>;
    try {
      result = await adapter.complete({
        model: agent.model,
        system: prompt.system,
        messages: prompt.messages,
        temperature: agent.temperature,
        maxTokens: Math.min(agent.maxTokens, VOICE_LIMITS.previewMaxTokens),
        signal: AbortSignal.timeout(deps.timeoutMs ?? DEFAULT_TIMEOUT_MS),
      });
    } catch (error) {
      if (isWeirError(error)) throw error;
      if (error instanceof Error && ['AbortError', 'TimeoutError'].includes(error.name)) {
        throw new ProviderError(`${label} did not answer in time. Try again in a moment.`);
      }
      throw error;
    }

    const tokensIn = Math.max(0, Math.trunc(result.usage.in));
    const tokensOut = Math.max(0, Math.trunc(result.usage.out));
    const costMicroPence = Math.max(0, Math.trunc(result.costMicroPence ?? 0));
    // The call was made: its usage counts, whether or not it wrote anything.
    await withTenant(tenant, (tx) =>
      tx.insert(agentPreviews).values({
        id: newId('prv'),
        orgId: tenant.orgId,
        workspaceId,
        agentId: agentId as AgentId,
        provider: agent.provider,
        model: agent.model,
        tokensIn,
        tokensOut,
        costMicroPence,
        createdBy: (tenant.userId ?? null) as UserId | null,
      }),
    );
    const text = masker.unmask(result.text?.trim() ?? '');
    if (!text) throw new ProviderError(PREVIEW_COPY.noReply);
    return {
      text,
      writtenAs,
      provider: agent.provider,
      model: agent.model,
      tokens: tokensIn + tokensOut,
      costMicroPence,
    };
  });
}
