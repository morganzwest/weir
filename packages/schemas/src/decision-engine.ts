// Decision engines (D-307, D-309): the engines behind decision agents. An organisation sets an
// engine up in Settings > Model providers before its decision agents show on the Agents page;
// turning it off pauses them. Today there is one engine, Jev, TypeSafe's decision model (D-309):
// an external service with its own API key, sealed by the vault like a provider key, and a model
// (`jev-latest` or a pinned version). Each engine is also the `agents.kind` of its decision agents,
// so the list here is a subset of AGENT_KINDS. Engines are not model providers: they stay out of
// the provider CHECKs and lists, so model pickers, fallbacks and provider spend never see them.

import { z } from 'zod';
import type { AgentKind } from './jev';
import { JEV_DEFAULT_MODEL, type JevModelInfo, jevModelSchema } from './jev-api';
import { PROVIDER_KEY_LIMITS } from './provider';

export const DECISION_ENGINE_IDS = ['jev'] as const satisfies readonly AgentKind[];
export type DecisionEngineId = (typeof DECISION_ENGINE_IDS)[number];

export const decisionEngineIdSchema = z.enum(DECISION_ENGINE_IDS);

/** The engine's name, shown as a label on decision agents ("Jev"). */
export const DECISION_ENGINE_LABELS: Readonly<Record<DecisionEngineId, string>> = {
  jev: 'Jev',
};

/** What each engine is, on its card in Settings > Model providers and in the New dialog. */
export const DECISION_ENGINE_DESCRIPTIONS: Readonly<Record<DecisionEngineId, string>> = {
  jev: "TypeSafe's decision model. Jev answers typed questions with a confidence, and your rules act on its answers. Billed per input token on your TypeSafe key.",
};

/** The vault purpose a decision engine's key is sealed for (SEC-03): it cannot be moved. */
export const decisionEngineSecretPurpose = (engine: DecisionEngineId) =>
  `decision_engine:${engine}`;

/** What the console shows of a key: the last four characters (D-309). */
export function decisionEngineKeyHint(apiKey: string): string {
  const key = apiKey.trim();
  return key.length < 8 ? '…' : `…${key.slice(-4)}`;
}

const apiKeySchema = z
  .string()
  .trim()
  .min(PROVIDER_KEY_LIMITS.min, 'Paste the whole API key.')
  .max(PROVIDER_KEY_LIMITS.max, 'That key is too long.')
  .regex(/^\S+$/, 'API keys have no spaces.');

/** Set up (with a key) or add a key to an engine set up without one (D-309). */
export const setUpDecisionEngineSchema = z.strictObject({
  engine: decisionEngineIdSchema,
  apiKey: apiKeySchema,
  model: jevModelSchema.optional(),
});
export type SetUpDecisionEngineInput = z.input<typeof setUpDecisionEngineSchema>;

/** Rotate key (D-309). */
export const rotateDecisionEngineKeySchema = z.strictObject({
  engine: decisionEngineIdSchema,
  apiKey: apiKeySchema,
});
export type RotateDecisionEngineKeyInput = z.input<typeof rotateDecisionEngineKeySchema>;

/** The model an engine answers with (D-309). */
export const setDecisionEngineModelSchema = z.strictObject({
  engine: decisionEngineIdSchema,
  model: jevModelSchema,
});
export type SetDecisionEngineModelInput = z.input<typeof setDecisionEngineModelSchema>;

export const DECISION_ENGINE_DEFAULT_MODELS: Readonly<Record<DecisionEngineId, string>> = {
  jev: JEV_DEFAULT_MODEL,
};

/** The decision engine of an agent kind, or null for a model-driven agent. */
export function decisionEngineOfKind(kind: AgentKind): DecisionEngineId | null {
  return (DECISION_ENGINE_IDS as readonly string[]).includes(kind)
    ? (kind as DecisionEngineId)
    : null;
}

export const DECISION_ENGINE_COPY = {
  sectionTitle: 'Decision engines',
  sectionBody:
    'Decision agents follow rules you write and ask a decision model when a rule needs one. Set an engine up to create its decision agents on the Agents page.',
  /** D-309: an engine set up before keys were needed (the 0059 backfill). */
  needsKey: (label: string) => `${label} needs an API key. Add one in Settings > Model providers.`,
  keyRefused: (label: string) => `${label} refused this key. Check it and try again.`,
  keyTestFailed: (label: string) => `${label} did not answer the test call. Try again in a moment.`,
  modelUnknown: (label: string) => `${label} does not offer that model. Choose one from the list.`,
  grantHint: 'Grant Ask Jev to an agent so it can ask Jev for decisions.',
  /** Creating, duplicating or activating a decision agent while its engine is off. */
  notSetUp: (label: string) => `Set up ${label} in Settings > Model providers first.`,
  alreadySetUp: (label: string) => `${label} is already set up.`,
  alreadyOff: (label: string) => `${label} is not set up.`,
  /** The banner on a decision agent's page while its engine is off. */
  turnedOffBanner: (label: string) =>
    `${label} is turned off in Model providers, so this decision agent is paused.`,
} as const;

/** One decision engine card (Settings > Model providers). */
export interface DecisionEngineSummary {
  engine: DecisionEngineId;
  label: string;
  description: string;
  /** D-309: `needs_key` is set up but without an API key (turns skip until one is added). */
  status: 'set_up' | 'not_set_up' | 'needs_key';
  /** ISO time it was set up, or null. */
  enabledAt: string | null;
  /** D-309: the key's last four characters (`…a1b2`), or null. Never the key. */
  keyHint: string | null;
  /** D-309: the model it answers with (`jev-latest`), or null when not set up. */
  model: string | null;
  /** Decision agents of this engine in the organisation (not deleted). */
  agents: number;
  /** Of those, the active ones: turning the engine off pauses them. */
  activeAgents: number;
}

/** The models an engine offers, read with the organisation's key (D-309). */
export interface DecisionEngineModels {
  engine: DecisionEngineId;
  models: JevModelInfo[];
}

/** What turning an engine off did. */
export interface DecisionEngineTurnedOff {
  engine: DecisionEngineId;
  /** The decision agents it paused. */
  agentsPaused: { id: string; name: string }[];
}
