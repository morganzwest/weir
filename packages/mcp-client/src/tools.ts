// From MCP tools to connector contracts (T7.10, golden rule 5): the contract name, the risk tier
// from the tool's annotations, the contract fields from its input schema (lists and objects since
// D-221), and the tool result as a step output or an agent's tool result.

import {
  CONTRACT_LIMITS,
  type ContractField,
  type ContractFieldFormat,
  type ContractFieldItem,
  type ContractRisk,
} from '@weir/schemas';
import type { McpCallResult, McpToolAnnotations } from './client';
import { McpError } from './errors';

/**
 * Risk from the tool annotations: read-only is low, destructive is high, anything else medium.
 * Annotations are hints from the server, so an admin can override the tier.
 */
export function riskFromAnnotations(annotations: McpToolAnnotations | undefined): ContractRisk {
  if (annotations?.readOnlyHint === true) return 'low';
  if (annotations?.destructiveHint === true) return 'high';
  return 'medium';
}

/** A tool's calls can be repeated safely: it reads only, or says repeats have no extra effect. */
export const isRepeatSafe = (annotations: McpToolAnnotations | undefined): boolean =>
  annotations?.readOnlyHint === true || annotations?.idempotentHint === true;

/** Connection prefixes name the contracts of a connection, for example `pms`. */
export const CONNECTION_PREFIX_PATTERN = /^[a-z][a-z0-9_]{1,30}$/;

/** `getAvailability` or `get-availability` as `get_availability` (event name segment rules). */
export function toolSegment(toolName: string): string {
  const snake = toolName
    .replace(/([a-z0-9])([A-Z])/g, '$1_$2')
    .toLowerCase()
    .replace(/[^a-z0-9_]+/g, '_')
    .replace(/_+/g, '_')
    .replace(/^_|_$/g, '');
  return (snake || 'tool').slice(0, 120);
}

/** The connector contract's name: `<prefix>.<tool>`, for example `pms.get_availability`. */
export const connectorContractName = (prefix: string, toolName: string): string =>
  `${prefix}.${toolSegment(toolName)}`;

export const TOOL_SCHEMA_COPY = {
  notObject: "The tool's input schema is not an object, so it can't be a contract.",
  noArguments:
    'The tool takes no arguments. Contracts need at least one field, so it cannot be enabled yet.',
  tooMany: 'The tool takes more than 50 arguments, which is more than a contract can have.',
  unsupported: (name: string) =>
    `The argument ${name.slice(0, 64)} can take several kinds of value, which contract fields cannot describe yet.`,
  badName: (name: string) => `The argument name ${name.slice(0, 64)} is not a valid field name.`,
} as const;

const FIELD_NAME = /^[A-Za-z_][A-Za-z0-9_]{0,63}$/;
const RESERVED = new Set(['__proto__', 'constructor', 'prototype']);
const FORMATS: Readonly<Record<string, ContractFieldFormat>> = {
  date: 'date',
  time: 'time',
  'date-time': 'date-time',
  email: 'email',
};
/** D-221 limits (CONTRACT_LIMITS): deeper or larger shapes become "any value" lists and objects. */
const NESTING_MAX = CONTRACT_LIMITS.nestingMax;
const NESTED_FIELDS_MAX = CONTRACT_LIMITS.nestedFieldsMax;
const TOTAL_FIELDS_MAX = CONTRACT_LIMITS.totalFieldsMax;
const REF_HOPS_MAX = 16;

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === 'object' && value !== null && !Array.isArray(value);

/**
 * Resolves the shapes tool schemas use around a plain one: a local `$ref` (`#/$defs/Room`, what
 * Pydantic and zod-to-json-schema emit for shared models) and an optional value written as
 * `anyOf: [<schema>, { type: 'null' }]`. The property's own description wins. Anything else
 * (unions of real types) is returned as is and is not describable.
 */
function resolve(root: Record<string, unknown>, schema: unknown): Record<string, unknown> {
  let current: Record<string, unknown> = isRecord(schema) ? schema : {};
  const description = current.description;
  for (let hop = 0; hop < REF_HOPS_MAX; hop += 1) {
    const ref = current.$ref;
    if (typeof ref === 'string') {
      const match = /^#\/(\$defs|definitions)\/([^/]+)$/.exec(ref);
      const defs = match ? root[match[1] as string] : undefined;
      const target = isRecord(defs) ? defs[decodeURIComponent(match?.[2] ?? '')] : undefined;
      if (!isRecord(target)) return {};
      const { $ref: _ref, ...rest } = current;
      current = { ...target, ...rest };
      continue;
    }
    const union = Array.isArray(current.anyOf)
      ? current.anyOf
      : Array.isArray(current.oneOf)
        ? current.oneOf
        : null;
    if (union) {
      const real = union.filter((option) => !(isRecord(option) && option.type === 'null'));
      if (real.length !== 1 || !isRecord(real[0])) return current;
      const { anyOf: _a, oneOf: _o, ...rest } = current;
      current = { ...rest, ...real[0] };
      continue;
    }
    break;
  }
  return typeof description === 'string' ? { ...current, description } : current;
}

/** The JSON type of a property (`["string","null"]` counts as string). */
function typeOf(schema: Record<string, unknown>): string | undefined {
  const { type } = schema;
  if (typeof type === 'string') return type;
  if (Array.isArray(type)) {
    const real = type.filter((t) => typeof t === 'string' && t !== 'null');
    return real.length === 1 ? real[0] : undefined;
  }
  if (Array.isArray(schema.enum) && schema.enum.every((v) => typeof v === 'string')) {
    return 'string';
  }
  if (isRecord(schema.properties)) return 'object';
  if (schema.items !== undefined) return 'array';
  return undefined;
}

export type FieldsFromSchema =
  | { ok: true; fields: ContractField[] }
  | { ok: false; problem: string };

type Shape = Pick<ContractField, 'type' | 'options' | 'format' | 'items' | 'fields'>;

interface Walk {
  root: Record<string, unknown>;
  /** Fields made so far at every level (TOTAL_FIELDS_MAX). */
  total: number;
}

/** A string, choice, number or yes/no shape, or null for anything else. */
function scalarShape(type: string | undefined, property: Record<string, unknown>): Shape | null {
  if (type === 'string') {
    const options = Array.isArray(property.enum)
      ? [...new Set(property.enum.filter((v): v is string => typeof v === 'string'))]
      : [];
    if (options.length > 0 && options.length <= 50 && options.every((o) => o.length <= 100)) {
      return { type: 'enum', options: options.map((o) => o.trim() || o) };
    }
    const format = typeof property.format === 'string' ? FORMATS[property.format] : undefined;
    return { type: 'string', ...(format ? { format } : {}) };
  }
  if (type === 'number' || type === 'integer') return { type: 'number' };
  if (type === 'boolean') return { type: 'boolean' };
  return null;
}

/**
 * An object's fields from its `properties`, or undefined (any keys) when it has none, is too deep
 * or too large, or has a property that cannot be described: Weir then checks less than the tool
 * does, never more, and the MCP server still validates the call.
 */
function objectFields(
  walk: Walk,
  schema: Record<string, unknown>,
  level: number,
): ContractField[] | undefined {
  const properties = isRecord(schema.properties) ? Object.entries(schema.properties) : [];
  if (properties.length === 0 || properties.length > NESTED_FIELDS_MAX) return undefined;
  if (level > NESTING_MAX || walk.total + properties.length > TOTAL_FIELDS_MAX) return undefined;
  const required = requiredOf(schema);
  const start = walk.total;
  walk.total += properties.length;
  const fields: ContractField[] = [];
  for (const [name, raw] of properties) {
    const field = fieldOf(walk, name, raw, required.has(name), level);
    if (!field.ok) {
      walk.total = start;
      return undefined;
    }
    fields.push(field.field);
  }
  return fields;
}

/** A value's shape at `level` (0 for top-level arguments), or null when it can't be described. */
function shapeOf(walk: Walk, raw: unknown, level: number): Shape | null {
  const property = resolve(walk.root, raw);
  const type = typeOf(property);
  const scalar = scalarShape(type, property);
  if (scalar) return scalar;
  if (type === 'object') {
    const fields = objectFields(walk, property, level + 1);
    return { type: 'object', ...(fields ? { fields } : {}) };
  }
  if (type === 'array') {
    const items = itemOf(walk, property.items, level);
    return { type: 'list', ...(items ? { items } : {}) };
  }
  return null;
}

/** What a list holds; undefined (any values) for lists of lists and undescribable items. */
function itemOf(walk: Walk, raw: unknown, level: number): ContractFieldItem | undefined {
  if (!isRecord(raw)) return undefined;
  const shape = shapeOf(walk, raw, level);
  if (!shape || shape.type === 'list') return undefined;
  return shape as ContractFieldItem;
}

function requiredOf(schema: Record<string, unknown>): Set<string> {
  return new Set(
    Array.isArray(schema.required)
      ? schema.required.filter((r): r is string => typeof r === 'string')
      : [],
  );
}

function fieldOf(
  walk: Walk,
  name: string,
  raw: unknown,
  required: boolean,
  level: number,
): { ok: true; field: ContractField } | { ok: false; problem: string } {
  if (!FIELD_NAME.test(name) || RESERVED.has(name)) {
    return { ok: false, problem: TOOL_SCHEMA_COPY.badName(name) };
  }
  const property = resolve(walk.root, raw);
  const shape = shapeOf(walk, property, level);
  if (!shape) return { ok: false, problem: TOOL_SCHEMA_COPY.unsupported(name) };
  const description =
    typeof property.description === 'string' ? property.description.trim().slice(0, 300) : '';
  return { ok: true, field: { name, required, description, ...shape } };
}

/**
 * Contract fields for a tool's input schema: one field per top-level property, in schema order.
 * Strings keep their format and enum, numbers and integers become numbers, booleans stay, arrays
 * become lists and objects keep their own fields (D-221). Local `$ref`s and optional values
 * (`anyOf` with `null`) are resolved. A top-level argument that can take several kinds of value
 * still cannot be a contract field, so such a tool cannot be enabled.
 */
export function contractFieldsFromInputSchema(schema: unknown): FieldsFromSchema {
  if (!isRecord(schema) || (schema.type !== undefined && schema.type !== 'object')) {
    return { ok: false, problem: TOOL_SCHEMA_COPY.notObject };
  }
  const properties = isRecord(schema.properties) ? schema.properties : {};
  const required = requiredOf(schema);
  const entries = Object.entries(properties);
  if (entries.length === 0) return { ok: false, problem: TOOL_SCHEMA_COPY.noArguments };
  if (entries.length > 50) return { ok: false, problem: TOOL_SCHEMA_COPY.tooMany };
  const walk: Walk = { root: schema, total: entries.length };
  const fields: ContractField[] = [];
  for (const [name, raw] of entries) {
    const field = fieldOf(walk, name, raw, required.has(name), 0);
    if (!field.ok) return field;
    fields.push(field.field);
  }
  return { ok: true, fields };
}

/** Largest tool result Weir keeps as a step output or shows the model (UTF-8 JSON). */
export const MAX_TOOL_RESULT_BYTES = 256 * 1024;

/**
 * The tool result as a JSON object: `structuredContent` when the server sent it (the tool's
 * output schema describes it), else the text content parsed as a JSON object, else `{ text }`.
 * Throws McpError `tool_error` for `isError` results (fixed copy: the server's words may contain
 * personal data) and `too_large` above the cap.
 */
export function normaliseToolResult(
  toolName: string,
  result: McpCallResult,
): Record<string, unknown> {
  if (result.isError) {
    throw new McpError('tool_error', `The ${toolName.slice(0, 128)} tool reported an error.`, {
      retryable: false,
      maybeApplied: true,
    });
  }
  let output: Record<string, unknown>;
  if (result.structuredContent) {
    output = result.structuredContent;
  } else {
    const text = result.content
      .filter(
        (c): c is { type: 'text'; text: string } =>
          isRecord(c) && c.type === 'text' && typeof c.text === 'string',
      )
      .map((c) => c.text)
      .join('\n');
    let parsed: unknown;
    try {
      parsed = text.trim() === '' ? undefined : JSON.parse(text);
    } catch {
      parsed = undefined;
    }
    output = isRecord(parsed) ? parsed : { text };
  }
  const bytes = Buffer.byteLength(JSON.stringify(output), 'utf8');
  if (bytes > MAX_TOOL_RESULT_BYTES) {
    throw new McpError(
      'too_large',
      `The ${toolName.slice(0, 128)} tool returned more than ${MAX_TOOL_RESULT_BYTES / 1024} KB.`,
      { retryable: false, maybeApplied: true },
    );
  }
  return output;
}
