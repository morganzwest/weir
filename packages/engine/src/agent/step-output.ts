// What an agent step must answer (SPEC FR-44, §6.3 agent `{ decisions, outputSchema? }`, §7.4
// `responseSchema`, D-125): one of the node's decisions, a reason and optional text, plus the
// extra fields of the node's `outputSchema`. The same JSON Schema is sent to the provider as the
// response schema and checked here with Ajv before the step is checkpointed; an answer that does
// not match is a failed attempt (retryable: the next attempt may answer well).
//
// Messages name fields and keywords only, never what the model wrote (golden rule 8).

import { contractSchemaHash, contractValidator } from '@weir/gateway';

type ValidateFunction = ReturnType<typeof contractValidator>;
type ErrorObject = NonNullable<ValidateFunction['errors']>[number];

/** Lengths the answer may have (the step output is a checkpoint later steps template from). */
const AGENT_STEP_OUTPUT_LIMITS = {
  reasonChars: 2000,
  textChars: 4000,
  /** Characters of an answer that came back as text and must be parsed as JSON. */
  answerChars: 64_000,
} as const;

/** The base fields every agent step answers with (FR-44). */
export const AGENT_STEP_RESERVED_FIELDS = ['decision', 'reason', 'text'] as const;

export const AGENT_STEP_OUTPUT_COPY = {
  schemaNotObject: 'The output schema must describe an object with properties.',
  schemaReserved: 'The output schema cannot redefine decision, reason or text.',
  schemaInvalid: 'The output schema is not a valid JSON Schema.',
  notJson: 'The agent did not answer with a JSON object.',
  decision: (decisions: readonly string[]) =>
    `The agent's decision is not one of this step's decisions (${decisions.join(', ')}).`,
  noReason: 'The agent gave no reason for its decision.',
  tooLong: (field: string) => `The agent's ${field} is too long.`,
  mismatch: (detail: string) => `The agent's answer does not match the output schema: ${detail}.`,
} as const;

type JsonSchema = Record<string, unknown>;

export interface AgentStepSchemas {
  /** Sent to the provider (§7.4 `responseSchema`). */
  response: JsonSchema;
  /** Checked before checkpointing: the response schema plus length limits. */
  validate: ValidateFunction;
}

export type ComposeResult = { ok: true; schemas: AgentStepSchemas } | { ok: false; error: string };

const isPlainObject = (value: unknown): value is Record<string, unknown> =>
  value !== null && typeof value === 'object' && !Array.isArray(value);

/** The node's extra fields: `properties` and `required` of an object schema. */
function extrasOf(
  outputSchema: JsonSchema | undefined,
): { properties: Record<string, unknown>; required: string[] } | string {
  if (!outputSchema || Object.keys(outputSchema).length === 0) {
    return { properties: {}, required: [] };
  }
  const { type, properties, required } = outputSchema;
  if (type !== undefined && type !== 'object') return AGENT_STEP_OUTPUT_COPY.schemaNotObject;
  if (!isPlainObject(properties)) return AGENT_STEP_OUTPUT_COPY.schemaNotObject;
  const names = Object.keys(properties);
  if (names.some((name) => (AGENT_STEP_RESERVED_FIELDS as readonly string[]).includes(name))) {
    return AGENT_STEP_OUTPUT_COPY.schemaReserved;
  }
  if (required !== undefined) {
    if (!Array.isArray(required) || !required.every((r) => typeof r === 'string')) {
      return AGENT_STEP_OUTPUT_COPY.schemaInvalid;
    }
  }
  const list = (required as string[] | undefined) ?? [];
  if (list.some((name) => !names.includes(name))) return AGENT_STEP_OUTPUT_COPY.schemaInvalid;
  return { properties, required: [...new Set(list)] };
}

function build(
  decisions: readonly string[],
  extras: { properties: Record<string, unknown>; required: string[] },
  limits: boolean,
): JsonSchema {
  return {
    type: 'object',
    properties: {
      decision: {
        type: 'string',
        enum: [...decisions],
        description: 'Exactly one of the allowed decisions.',
      },
      reason: {
        type: 'string',
        description: 'One or two sentences explaining the decision, citing knowledge as [n].',
        ...(limits ? { minLength: 1, maxLength: AGENT_STEP_OUTPUT_LIMITS.reasonChars } : {}),
      },
      text: {
        type: 'string',
        description: 'Only when the task asks for wording, for example a reply to send.',
        ...(limits ? { maxLength: AGENT_STEP_OUTPUT_LIMITS.textChars } : {}),
      },
      ...extras.properties,
    },
    required: ['decision', 'reason', ...extras.required],
    additionalProperties: false,
  };
}

/**
 * The response schema for a node's decisions and output schema, compiled once per distinct schema
 * (the gateway's bounded validator cache, D-115). An output schema Ajv refuses in strict mode, or
 * that is not an object schema, cannot be answered: the step fails without retry.
 */
export function composeAgentStepSchemas(cfg: {
  decisions: readonly string[];
  outputSchema?: JsonSchema | undefined;
}): ComposeResult {
  const extras = extrasOf(cfg.outputSchema);
  if (typeof extras === 'string') return { ok: false, error: extras };
  const response = build(cfg.decisions, extras, false);
  const checked = build(cfg.decisions, extras, true);
  try {
    return {
      ok: true,
      schemas: { response, validate: contractValidator(contractSchemaHash(checked), checked) },
    };
  } catch {
    return { ok: false, error: AGENT_STEP_OUTPUT_COPY.schemaInvalid };
  }
}

/**
 * The model's answer as a JSON value: the adapter's parsed `json`, else the text parsed as JSON
 * (a fenced ```json block is accepted). Undefined when there is nothing to parse.
 */
export function answerOf(result: { json?: unknown; text?: string | undefined }): unknown {
  if (result.json !== undefined) return result.json;
  const text = result.text?.trim();
  if (!text || text.length > AGENT_STEP_OUTPUT_LIMITS.answerChars) return undefined;
  const fenced = /^```(?:json)?\s*([\s\S]*?)\s*```$/i.exec(text);
  try {
    return JSON.parse(fenced?.[1] ?? text);
  } catch {
    return undefined;
  }
}

/** A field name from a JSON pointer, kept short and plain (no model text). */
function fieldOf(error: ErrorObject): string {
  const params = error.params as Record<string, unknown>;
  const pointer =
    error.keyword === 'required'
      ? `${error.instancePath}/${String(params.missingProperty ?? '')}`
      : error.instancePath;
  const path = pointer
    .split('/')
    .filter(Boolean)
    .map((p) => p.replaceAll('~1', '/').replaceAll('~0', '~'))
    .join('.');
  return /^[\w.[\]-]{1,120}$/.test(path) ? path : 'a field';
}

function detailOf(error: ErrorObject): string {
  const field = fieldOf(error);
  const params = error.params as Record<string, unknown>;
  switch (error.keyword) {
    case 'required':
      return `${field} is missing`;
    case 'type':
      return `${field} must be ${String(params.type ?? 'of another type')}`;
    case 'additionalProperties':
      return 'it has fields the schema does not list';
    case 'enum':
      return `${field} is not one of the allowed values`;
    default:
      return `${field} is not valid`;
  }
}

export type CheckedOutput =
  | { ok: true; output: Record<string, unknown> & { decision: string; reason: string } }
  | { ok: false; error: string };

/** Checks an answer against the step's schema, with plain messages for the base fields. */
export function checkAgentStepOutput(
  schemas: AgentStepSchemas,
  decisions: readonly string[],
  answer: unknown,
): CheckedOutput {
  if (!isPlainObject(answer)) return { ok: false, error: AGENT_STEP_OUTPUT_COPY.notJson };
  if (typeof answer.decision !== 'string' || !decisions.includes(answer.decision)) {
    return { ok: false, error: AGENT_STEP_OUTPUT_COPY.decision(decisions) };
  }
  if (typeof answer.reason !== 'string' || answer.reason.trim() === '') {
    return { ok: false, error: AGENT_STEP_OUTPUT_COPY.noReason };
  }
  if (answer.reason.length > AGENT_STEP_OUTPUT_LIMITS.reasonChars) {
    return { ok: false, error: AGENT_STEP_OUTPUT_COPY.tooLong('reason') };
  }
  if (typeof answer.text === 'string' && answer.text.length > AGENT_STEP_OUTPUT_LIMITS.textChars) {
    return { ok: false, error: AGENT_STEP_OUTPUT_COPY.tooLong('text') };
  }
  if (!schemas.validate(answer)) {
    const first = schemas.validate.errors?.[0];
    return {
      ok: false,
      error: AGENT_STEP_OUTPUT_COPY.mismatch(first ? detailOf(first) : 'it is not valid'),
    };
  }
  return {
    ok: true,
    output: answer as Record<string, unknown> & { decision: string; reason: string },
  };
}
