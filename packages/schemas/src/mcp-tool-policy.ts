// MCP tool policies (D-223 to D-227): what an Owner or Admin sets per enabled connector tool in
// Developers > Connections. Response redaction (field rules by path, an allow-list, pattern
// rules, each for everyone or for the agent only), locked arguments, a cache time for read-only
// tools and call limits. Stored as `mcp_tools.policy` (jsonb); the engine applies it in
// ConnectorTools.call and the agent turn. Shapes, limits, copy and the pure checks live here, so
// the console, core and the engine agree; the redaction engine itself is in @weir/mcp-client.

import { z } from 'zod';

export const REDACTION_ACTIONS = ['remove', 'replace', 'last', 'hash'] as const;
export type RedactionAction = (typeof REDACTION_ACTIONS)[number];

export const REDACTION_ACTION_LABELS: Readonly<Record<RedactionAction, string>> = {
  remove: 'Remove',
  replace: 'Replace with [redacted]',
  last: 'Keep the last characters',
  hash: 'Hash',
};

/**
 * Who a rule applies for. `everyone`: inside ConnectorTools.call, so run step outputs, the
 * ledger's result hash, the cache and the agent all get the redacted result. `agent`: only the
 * text the model reads (D-211 is the precedent); the run step keeps the value.
 */
export const REDACTION_AUDIENCES = ['everyone', 'agent'] as const;
export type RedactionAudience = (typeof REDACTION_AUDIENCES)[number];

export const REDACTION_AUDIENCE_LABELS: Readonly<Record<RedactionAudience, string>> = {
  everyone: 'Everyone',
  agent: 'Agent only',
};

export const REDACTION_BUILTINS = ['card', 'email', 'phone', 'uk_postcode', 'iban'] as const;
export type RedactionBuiltin = (typeof REDACTION_BUILTINS)[number];

export const REDACTION_BUILTIN_LABELS: Readonly<Record<RedactionBuiltin, string>> = {
  card: 'Card numbers (Luhn checked)',
  email: 'Email addresses',
  phone: 'Phone numbers',
  uk_postcode: 'UK postcodes',
  iban: 'IBANs (checksum checked)',
};

/** What `replace` writes, and what a value that cannot be shown becomes. */
export const REDACTED_TEXT = '[redacted]';

/** The vault purpose that binds a workspace's sealed redaction key to it (SEC-03, D-223). */
export const redactionKeySecretPurpose = (workspaceId: string) => `redaction-key:${workspaceId}`;

export const MCP_TOOL_POLICY_LIMITS = {
  pathMax: 300,
  pathSegmentsMax: 12,
  keyMax: 100,
  fieldRulesMax: 100,
  allowPathsMax: 100,
  patternRulesMax: 25,
  patternNameMax: 60,
  /** Custom regular expressions: characters, the largest bounded repeat, and the work bound. */
  patternMax: 200,
  repeatMax: 100,
  patternWorkMax: 1000,
  keepMin: 1,
  keepMax: 8,
  locksMax: 50,
  lockValueMax: 2000,
  cacheMinSeconds: 10,
  cacheMaxSeconds: 3600,
  perMinuteMax: 600,
  perDayMax: 100_000,
  /** Preview: the pasted sample and the arguments of a test call (characters of JSON). */
  sampleMax: 256 * 1024,
  argsMax: 16 * 1024,
} as const;

/** Cache times offered in the console (seconds). Any whole number in the range is valid. */
export const MCP_CACHE_CHOICES = [10, 30, 60, 300, 900, 1800, 3600] as const;

const L = MCP_TOOL_POLICY_LIMITS;

export const MCP_TOOL_POLICY_COPY = {
  pathEmpty: 'Enter a path, for example bookings[*].guest.phone.',
  pathLong: `Paths can be at most ${L.pathMax} characters and ${L.pathSegmentsMax} parts.`,
  pathSyntax:
    'Use names separated by dots, [*] for every item of a list, [0] for one item and * for any name, for example bookings[*].guest.phone.',
  pathReserved: 'Paths cannot use __proto__, constructor or prototype.',
  keep: `Keep between ${L.keepMin} and ${L.keepMax} characters.`,
  fieldRules: `A tool can have at most ${L.fieldRulesMax} field rules.`,
  allowPaths: `An allow-list can have between 1 and ${L.allowPathsMax} paths.`,
  patternRules: `A tool can have at most ${L.patternRulesMax} pattern rules.`,
  patternName: `Name the pattern in at most ${L.patternNameMax} characters.`,
  patternDuplicate: 'Each built-in pattern can be used once.',
  patternEmpty: 'Enter a regular expression.',
  patternLong: `Regular expressions can be at most ${L.patternMax} characters.`,
  patternInvalid: 'This is not a valid regular expression.',
  patternBackReference: 'Back-references (\\1, \\k<name>) are not allowed.',
  patternLookaround: 'Lookahead and lookbehind are not allowed.',
  patternUnbounded:
    'Use a bounded repeat such as {1,20} instead of +, * or {n,}, so the pattern always finishes quickly.',
  patternRepeat: `Repeats can be at most {0,${L.repeatMax}}.`,
  patternNested:
    'A repeated group cannot contain another repeat or alternatives (|), because that can take very long to check.',
  patternWork:
    'This pattern can match in too many ways to check quickly. Use fewer or smaller repeats.',
  locksTooMany: `A tool can have at most ${L.locksMax} locked arguments.`,
  lockUnknown: (name: string) => `${name.slice(0, 64)} is not an argument of this tool.`,
  lockAll:
    'Leave at least one argument unlocked: a contract needs at least one field for agents to set.',
  lockLong: `Locked values can be at most ${L.lockValueMax.toLocaleString('en-GB')} characters of JSON.`,
  lockType: (name: string, type: string) => `${name.slice(0, 64)} must be ${type}.`,
  lockChoice: (name: string) => `${name.slice(0, 64)} must be one of the tool's choices.`,
  cacheRange: `Cache results for between ${L.cacheMinSeconds} seconds and 1 hour.`,
  cacheReadOnly: 'Only read-only tools can be cached: other tools change data, so every call runs.',
  perMinute: `Calls per minute must be between 1 and ${L.perMinuteMax}.`,
  perDay: `Calls per day must be between 1 and ${L.perDayMax.toLocaleString('en-GB')}.`,
  unreadable:
    "The tool's policies can't be read. Open them in Developers > Connections and save them again.",
  callLimit: (contract: string) => `Call limit reached for ${contract}`,
  sampleJson: 'Paste a JSON object, like the result the tool returns.',
  sampleLong: `Samples can be at most ${L.sampleMax / 1024} KB.`,
  argsJson: 'Enter the arguments as a JSON object, for example {"from": "2026-12-10"}.',
  previewReadOnly:
    'Only read-only tools can be called for a preview. Paste a sample result instead.',
  previewSource: 'Paste a sample result or enter arguments for a test call.',
} as const;

// ---------------------------------------------------------------------------------------------
// Paths

/** One step of a redaction path. */
export type RedactionStep =
  | { kind: 'key'; key: string }
  /** `*`: any name of an object. */
  | { kind: 'anyKey' }
  /** `[*]` (`index` null) or `[n]`: items of a list. */
  | { kind: 'item'; index: number | null };

const RESERVED_KEYS = new Set(['__proto__', 'constructor', 'prototype']);
// A name: anything but dots, brackets, `*` and control characters.
// biome-ignore lint/suspicious/noControlCharactersInRegex: control characters are refused here.
const KEY = /^[^.[\]*\u0000-\u001f\u007f]+$/;

/**
 * Parses `bookings[*].guest.phone` into steps, or returns the copy of the problem. Names are
 * separated by dots; `*` is any name, `[*]` every item of a list and `[n]` one item.
 */
export function parseRedactionPath(
  path: string,
): { ok: true; steps: RedactionStep[] } | { ok: false; problem: string } {
  if (path.length === 0) return { ok: false, problem: MCP_TOOL_POLICY_COPY.pathEmpty };
  if (path.length > L.pathMax) return { ok: false, problem: MCP_TOOL_POLICY_COPY.pathLong };
  const steps: RedactionStep[] = [];
  for (const part of path.split('.')) {
    const match = /^([^[\]]*)((?:\[(?:\*|\d{1,6})\])*)$/.exec(part);
    if (!match) return { ok: false, problem: MCP_TOOL_POLICY_COPY.pathSyntax };
    const [, name = '', brackets = ''] = match;
    if (name === '*') steps.push({ kind: 'anyKey' });
    else if (name !== '' && name.length <= L.keyMax && KEY.test(name) && name.trim() === name) {
      if (RESERVED_KEYS.has(name)) return { ok: false, problem: MCP_TOOL_POLICY_COPY.pathReserved };
      steps.push({ kind: 'key', key: name });
    } else return { ok: false, problem: MCP_TOOL_POLICY_COPY.pathSyntax };
    for (const item of brackets.match(/\[(\*|\d+)\]/g) ?? []) {
      const inner = item.slice(1, -1);
      steps.push({ kind: 'item', index: inner === '*' ? null : Number(inner) });
    }
  }
  if (steps.length > L.pathSegmentsMax) {
    return { ok: false, problem: MCP_TOOL_POLICY_COPY.pathLong };
  }
  return { ok: true, steps };
}

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === 'object' && value !== null && !Array.isArray(value);

/** A name a path can carry (no dots, brackets or `*`), so a schema property can be offered. */
const pathKey = (name: string) =>
  name.length > 0 &&
  name.length <= L.keyMax &&
  KEY.test(name) &&
  name.trim() === name &&
  !RESERVED_KEYS.has(name);

/**
 * Paths a field rule can pick from the tool's output schema, in schema order: every property at
 * every depth, `[*]` for list items (`units`, `units[*]`, `units[*].unit`). Local `$ref`s are not
 * followed. At most 300 paths, 6 levels deep.
 */
export function outputSchemaPaths(outputSchema: unknown): string[] {
  const out: string[] = [];
  const walk = (schema: unknown, prefix: string, depth: number) => {
    if (!isRecord(schema) || depth > 6 || out.length >= 300) return;
    if (isRecord(schema.properties)) {
      for (const [name, child] of Object.entries(schema.properties)) {
        if (!pathKey(name) || out.length >= 300) continue;
        const path = prefix ? `${prefix}.${name}` : name;
        out.push(path);
        walk(child, path, depth + 1);
      }
    }
    if (prefix && isRecord(schema.items)) {
      const path = `${prefix}[*]`;
      if (out.length < 300) out.push(path);
      walk(schema.items, path, depth + 1);
    }
  };
  walk(outputSchema, '', 0);
  return out;
}

// ---------------------------------------------------------------------------------------------
// Custom patterns

/**
 * Why a custom regular expression is refused, or null when it is safe to run on every string of
 * a tool result (D-224). Safe means: at most 200 characters, valid with the `u` flag, no
 * back-references or lookaround, only bounded repeats (`?`, `{n}`, `{m,n}` up to 100; never `*`,
 * `+` or `{n,}`), no repeated group that contains a repeat or `|`, and at most 1,000 ways to
 * match at one position (the product of the repeats' ranges). Such a pattern does a bounded
 * amount of work at each position, so checking a string takes time in proportion to its length.
 */
export function customPatternProblem(source: string, ignoreCase = false): string | null {
  const copy = MCP_TOOL_POLICY_COPY;
  if (source.length === 0) return copy.patternEmpty;
  if (source.length > L.patternMax) return copy.patternLong;
  try {
    new RegExp(source, ignoreCase ? 'giu' : 'gu');
  } catch {
    return copy.patternInvalid;
  }
  interface Frame {
    repeats: boolean;
    alternatives: boolean;
  }
  const stack: Frame[] = [{ repeats: false, alternatives: false }];
  const top = () => stack[stack.length - 1] as Frame;
  let work = 1;
  /** What the next quantifier would repeat: nothing, a single atom, or the group just closed. */
  let previous: { kind: 'none' } | { kind: 'atom' } | { kind: 'group'; frame: Frame } = {
    kind: 'none',
  };
  /** Skips `\u{…}`, `\p{…}` and fixed-length escapes; returns the index after the escape. */
  const skipEscape = (at: number): number => {
    const next = source.charAt(at + 1);
    if ((next === 'u' || next === 'p' || next === 'P') && source.charAt(at + 2) === '{') {
      const end = source.indexOf('}', at);
      return end === -1 ? source.length : end + 1;
    }
    if (next === 'u') return at + 6;
    if (next === 'x') return at + 4;
    if (next === 'c') return at + 3;
    return at + 2;
  };
  const quantify = (min: number, max: number | null): string | null => {
    if (max === null) return copy.patternUnbounded;
    if (max > L.repeatMax) return copy.patternRepeat;
    if (previous.kind === 'group') {
      if (previous.frame.repeats || previous.frame.alternatives) return copy.patternNested;
    }
    top().repeats = true;
    work *= max - min + 1;
    if (work > L.patternWorkMax) return copy.patternWork;
    return null;
  };

  let i = 0;
  while (i < source.length) {
    const c = source.charAt(i);
    if (c === '\\') {
      const next = source.charAt(i + 1);
      if (/[1-9]/.test(next) || next === 'k') return copy.patternBackReference;
      i = skipEscape(i);
      previous = { kind: 'atom' };
      continue;
    }
    if (c === '[') {
      i += 1;
      while (i < source.length && source.charAt(i) !== ']') {
        i = source.charAt(i) === '\\' ? skipEscape(i) : i + 1;
      }
      i += 1;
      previous = { kind: 'atom' };
      continue;
    }
    if (c === '(') {
      if (/^\(\?(?:=|!|<=|<!)/.test(source.slice(i, i + 4))) return copy.patternLookaround;
      if (source.startsWith('(?:', i)) i += 3;
      else if (source.startsWith('(?<', i)) i = source.indexOf('>', i) + 1;
      else i += 1;
      stack.push({ repeats: false, alternatives: false });
      previous = { kind: 'none' };
      continue;
    }
    if (c === ')') {
      const frame = stack.pop() as Frame;
      top().repeats ||= frame.repeats;
      top().alternatives ||= frame.alternatives;
      previous = { kind: 'group', frame };
      i += 1;
      continue;
    }
    if (c === '|') {
      top().alternatives = true;
      previous = { kind: 'none' };
      i += 1;
      continue;
    }
    if (c === '*' || c === '+') return copy.patternUnbounded;
    if (c === '?' || c === '{') {
      let min = 0;
      let max: number | null = 1;
      if (c === '{') {
        const end = source.indexOf('}', i);
        const body = source.slice(i + 1, end);
        const [low = '0', high] = body.split(',');
        min = Number(low);
        max = high === undefined ? min : high === '' ? null : Number(high);
        i = end + 1;
      } else i += 1;
      const problem = quantify(min, max);
      if (problem) return problem;
      // A lazy repeat (`{1,3}?`) is the same repeat.
      if (source.charAt(i) === '?') i += 1;
      previous = { kind: 'none' };
      continue;
    }
    previous = { kind: 'atom' };
    i += 1;
  }
  return null;
}

// ---------------------------------------------------------------------------------------------
// Rules and policy

const pathSchema = z
  .string()
  .trim()
  .superRefine((path, ctx) => {
    const parsed = parseRedactionPath(path);
    if (!parsed.ok) ctx.addIssue({ code: 'custom', message: parsed.problem });
  });

const keepSchema = z
  .number()
  .int(MCP_TOOL_POLICY_COPY.keep)
  .min(L.keepMin, MCP_TOOL_POLICY_COPY.keep)
  .max(L.keepMax, MCP_TOOL_POLICY_COPY.keep);

/** `keep` belongs to `last` only (how many characters stay readable). */
const actionFields = {
  action: z.enum(REDACTION_ACTIONS),
  keep: keepSchema.optional(),
  audience: z.enum(REDACTION_AUDIENCES).default('everyone'),
};

function checkKeep(
  rule: { action: RedactionAction; keep?: number | undefined },
  ctx: z.RefinementCtx,
) {
  if (rule.action === 'last' && rule.keep === undefined) {
    ctx.addIssue({ code: 'custom', message: MCP_TOOL_POLICY_COPY.keep, path: ['keep'] });
  }
}

export const redactionFieldRuleSchema = z
  .strictObject({ path: pathSchema, ...actionFields })
  .superRefine(checkKeep)
  .transform(({ keep, ...rule }) => (rule.action === 'last' ? { ...rule, keep } : rule));
export type RedactionFieldRule = z.output<typeof redactionFieldRuleSchema>;

export const redactionPatternRuleSchema = z
  .discriminatedUnion('kind', [
    z.strictObject({
      kind: z.literal('builtin'),
      builtin: z.enum(REDACTION_BUILTINS),
      ...actionFields,
    }),
    z.strictObject({
      kind: z.literal('custom'),
      name: z
        .string()
        .trim()
        .min(1, MCP_TOOL_POLICY_COPY.patternName)
        .max(L.patternNameMax, MCP_TOOL_POLICY_COPY.patternName),
      regex: z.string(),
      ignoreCase: z.boolean().default(false),
      ...actionFields,
    }),
  ])
  .superRefine((rule, ctx) => {
    checkKeep(rule, ctx);
    if (rule.kind === 'custom') {
      const problem = customPatternProblem(rule.regex, rule.ignoreCase);
      if (problem) ctx.addIssue({ code: 'custom', message: problem, path: ['regex'] });
    }
  })
  .transform(({ keep, ...rule }) => (rule.action === 'last' ? { ...rule, keep } : rule));
export type RedactionPatternRule = z.output<typeof redactionPatternRuleSchema>;

/**
 * Redaction of a tool's results. With `allow`, only the listed paths (and everything under them)
 * are returned to its audience, so fields a server adds later stay hidden; field rules and
 * pattern rules then apply to what is left.
 */
export const toolRedactionSchema = z
  .strictObject({
    allow: z
      .strictObject({
        paths: z
          .array(pathSchema)
          .min(1, MCP_TOOL_POLICY_COPY.allowPaths)
          .max(L.allowPathsMax, MCP_TOOL_POLICY_COPY.allowPaths),
        audience: z.enum(REDACTION_AUDIENCES).default('everyone'),
      })
      .optional(),
    fields: z
      .array(redactionFieldRuleSchema)
      .max(L.fieldRulesMax, MCP_TOOL_POLICY_COPY.fieldRules)
      .default([]),
    patterns: z
      .array(redactionPatternRuleSchema)
      .max(L.patternRulesMax, MCP_TOOL_POLICY_COPY.patternRules)
      .default([]),
  })
  .superRefine((redaction, ctx) => {
    const seen = new Set<string>();
    for (const [i, rule] of redaction.patterns.entries()) {
      if (rule.kind !== 'builtin') continue;
      if (seen.has(rule.builtin)) {
        ctx.addIssue({
          code: 'custom',
          message: MCP_TOOL_POLICY_COPY.patternDuplicate,
          path: ['patterns', i, 'builtin'],
        });
      }
      seen.add(rule.builtin);
    }
  });
export type ToolRedaction = z.output<typeof toolRedactionSchema>;
export type ToolRedactionInput = z.input<typeof toolRedactionSchema>;

/** A JSON value (a locked argument). */
export type JsonValue =
  | string
  | number
  | boolean
  | null
  | JsonValue[]
  | { [key: string]: JsonValue };

const jsonValueSchema: z.ZodType<JsonValue> = z.lazy(() =>
  z.union([
    z.string(),
    z.number(),
    z.boolean(),
    z.null(),
    z.array(jsonValueSchema),
    z.record(z.string(), jsonValueSchema),
  ]),
);

const lockValueSchema = jsonValueSchema.refine(
  (value) => JSON.stringify(value).length <= L.lockValueMax,
  MCP_TOOL_POLICY_COPY.lockLong,
);

/** Everything an admin sets for one tool. `{}` is no policy at all. */
export const mcpToolPolicySchema = z.strictObject({
  redaction: toolRedactionSchema.optional(),
  /** Argument name to its fixed value: merged into every call, hidden from agents. */
  locks: z
    .record(z.string().min(1).max(64), lockValueSchema)
    .refine((locks) => Object.keys(locks).length <= L.locksMax, MCP_TOOL_POLICY_COPY.locksTooMany)
    .optional(),
  /** Read-only tools only: seconds a result is reused for the same arguments. */
  cacheSeconds: z
    .number()
    .int(MCP_TOOL_POLICY_COPY.cacheRange)
    .min(L.cacheMinSeconds, MCP_TOOL_POLICY_COPY.cacheRange)
    .max(L.cacheMaxSeconds, MCP_TOOL_POLICY_COPY.cacheRange)
    .optional(),
  limits: z
    .strictObject({
      perMinute: z
        .number()
        .int(MCP_TOOL_POLICY_COPY.perMinute)
        .min(1, MCP_TOOL_POLICY_COPY.perMinute)
        .max(L.perMinuteMax, MCP_TOOL_POLICY_COPY.perMinute)
        .optional(),
      perDay: z
        .number()
        .int(MCP_TOOL_POLICY_COPY.perDay)
        .min(1, MCP_TOOL_POLICY_COPY.perDay)
        .max(L.perDayMax, MCP_TOOL_POLICY_COPY.perDay)
        .optional(),
    })
    .optional(),
});
export type McpToolPolicy = z.output<typeof mcpToolPolicySchema>;
export type McpToolPolicyInput = z.input<typeof mcpToolPolicySchema>;

/** The stored policy, or null when it cannot be read (the engine then refuses to call). */
export function readMcpToolPolicy(stored: unknown): McpToolPolicy | null {
  const parsed = mcpToolPolicySchema.safeParse(stored ?? {});
  return parsed.success ? parsed.data : null;
}

/** True when the redaction has nothing to do. */
export const isEmptyRedaction = (redaction: ToolRedaction | undefined): boolean =>
  !redaction ||
  (redaction.allow === undefined &&
    redaction.fields.length === 0 &&
    redaction.patterns.length === 0);

// ---------------------------------------------------------------------------------------------
// Locked arguments

/** The JSON type a property of an input schema takes (`["string","null"]` is string). */
function propertyType(property: unknown): string | undefined {
  if (!isRecord(property)) return undefined;
  const { type } = property;
  if (typeof type === 'string') return type;
  if (Array.isArray(type)) {
    const real = type.filter((t) => typeof t === 'string' && t !== 'null');
    return real.length === 1 ? (real[0] as string) : undefined;
  }
  if (Array.isArray(property.enum)) return 'string';
  if (isRecord(property.properties)) return 'object';
  if (property.items !== undefined) return 'array';
  return undefined;
}

const TYPE_WORDS: Readonly<Record<string, string>> = {
  string: 'text',
  number: 'a number',
  integer: 'a whole number',
  boolean: 'yes or no (true or false)',
  array: 'a list',
  object: 'an object',
};

/** Why `value` cannot be locked for argument `name` of `inputSchema`, or null. */
export function lockValueProblem(
  inputSchema: unknown,
  name: string,
  value: JsonValue,
): string | null {
  const properties =
    isRecord(inputSchema) && isRecord(inputSchema.properties) ? inputSchema.properties : {};
  if (!Object.hasOwn(properties, name)) return MCP_TOOL_POLICY_COPY.lockUnknown(name);
  const property = properties[name];
  const type = propertyType(property);
  const matches =
    type === undefined ||
    (type === 'string' && typeof value === 'string') ||
    (type === 'number' && typeof value === 'number') ||
    (type === 'integer' && typeof value === 'number' && Number.isInteger(value)) ||
    (type === 'boolean' && typeof value === 'boolean') ||
    (type === 'array' && Array.isArray(value)) ||
    (type === 'object' && isRecord(value));
  if (!matches) return MCP_TOOL_POLICY_COPY.lockType(name, TYPE_WORDS[type ?? ''] ?? type ?? '');
  const choices = isRecord(property) && Array.isArray(property.enum) ? property.enum : null;
  if (choices && !choices.some((choice) => choice === value)) {
    return MCP_TOOL_POLICY_COPY.lockChoice(name);
  }
  return null;
}

/**
 * The input schema agents and flows see: the locked arguments removed from `properties` and
 * `required`. Everything else is kept as the server sent it.
 */
export function unlockedInputSchema(
  inputSchema: Record<string, unknown>,
  locked: Iterable<string>,
): Record<string, unknown> {
  const names = new Set(locked);
  if (names.size === 0 || !isRecord(inputSchema.properties)) return inputSchema;
  const properties = Object.fromEntries(
    Object.entries(inputSchema.properties).filter(([name]) => !names.has(name)),
  );
  const out: Record<string, unknown> = { ...inputSchema, properties };
  if (Array.isArray(inputSchema.required)) {
    out.required = inputSchema.required.filter(
      (name) => typeof name !== 'string' || !names.has(name),
    );
  }
  return out;
}

// ---------------------------------------------------------------------------------------------
// Console input

/** Saving a tool's policies (`mcpToolPolicySchema`): the whole policy replaces the old one. */
export type UpdateMcpToolPolicyInput = McpToolPolicyInput;

/**
 * A preview of the redaction (not saved): a pasted sample result, or the arguments of a live test
 * call of a read-only tool. The draft locks are merged into a test call as they would be.
 */
export const previewMcpToolRedactionSchema = z
  .strictObject({
    redaction: toolRedactionSchema,
    locks: mcpToolPolicySchema.shape.locks,
    sample: z.string().max(L.sampleMax, MCP_TOOL_POLICY_COPY.sampleLong).optional(),
    args: z.string().max(L.argsMax, MCP_TOOL_POLICY_COPY.argsJson).optional(),
  })
  .superRefine((input, ctx) => {
    if ((input.sample ?? '').trim() === '' && input.args === undefined) {
      ctx.addIssue({
        code: 'custom',
        message: MCP_TOOL_POLICY_COPY.previewSource,
        path: ['sample'],
      });
    }
  });
export type PreviewMcpToolRedactionInput = z.input<typeof previewMcpToolRedactionSchema>;

/** What a preview shows side by side. The raw result is never stored. */
export interface McpRedactionPreview {
  raw: Record<string, unknown>;
  /** After the "Everyone" rules: what run steps, the ledger hash and the cache get. */
  everyone: Record<string, unknown>;
  /** After the "Agent only" rules too: what the model reads. */
  agent: Record<string, unknown>;
  redactions: { everyone: number; agent: number };
  /** True when the result came from a live call of the tool. */
  live: boolean;
}
