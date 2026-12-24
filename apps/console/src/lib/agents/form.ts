// The agent forms' pure logic (T3.5, agents-pages §1, §2.4, §2.5, D-120, D-230): initial values,
// the client-side validation in the prototype's order with the service's own copy, the voice and
// the agent's own settings over it, and the access tab's change and high-risk checks. The
// services validate again.

import {
  AGENT_COPY,
  AGENT_LIMITS,
  type AgentDetail,
  agentEventNameSchema,
  type CreateAgentInput,
  type ProviderId,
  poundsToPence,
  REPLY_STYLE_KEYS,
  type ReplyStyle,
  replyStyleSchema,
  type SaveAgentDraftInput,
  type UpdateAgentInput,
  VOICE_COPY,
  type VoiceOption,
  voiceOverridesFrom,
} from '@weir/schemas';

export type FormErrors = Record<string, string>;
export type FormResult<T> = { ok: true; input: T } | { ok: false; errors: FormErrors };

/** What the Configuration tab edits of a draft (AgentDraftView's settings). */
export interface AgentDraftSettings {
  name: string;
  purpose: string;
  provider: ProviderId;
  model: string;
  systemPrompt: string;
  temperature: number;
  maxTokens: number;
  dailyBudgetPence: number;
  voice: { id: string; name: string } | null;
  replyStyle: ReplyStyle;
  maxToolCalls: number;
  handoffOnFailure: boolean;
}

interface ModelChoice {
  provider: ProviderId;
  model: string;
}

export interface NewAgentValues {
  name: string;
  model: ModelChoice | null;
  purpose: string;
  listensTo: string;
  /** Pounds, as typed. */
  budget: string;
  contractIds: string[];
}

export function initialNewAgentValues(model: ModelChoice | null): NewAgentValues {
  return { name: '', model, purpose: '', listensTo: '', budget: '10', contractIds: [] };
}

function budgetPence(value: string): number | null {
  const pence = poundsToPence(value);
  return pence === null || pence < AGENT_LIMITS.budgetPenceMin ? null : pence;
}

/** First failure wins (agents-pages §1): name, model, listens to, budget. */
export function validateNewAgent(values: NewAgentValues): FormResult<CreateAgentInput> {
  const name = values.name.trim();
  if (name.length < AGENT_LIMITS.nameMin)
    return { ok: false, errors: { name: AGENT_COPY.nameShort } };
  if (name.length > AGENT_LIMITS.nameMax)
    return { ok: false, errors: { name: AGENT_COPY.nameLong } };
  if (!values.model) return { ok: false, errors: { model: AGENT_COPY.modelMissing } };
  const listensTo = values.listensTo.trim();
  if (listensTo && !agentEventNameSchema.safeParse(listensTo).success) {
    return { ok: false, errors: { listensTo: AGENT_COPY.listensTo } };
  }
  const pence = budgetPence(values.budget);
  if (pence === null) return { ok: false, errors: { budget: AGENT_COPY.budget } };
  if (pence > AGENT_LIMITS.budgetPenceMax) {
    return { ok: false, errors: { budget: AGENT_COPY.budgetHigh } };
  }
  const purpose = values.purpose.trim();
  return {
    ok: true,
    input: {
      name,
      provider: values.model.provider,
      model: values.model.model,
      ...(purpose ? { purpose } : {}),
      dailyBudgetPence: pence,
      ...(listensTo ? { subscribes: [listensTo] } : {}),
      contractIds: values.contractIds,
    },
  };
}

export interface ConfigValues {
  name: string;
  model: ModelChoice;
  purpose: string;
  systemPrompt: string;
  temperature: number;
  maxTokens: string;
  budget: string;
  /** D-230: the shared voice it uses, or null for its own (custom) settings. */
  voiceId: string | null;
  /**
   * How it replies (D-222, D-231): with a voice, the voice's settings with the ones changed for
   * this agent; lists may hold blank lines while they are edited.
   */
  replyStyle: ReplyStyle;
  /** D-267: connector tool calls per turn, as chosen. */
  maxToolCalls: string;
  /** D-277: "Hand off when something goes wrong". */
  handoffOnFailure: boolean;
}

export function configFromAgent(agent: AgentDetail): ConfigValues {
  return {
    name: agent.name,
    model: { provider: agent.provider, model: agent.model },
    purpose: agent.purpose,
    systemPrompt: agent.systemPrompt,
    temperature: agent.temperature,
    maxTokens: String(agent.maxTokens),
    budget: String(agent.dailyBudgetPence / 100),
    voiceId: agent.voice?.id ?? null,
    replyStyle: { ...agent.replyStyle },
    maxToolCalls: String(agent.maxToolCalls),
    handoffOnFailure: agent.handoffOnFailure,
  };
}

/** D-322: the form's values from the agent's draft. */
export function configFromDraft(draft: { settings: AgentDraftSettings }): ConfigValues {
  const s = draft.settings;
  return {
    name: s.name,
    model: { provider: s.provider, model: s.model },
    purpose: s.purpose,
    systemPrompt: s.systemPrompt,
    temperature: s.temperature,
    maxTokens: String(s.maxTokens),
    budget: String(s.dailyBudgetPence / 100),
    voiceId: s.voice?.id ?? null,
    replyStyle: { ...s.replyStyle },
    maxToolCalls: String(s.maxToolCalls),
    handoffOnFailure: s.handoffOnFailure,
  };
}

/** D-322: a checked save as a draft save: no agent copy to match and no note. */
export function draftInput(
  input: UpdateAgentInput,
  expectedDraftUpdatedAt: string | null,
): SaveAgentDraftInput {
  const { expectedUpdatedAt: _, note: __, ...rest } = input;
  return { ...rest, expectedDraftUpdatedAt };
}

/** The style as it would be saved (lists tidied), or as typed when it is not valid yet. */
export function tidyStyle(style: ReplyStyle): ReplyStyle {
  const parsed = replyStyleSchema.safeParse(style);
  return parsed.success ? parsed.data : style;
}

/** Whether two configurations save the same (blank list lines do not count as a change). */
export function sameConfig(a: ConfigValues, b: ConfigValues): boolean {
  const tidy = (v: ConfigValues) => JSON.stringify({ ...v, replyStyle: tidyStyle(v.replyStyle) });
  return tidy(a) === tidy(b);
}

/**
 * Whether a fresh copy of the agent differs from the one the form started from: a save, or a
 * change to its voice (D-230), which changes how it replies but not its `updated_at`.
 */
export function agentChangedSince(fresh: AgentDetail, base: AgentDetail): boolean {
  return (
    fresh.updatedAt !== base.updatedAt || !sameConfig(configFromAgent(fresh), configFromAgent(base))
  );
}

/** The form field a reply style issue belongs to (`signOff`, `wordsToUse`, `examples`, ...). */
export function styleErrorKey(path: readonly PropertyKey[]): string {
  const first = String(path[0] ?? '');
  return (REPLY_STYLE_KEYS as readonly string[]).includes(first) ? first : 'instructions';
}

/**
 * Every failing field (agents-pages §2.4), so each shows under its field. With a voice (D-230),
 * only the settings that differ from `voices`' copy of it are saved as the agent's own.
 */
export function validateConfig(
  values: ConfigValues,
  expectedUpdatedAt: string,
  voices: readonly VoiceOption[] = [],
): FormResult<UpdateAgentInput> {
  const errors: FormErrors = {};
  const name = values.name.trim();
  if (name.length < AGENT_LIMITS.nameMin) errors.name = AGENT_COPY.nameShort;
  else if (name.length > AGENT_LIMITS.nameMax) errors.name = AGENT_COPY.nameLong;
  if (values.purpose.trim().length > AGENT_LIMITS.purposeMax)
    errors.purpose = AGENT_COPY.purposeLong;
  const prompt = values.systemPrompt.trim();
  if (!prompt) errors.systemPrompt = AGENT_COPY.promptEmpty;
  else if (prompt.length > AGENT_LIMITS.systemPromptMax)
    errors.systemPrompt = AGENT_COPY.promptLong;
  const maxTokens = Number(values.maxTokens.trim());
  if (
    values.maxTokens.trim() === '' ||
    !Number.isInteger(maxTokens) ||
    maxTokens < AGENT_LIMITS.maxTokensMin ||
    maxTokens > AGENT_LIMITS.maxTokensMax
  ) {
    errors.maxTokens = AGENT_COPY.maxTokens;
  }
  const pence = budgetPence(values.budget);
  if (pence === null) errors.budget = AGENT_COPY.budget;
  else if (pence > AGENT_LIMITS.budgetPenceMax) errors.budget = AGENT_COPY.budgetHigh;
  const maxToolCalls = Number(values.maxToolCalls.trim());
  if (
    !/^[0-9]{1,2}$/.test(values.maxToolCalls.trim()) ||
    maxToolCalls < AGENT_LIMITS.maxToolCallsMin ||
    maxToolCalls > AGENT_LIMITS.maxToolCallsMax
  ) {
    errors.maxToolCalls = AGENT_COPY.maxToolCalls;
  }
  const style = replyStyleSchema.safeParse(values.replyStyle);
  if (!style.success) {
    for (const issue of style.error.issues) errors[styleErrorKey(issue.path)] ??= issue.message;
  }
  const voice = values.voiceId ? voices.find((v) => v.id === values.voiceId) : undefined;
  if (values.voiceId && !voice) errors.voiceId = VOICE_COPY.unknown;
  if (Object.keys(errors).length > 0 || pence === null || !style.success) {
    return { ok: false, errors };
  }
  return {
    ok: true,
    input: {
      expectedUpdatedAt,
      name,
      purpose: values.purpose.trim(),
      provider: values.model.provider,
      model: values.model.model,
      systemPrompt: prompt,
      temperature: Math.round(values.temperature * 10) / 10,
      maxTokens,
      dailyBudgetPence: pence,
      ...(voice
        ? { voiceId: voice.id, voiceOverrides: voiceOverridesFrom(voice.style, style.data) }
        : { voiceId: null, replyStyle: style.data }),
      maxToolCalls,
      handoffOnFailure: values.handoffOnFailure,
    },
  };
}

export interface AccessValues {
  contractIds: string[];
  knowledgeSourceIds: string[];
  subscribes: string[];
}

const sameSet = (a: string[], b: string[]) =>
  a.length === b.length && a.every((x) => b.includes(x));

export function accessChanges(saved: AccessValues, edited: AccessValues): boolean {
  return (
    !sameSet(saved.contractIds, edited.contractIds) ||
    !sameSet(saved.knowledgeSourceIds, edited.knowledgeSourceIds) ||
    !sameSet(saved.subscribes, edited.subscribes)
  );
}

/** Names of the high-risk contracts the save would newly grant (agents#12). */
export function newlyGrantedHighRisk(
  saved: string[],
  edited: string[],
  contracts: { id: string; name: string; risk: string }[],
): string[] {
  return contracts
    .filter((c) => c.risk === 'high' && edited.includes(c.id) && !saved.includes(c.id))
    .map((c) => c.name);
}
