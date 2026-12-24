// Agents: limits, copy, service inputs and views (SPEC FR-40, FR-42, FR-47, prototype
// agents-pages §1, §2, D-12, D-25, D-120). The services in @weir/core parse their inputs with
// these schemas; the Agents pages reuse the copy and the money helpers.

import { z } from 'zod';
import { EVENT_NAME_MAX_LENGTH, EVENT_NAME_PATTERN } from './event';
import { PROVIDER_IDS, type ProviderId } from './provider';
import {
  type ReplyStyle,
  replyStyleSchema,
  type VoiceOverrides,
  voiceOverridesSchema,
} from './reply-style';

export const AGENT_STATUSES = ['active', 'paused'] as const;
export type AgentStatus = (typeof AGENT_STATUSES)[number];

/** D-120 limits. Money is integer pence. */
export const AGENT_LIMITS = {
  nameMin: 3,
  nameMax: 80,
  purposeMax: 500,
  systemPromptMax: 20_000,
  temperatureMin: 0,
  temperatureMax: 1,
  maxTokensMin: 256,
  maxTokensMax: 32_000,
  budgetPenceMin: 100,
  budgetPenceMax: 10_000_000,
  /** D-267: connector tool calls one turn may make before it must answer. */
  maxToolCallsMin: 1,
  maxToolCallsMax: 8,
  contractsMax: 50,
  knowledgeMax: 50,
  subscriptionsMax: 20,
  /** D-261: the optional change note of a saved version. */
  noteMax: 500,
  /** The Agents list is not paged. */
  listMax: 500,
  /** Activity tab (agents-pages §2.6). */
  activityTurns: 40,
  activitySteps: 30,
} as const;

/** New agent defaults (agents-pages §1). */
export const AGENT_DEFAULTS = {
  temperature: 0.3,
  maxTokens: 2000,
  dailyBudgetPence: 1000,
  /** D-267: the `agents.max_tool_calls` column default. */
  maxToolCalls: 3,
  purpose: 'No purpose written yet.',
} as const;

/** `You are {name}. {purpose}` (agents-pages §1). */
export const defaultSystemPrompt = (name: string, purpose: string) => `You are ${name}. ${purpose}`;

/** Copy for agent inputs and outcomes (prototype agents-pages §1, §2; D-12, D-25, D-120). */
export const AGENT_COPY = {
  notFound: 'Agent not found.',
  nameShort: 'Name needs at least 3 characters.',
  nameLong: `Names can be at most ${AGENT_LIMITS.nameMax} characters.`,
  nameTaken: 'An agent with this name already exists in the workspace.',
  purposeLong: `Purposes can be at most ${AGENT_LIMITS.purposeMax} characters.`,
  promptEmpty: 'Write a system prompt.',
  promptLong: `System prompts can be at most ${AGENT_LIMITS.systemPromptMax.toLocaleString('en-GB')} characters.`,
  modelMissing: 'Choose a model from a connected provider.',
  providerDisconnected: (provider: string) =>
    `Connect ${provider} in Settings > Model providers first.`,
  temperature: 'Temperature must be between 0 and 1.',
  maxTokens: 'Max tokens must be between 256 and 32,000.',
  maxToolCalls: 'Tool calls per turn must be between 1 and 8.',
  budget: 'Budget must be at least £1.',
  budgetHigh: 'Budget can be at most £100,000.',
  listensTo: 'Listens to must be an event name like guest.message.received',
  tooManyContracts: `An agent can be granted at most ${AGENT_LIMITS.contractsMax} contracts.`,
  tooManyKnowledge: `An agent can read at most ${AGENT_LIMITS.knowledgeMax} knowledge sources.`,
  tooManySubscriptions: `An agent can listen to at most ${AGENT_LIMITS.subscriptionsMax} events.`,
  contractUnknown: 'One of the contracts is not in this workspace.',
  contractDeprecated: (name: string) => `${name} is deprecated and cannot be granted.`,
  knowledgeUnknown: 'One of the knowledge sources is not in this workspace.',
  confirmHighRisk: 'Granting a high-risk contract needs confirmation.',
  changed: 'Someone changed this agent. Reload to see their changes.',
  alreadyPaused: 'This agent is already paused.',
  alreadyActive: 'This agent is already active.',
  confirmName: (name: string) => `Type ${name} to confirm.`,
  pauseBody:
    'Flow steps that use this agent will fail and retry until it is active again. Runs fail when retries run out.',
  activateBody: 'It resumes handling events and flow steps immediately.',
  pausedAlert:
    'This agent is paused. It ignores new events, and flow steps that use it fail until you activate it.',
  deleteUnused: 'Past turns and ledger entries are kept for audit.',
  deleteUsed: (count: number, names: string) =>
    `Used in ${count} ${count === 1 ? 'flow' : 'flows'}: ${names}. Those steps will fail validation until you choose another agent.`,
  viewOnly: 'You have view-only access.',
  noteLong: `Change notes can be at most ${AGENT_LIMITS.noteMax} characters.`,
} as const;

const trimmed = (schema: z.ZodString) =>
  z.preprocess((v) => (typeof v === 'string' ? v.trim() : v), schema);

export const agentNameSchema = trimmed(
  z
    .string()
    .min(AGENT_LIMITS.nameMin, AGENT_COPY.nameShort)
    .max(AGENT_LIMITS.nameMax, AGENT_COPY.nameLong),
);
const agentPurposeSchema = trimmed(z.string().max(AGENT_LIMITS.purposeMax, AGENT_COPY.purposeLong));
const agentSystemPromptSchema = trimmed(
  z
    .string()
    .min(1, AGENT_COPY.promptEmpty)
    .max(AGENT_LIMITS.systemPromptMax, AGENT_COPY.promptLong),
);
const agentProviderSchema = z.enum(PROVIDER_IDS, { message: AGENT_COPY.modelMissing });
const agentModelSchema = trimmed(z.string().min(1, AGENT_COPY.modelMissing).max(200));
/** 0 to 1 in steps of 0.1 (agents-pages §2.4). */
const agentTemperatureSchema = z
  .number({ message: AGENT_COPY.temperature })
  .min(AGENT_LIMITS.temperatureMin, AGENT_COPY.temperature)
  .max(AGENT_LIMITS.temperatureMax, AGENT_COPY.temperature)
  .refine((v) => Math.abs(v * 10 - Math.round(v * 10)) < 1e-9, AGENT_COPY.temperature)
  .transform((v) => Math.round(v * 10) / 10);
const agentMaxTokensSchema = z
  .number({ message: AGENT_COPY.maxTokens })
  .int(AGENT_COPY.maxTokens)
  .min(AGENT_LIMITS.maxTokensMin, AGENT_COPY.maxTokens)
  .max(AGENT_LIMITS.maxTokensMax, AGENT_COPY.maxTokens);
const agentMaxToolCallsSchema = z
  .number({ message: AGENT_COPY.maxToolCalls })
  .int(AGENT_COPY.maxToolCalls)
  .min(AGENT_LIMITS.maxToolCallsMin, AGENT_COPY.maxToolCalls)
  .max(AGENT_LIMITS.maxToolCallsMax, AGENT_COPY.maxToolCalls);
const agentBudgetPenceSchema = z
  .number({ message: AGENT_COPY.budget })
  .int(AGENT_COPY.budget)
  .min(AGENT_LIMITS.budgetPenceMin, AGENT_COPY.budget)
  .max(AGENT_LIMITS.budgetPenceMax, AGENT_COPY.budgetHigh);
export const agentEventNameSchema = trimmed(
  z
    .string()
    .max(EVENT_NAME_MAX_LENGTH, AGENT_COPY.listensTo)
    .regex(EVENT_NAME_PATTERN, AGENT_COPY.listensTo),
);
const idList = (max: number, message: string) =>
  z
    .array(z.string().min(1).max(100))
    .max(max, message)
    .transform((ids) => [...new Set(ids)]);
const eventList = z
  .array(agentEventNameSchema)
  .max(AGENT_LIMITS.subscriptionsMax, AGENT_COPY.tooManySubscriptions)
  .transform((names) => [...new Set(names)]);
/** ISO 8601 `updated_at` the editor started from (D-120 optimistic concurrency). */
const expectedUpdatedAt = z.string().min(1).max(40);

/** D-261: an optional note on the version a save creates; trimmed, empty is no note. */
export const agentVersionNoteSchema = z.preprocess(
  (value) => (typeof value === 'string' ? value.trim() || undefined : value),
  z.string().max(AGENT_LIMITS.noteMax, AGENT_COPY.noteLong).optional(),
);

/** New agent dialog (agents-pages §1). Missing values take `AGENT_DEFAULTS`. */
export const createAgentSchema = z.strictObject({
  name: agentNameSchema,
  provider: agentProviderSchema,
  model: agentModelSchema,
  purpose: agentPurposeSchema.optional(),
  systemPrompt: agentSystemPromptSchema.optional(),
  temperature: agentTemperatureSchema.optional(),
  maxTokens: agentMaxTokensSchema.optional(),
  dailyBudgetPence: agentBudgetPenceSchema.optional(),
  contractIds: idList(AGENT_LIMITS.contractsMax, AGENT_COPY.tooManyContracts).optional(),
  subscribes: eventList.optional(),
  confirmHighRisk: z.boolean().optional(),
});
export type CreateAgentInput = z.input<typeof createAgentSchema>;
export type CreateAgent = z.output<typeof createAgentSchema>;

/** Configuration tab (agents-pages §2.4). */
export const updateAgentSchema = z.strictObject({
  expectedUpdatedAt,
  name: agentNameSchema,
  purpose: agentPurposeSchema,
  provider: agentProviderSchema,
  model: agentModelSchema,
  systemPrompt: agentSystemPromptSchema,
  temperature: agentTemperatureSchema,
  maxTokens: agentMaxTokensSchema,
  dailyBudgetPence: agentBudgetPenceSchema,
  /** D-222: omitted keeps the agent's style. Used when the agent has no voice (Custom). */
  replyStyle: replyStyleSchema.optional(),
  /** D-230: a voice of the workspace, or null for Custom; omitted keeps the agent's choice. */
  voiceId: z.string().min(1).max(100).nullable().optional(),
  /** D-230: the settings the agent sets for itself over its voice; omitted keeps them. */
  voiceOverrides: voiceOverridesSchema.optional(),
  /** D-261: the note on the version this save creates. */
  note: agentVersionNoteSchema.optional(),
  /** D-267: connector tool calls per turn; omitted keeps the agent's. */
  maxToolCalls: agentMaxToolCallsSchema.optional(),
  /** D-277: "Hand off when something goes wrong"; omitted keeps the agent's switch. */
  handoffOnFailure: z.boolean().optional(),
});
export type UpdateAgentInput = z.input<typeof updateAgentSchema>;

/** Access and knowledge tab, saved as one set (agents-pages §2.5). */
export const setAgentAccessSchema = z.strictObject({
  expectedUpdatedAt,
  contractIds: idList(AGENT_LIMITS.contractsMax, AGENT_COPY.tooManyContracts),
  knowledgeSourceIds: idList(AGENT_LIMITS.knowledgeMax, AGENT_COPY.tooManyKnowledge),
  subscribes: eventList,
  confirmHighRisk: z.boolean().optional(),
  /** D-261: the note on the version this save creates. */
  note: agentVersionNoteSchema.optional(),
});
export type SetAgentAccessInput = z.input<typeof setAgentAccessSchema>;

/** Delete needs the agent's name typed (D-12). */
export const deleteAgentSchema = z.strictObject({ confirmName: z.string().max(200) });
export type DeleteAgentInput = z.input<typeof deleteAgentSchema>;

/** A model the agent may use: a priced chat model (D-118, D-120). */
export interface AgentModelOption {
  model: string;
}

/** One provider group of the model select. */
export interface AgentModelGroup {
  provider: ProviderId;
  label: string;
  connected: boolean;
  models: AgentModelOption[];
}

/** A contract granted to the agent. */
export interface AgentContractRef {
  id: string;
  name: string;
}

/** An agent as stored, with its grants and subscriptions. */
export interface AgentDetail {
  id: string;
  workspaceId: string;
  name: string;
  purpose: string;
  provider: ProviderId;
  model: string;
  systemPrompt: string;
  temperature: number;
  maxTokens: number;
  dailyBudgetPence: number;
  /** How it writes to guests (D-222): its voice with its own settings applied, or its own style. */
  replyStyle: ReplyStyle;
  /** D-230: the shared voice it uses, or null for Custom. */
  voice: { id: string; name: string } | null;
  /** D-230: the settings it sets for itself over its voice (empty without a voice). */
  voiceOverrides: VoiceOverrides;
  /** Connector tool calls one turn may make (D-267). */
  maxToolCalls: number;
  /** D-277: a failed turn also hands the conversation to people (on by default). */
  handoffOnFailure: boolean;
  status: AgentStatus;
  contracts: AgentContractRef[];
  knowledgeSourceIds: string[];
  subscribes: string[];
  createdAt: string;
  updatedAt: string;
}

/** £ with two decimals from pence: `£40.00`. */
export function formatPence(pence: number): string {
  return `£${(pence / 100).toLocaleString('en-GB', {
    minimumFractionDigits: 2,
    maximumFractionDigits: 2,
  })}`;
}

/** £ with four decimals from micro-pence (per-turn and per-step cost, agents-pages header). */
export function formatMicroPence(microPence: number): string {
  return `£${(microPence / 100_000_000).toLocaleString('en-GB', {
    minimumFractionDigits: 4,
    maximumFractionDigits: 4,
  })}`;
}

/** Whole pence from a pounds value typed in a form (`12.5` is 1250); null when not a number. */
export function poundsToPence(value: string | number): number | null {
  const n = typeof value === 'number' ? value : Number(value.trim());
  if (!Number.isFinite(n) || (typeof value === 'string' && value.trim() === '')) return null;
  return Math.round(n * 100);
}

/** Spend bar level (agents-pages §1): warning above 70%, danger above 90% of the budget. */
export function spendLevel(spentMicroPence: number, budgetPence: number): 'ok' | 'warn' | 'bad' {
  const ratio = budgetPence > 0 ? spentMicroPence / (budgetPence * 1_000_000) : 1;
  if (ratio > 0.9) return 'bad';
  if (ratio > 0.7) return 'warn';
  return 'ok';
}

/** Spend as a percentage of the budget, capped at 100 (agents-pages §1). */
export function spendPercent(spentMicroPence: number, budgetPence: number): number {
  if (budgetPence <= 0) return 100;
  return Math.min(100, (spentMicroPence / (budgetPence * 1_000_000)) * 100);
}
