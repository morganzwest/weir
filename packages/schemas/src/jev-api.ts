// Jev, TypeSafe's decision model (D-309, superseding D-256's "not an LLM, no key, no cost"). Jev
// answers typed questions about a state with probabilities and confidence. It is an external
// service at https://api.typesafe.ai with a per-organisation API key, billed per input token.
//
// This module holds what every package shares: the question and answer shapes (the request the
// adapter sends and the response it accepts), the limits Weir puts on them, the price and the
// copy. Weir supports the `noul` (yes or no), `choice` and `score` question types; `box` (images)
// is not supported in v1.

import { z } from 'zod';
import type { CreateContractInput } from './contract';

export const JEV_API_BASE_URL = 'https://api.typesafe.ai';

/** The provider label on usage and spend (D-309). */
export const JEV_PROVIDER_LABEL = 'Jev (TypeSafe)';
/** `agent_turns.provider` and spend rows for Jev usage. */
export const JEV_PROVIDER_ID = 'jev';

/** The model alias new set-ups use; pinned versions come from `GET /v1/models`. */
export const JEV_DEFAULT_MODEL = 'jev-latest';
/** Aliases the console always offers, even before the model list loads. */
export const JEV_MODEL_ALIASES = ['jev-latest', 'jev-preview'] as const;
/** `jev-latest`, `jev-preview` or a pinned `jev-1.14.0`. */
export const JEV_MODEL_PATTERN = /^jev-(?:latest|preview|\d{1,3}\.\d{1,3}\.\d{1,3})$/;

export const jevModelSchema = z
  .string()
  .trim()
  .max(40)
  .regex(JEV_MODEL_PATTERN, 'Choose a Jev model, for example jev-latest or jev-1.14.0.');

export const JEV_QUESTION_TYPES = ['noul', 'choice', 'score'] as const;
export type JevQuestionType = (typeof JEV_QUESTION_TYPES)[number];

export const JEV_QUESTION_TYPE_LABELS: Readonly<Record<JevQuestionType, string>> = {
  noul: 'Yes or no',
  choice: 'One of a list',
  score: 'Score',
};

/** Limits Weir puts on Jev requests (D-309). The API allows more; these keep cost predictable. */
export const JEV_API_LIMITS = {
  /** Questions in one request, one decision agent or one flow step. */
  questionsMax: 10,
  questionNameMax: 40,
  instructionsMax: 2000,
  criterionMax: 500,
  /** Options of a choice question (the API allows 255). */
  choiceOptionsMax: 20,
  choiceOptionNameMax: 40,
  /** Levels of a score question (the API allows 1 to 10). */
  scoreLevelsMax: 10,
  /**
   * Characters of the state sent to Jev. Jev reads up to 64k tokens per request; at roughly four
   * characters a token, 200,000 characters stays under it with room for the questions.
   */
  stateCharsMax: 200_000,
  /** One request may take this long before Weir gives up on it. */
  timeoutMs: 30_000,
} as const;

/**
 * Price: USD 0.042 per million input tokens (USD 42 per billion); output is free. Converted like
 * the price list (D-118: 1 USD = GBP 0.80): GBP 0.0000336 per 1,000 input tokens, which is 3,360
 * micro-pence per 1,000 tokens (1 GBP = 100,000,000 micro-pence).
 */
export const JEV_PRICE = { inMicroPencePer1k: 3360, outMicroPencePer1k: 0 } as const;

/** What Jev input tokens cost in integer micro-pence, rounded up (as `costMicroPence`). */
export function jevCostMicroPence(inputTokens: number): number {
  const tokens = BigInt(Math.max(0, Math.trunc(Number.isFinite(inputTokens) ? inputTokens : 0)));
  return Number((tokens * BigInt(JEV_PRICE.inMicroPencePer1k) + 999n) / 1000n);
}

/** Question and option names: snake_case, so they read as `answers.is_urgent` in templates. */
export const JEV_NAME_PATTERN = /^[a-z][a-z0-9_]*$/;

export const JEV_API_COPY = {
  questionName: 'Question names are lower case letters, numbers and _, starting with a letter.',
  questionNameLong: `Question names can be at most ${JEV_API_LIMITS.questionNameMax} characters.`,
  optionName: 'Option names are lower case letters, numbers and _, starting with a letter.',
  optionsEmpty: 'Add at least one option.',
  tooManyOptions: `A question can have at most ${JEV_API_LIMITS.choiceOptionsMax} options.`,
  levelsEmpty: 'Add at least two levels to the score, lowest first.',
  tooManyLevels: `A score can have at most ${JEV_API_LIMITS.scoreLevelsMax} levels.`,
  criterionLong: `Descriptions can be at most ${JEV_API_LIMITS.criterionMax} characters.`,
  criterionEmpty: 'Describe each option.',
  instructionsLong: `Instructions can be at most ${JEV_API_LIMITS.instructionsMax.toLocaleString('en-GB')} characters.`,
  questionsEmpty: 'Ask at least one question.',
  tooManyQuestions: `Ask at most ${JEV_API_LIMITS.questionsMax} Jev questions.`,
  stateTooLarge: `The data sent to Jev is too large (at most ${JEV_API_LIMITS.stateCharsMax.toLocaleString('en-GB')} characters).`,
  stateEmpty: 'Give Jev the data to decide on.',
} as const;

const questionName = z
  .string()
  .min(1, JEV_API_COPY.questionName)
  .max(JEV_API_LIMITS.questionNameMax, JEV_API_COPY.questionNameLong)
  .regex(JEV_NAME_PATTERN, JEV_API_COPY.questionName);

const criterion = z
  .string()
  .trim()
  .min(1, JEV_API_COPY.criterionEmpty)
  .max(JEV_API_LIMITS.criterionMax, JEV_API_COPY.criterionLong);

const optionName = z
  .string()
  .min(1, JEV_API_COPY.optionName)
  .max(JEV_API_LIMITS.choiceOptionNameMax, JEV_API_COPY.optionName)
  .regex(JEV_NAME_PATTERN, JEV_API_COPY.optionName);

const instructions = z.string().max(JEV_API_LIMITS.instructionsMax, JEV_API_COPY.instructionsLong);

/**
 * One question as Jev receives it (`questions.<name>` in `POST /v1/systemone`). `instructions`
 * here is plain text: decision agents and flow steps render their templates before sending.
 */
export const jevQuestionSchema = z.discriminatedUnion('type', [
  z.strictObject({
    type: z.literal('noul'),
    instructions: instructions.optional(),
    /** What yes and no mean (optional). */
    criteria: z.strictObject({ true: criterion, false: criterion }).optional(),
  }),
  z.strictObject({
    type: z.literal('choice'),
    instructions: instructions.optional(),
    /** Option name to what it means. */
    criteria: z
      .record(optionName, criterion)
      .refine((c) => Object.keys(c).length >= 1, JEV_API_COPY.optionsEmpty)
      .refine(
        (c) => Object.keys(c).length <= JEV_API_LIMITS.choiceOptionsMax,
        JEV_API_COPY.tooManyOptions,
      ),
  }),
  z.strictObject({
    type: z.literal('score'),
    instructions: instructions.optional(),
    /** Levels, lowest first: the answer's score is the 1-based level. */
    criteria: z
      .array(criterion)
      .min(2, JEV_API_COPY.levelsEmpty)
      .max(JEV_API_LIMITS.scoreLevelsMax, JEV_API_COPY.tooManyLevels),
  }),
]);
export type JevQuestion = z.infer<typeof jevQuestionSchema>;

/** The questions of one request: name to question, 1 to 10. */
export const jevQuestionsSchema = z
  .record(questionName, jevQuestionSchema)
  .refine((q) => Object.keys(q).length >= 1, JEV_API_COPY.questionsEmpty)
  .refine(
    (q) => Object.keys(q).length <= JEV_API_LIMITS.questionsMax,
    JEV_API_COPY.tooManyQuestions,
  );
export type JevQuestions = z.infer<typeof jevQuestionsSchema>;

/** The state Jev decides on: text, an object or a list. */
export const jevStateSchema = z.union([
  z.string(),
  z.record(z.string(), z.unknown()),
  z.array(z.unknown()),
]);
export type JevState = z.infer<typeof jevStateSchema>;

/** `POST /v1/systemone` request body. */
export const jevAskRequestSchema = z.strictObject({
  model: jevModelSchema,
  state: jevStateSchema,
  questions: jevQuestionsSchema,
});
export type JevAskRequest = z.infer<typeof jevAskRequestSchema>;

const probability = z.number().min(0).max(1);

/** One answer as Jev sends it. Unknown extra fields are ignored. */
export const jevAnswerSchema = z.discriminatedUnion('type', [
  z.object({ type: z.literal('noul'), noul: probability }),
  z.object({
    type: z.literal('choice'),
    choice: z.string().min(1).max(255),
    confidence: probability,
    probabilities: z.record(z.string(), probability).optional(),
  }),
  z.object({
    type: z.literal('score'),
    score: z.number().finite(),
    confidence: probability,
    legend: z.unknown().optional(),
    probabilities: z.unknown().optional(),
  }),
]);
export type JevApiAnswer = z.infer<typeof jevAnswerSchema>;

/** `POST /v1/systemone` response body. */
export const jevAskResponseSchema = z.object({
  model: z.string().min(1).max(100),
  answers: z.record(z.string(), jevAnswerSchema),
  usage: z.object({
    input_tokens: z.number().int().min(0),
    output_tokens: z.number().int().min(0),
  }),
});
export type JevAskResponse = z.infer<typeof jevAskResponseSchema>;

/** `GET /v1/models` response body. */
export const jevModelsResponseSchema = z.object({
  models: z
    .array(
      z.object({
        name: z.string().min(1).max(100),
        description: z.string().max(2000).nullish(),
        release_date: z.string().max(40).nullish(),
      }),
    )
    .max(200),
});

/** A Jev model offered in Settings > Model providers. */
export interface JevModelInfo {
  name: string;
  description: string | null;
  releaseDate: string | null;
}

/**
 * An answer as Weir stores and shows it (steps' outputs, turns, tool results): the type, the
 * value and the confidence. Yes or no answers carry the probability of yes (`noul`) and, for
 * symmetry, `confidence` = the probability of the more likely answer. Never the state.
 */
export type JevAnswer =
  | { type: 'noul'; noul: number; confidence: number }
  | { type: 'choice'; choice: string; confidence: number }
  | { type: 'score'; score: number; confidence: number };

export const jevStoredAnswerSchema = z.discriminatedUnion('type', [
  z.strictObject({ type: z.literal('noul'), noul: probability, confidence: probability }),
  z.strictObject({
    type: z.literal('choice'),
    choice: z.string().min(1).max(255),
    confidence: probability,
  }),
  z.strictObject({ type: z.literal('score'), score: z.number().finite(), confidence: probability }),
]);

/** Rounds to 4 places, so stored answers stay short and stable. */
const round4 = (n: number) => Math.round(n * 10_000) / 10_000;

/** The stored form of an API answer. */
export function toJevAnswer(answer: JevApiAnswer): JevAnswer {
  switch (answer.type) {
    case 'noul':
      return {
        type: 'noul',
        noul: round4(answer.noul),
        confidence: round4(Math.max(answer.noul, 1 - answer.noul)),
      };
    case 'choice':
      return {
        type: 'choice',
        choice: answer.choice,
        confidence: round4(answer.confidence),
      };
    case 'score':
      return { type: 'score', score: answer.score, confidence: round4(answer.confidence) };
  }
}

/** Jev's usage of one request, with its cost (D-309). */
export interface JevUsage {
  model: string;
  tokensIn: number;
  tokensOut: number;
  costMicroPence: number;
}

/** The state as Jev receives it, or a refusal when it is too large or empty. */
export function jevStatePayload(
  value: unknown,
): { ok: true; state: JevState; chars: number } | { ok: false; reason: string } {
  if (value === undefined || value === null) return { ok: false, reason: JEV_API_COPY.stateEmpty };
  let state: JevState;
  if (typeof value === 'string') {
    if (value.trim() === '') return { ok: false, reason: JEV_API_COPY.stateEmpty };
    state = value;
  } else if (Array.isArray(value)) {
    state = value;
  } else if (typeof value === 'object') {
    state = value as Record<string, unknown>;
  } else {
    state = String(value);
  }
  let chars: number;
  try {
    chars = typeof state === 'string' ? state.length : JSON.stringify(state).length;
  } catch {
    return { ok: false, reason: JEV_API_COPY.stateEmpty };
  }
  if (chars > JEV_API_LIMITS.stateCharsMax)
    return { ok: false, reason: JEV_API_COPY.stateTooLarge };
  return { ok: true, state, chars };
}

/** `Is this urgent?` style text for a question: its instructions, else its name in words. */
export function jevQuestionText(name: string, question: { instructions?: string | undefined }) {
  const text = question.instructions?.trim();
  if (text) return text.length > 120 ? `${text.slice(0, 117)}...` : text;
  const words = name.replace(/_/g, ' ');
  return `${words.charAt(0).toUpperCase()}${words.slice(1)}`;
}

// ---------------------------------------------------------------------------------------------
// Ask Jev: the built-in contract other agents call (D-309)

/** The built-in contract an LLM agent calls to ask Jev (granted per agent: the "if enabled"). */
export const JEV_ASK_CONTRACT_NAME = 'jev.ask';

/**
 * Created in every workspace of the organisation while Jev is set up, deprecated when it is
 * turned off. Read-only, low risk, no approval. The model is the organisation's (not an input).
 */
export const JEV_ASK_CONTRACT: CreateContractInput = {
  name: JEV_ASK_CONTRACT_NAME,
  title: 'Ask Jev',
  description:
    'Ask Jev, a decision model, typed questions about some facts and get answers with a ' +
    'confidence. Use it when a decision should be consistent and explainable. state is the ' +
    'facts, as text or JSON. questions maps a snake_case name to a question: ' +
    '{"type":"noul"} for yes or no (optional "criteria": {"true": "...", "false": "..."}), ' +
    '{"type":"choice","criteria":{"option_name":"what it means"}} for one of a list, or ' +
    '{"type":"score","criteria":["lowest level","...","highest level"]} for a score; each may ' +
    'have "instructions". At most 10 questions.',
  risk: 'low',
  approvalPolicy: 'None',
  fields: [
    {
      name: 'state',
      type: 'string',
      required: true,
      description: 'The facts to decide on, as text or JSON text.',
    },
    {
      name: 'questions',
      type: 'object',
      required: true,
      description: 'Question name to question (noul, choice or score), at most 10.',
    },
  ],
};

/** Reads the Ask Jev arguments: JSON text in `state` becomes JSON. */
export function parseJevAskArgs(
  args: unknown,
): { ok: true; state: JevState; questions: JevQuestions } | { ok: false; reason: string } {
  const record = args && typeof args === 'object' ? (args as Record<string, unknown>) : {};
  let stateValue: unknown = record.state;
  if (typeof stateValue === 'string') {
    const text = stateValue.trim();
    if (text.startsWith('{') || text.startsWith('[')) {
      try {
        stateValue = JSON.parse(text);
      } catch {
        // Not JSON: Jev reads it as text.
      }
    }
  }
  const state = jevStatePayload(stateValue);
  if (!state.ok) return state;
  const questions = jevQuestionsSchema.safeParse(record.questions);
  if (!questions.success) {
    return {
      ok: false,
      reason: questions.error.issues[0]?.message ?? JEV_API_COPY.questionsEmpty,
    };
  }
  return { ok: true, state: state.state, questions: questions.data };
}
