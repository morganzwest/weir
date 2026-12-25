// The API reference's data: the HTTP API's own OpenAPI document (content/api/openapi.json, a
// snapshot of GET /v1/openapi.json that apps/api checks in a test, D-216), read into the shape the
// page renders. The API still carries the platform's working name in a few strings; the website
// shows the product name, so those are rewritten here and only here.

import openapi from '../../content/api/openapi.json';
import { slugify } from './text';

/** People run Weir on their own domain, so every example uses a stand-in for it. */
export const API_BASE = 'https://api.your-domain.example';

/** The working name in the API's strings becomes the product's (D-204, D-216). */
export function brand(text: string): string {
  return text
    .replaceAll('https://api.conduit.example', API_BASE)
    .replace(/conduit/gi, (m) => (m === 'CONDUIT' ? 'WEIR' : m[0] === 'C' ? 'Weir' : 'weir'));
}

interface Schema {
  type?: string | string[];
  enum?: unknown[];
  const?: unknown;
  format?: string;
  description?: string;
  properties?: Record<string, Schema>;
  required?: string[];
  items?: Schema;
  anyOf?: Schema[];
  oneOf?: Schema[];
  allOf?: Schema[];
  $ref?: string;
  default?: unknown;
  pattern?: string;
  minimum?: number;
  maximum?: number;
  maxLength?: number;
}

interface RawParameter {
  in: 'path' | 'query' | 'header' | 'cookie';
  name: string;
  required?: boolean;
  description?: string;
  schema?: Schema;
}

interface RawOperation {
  operationId: string;
  summary?: string;
  description?: string;
  tags?: string[];
  parameters?: RawParameter[];
  requestBody?: { content?: Record<string, { schema?: Schema }> };
  responses: Record<string, { description?: string; content?: Record<string, unknown> }>;
}

export interface Param {
  readonly name: string;
  readonly type: string;
  readonly required: boolean;
  readonly description: string;
  readonly children: readonly Param[];
}

export interface ApiOperation {
  readonly operationId: string;
  readonly anchor: string;
  readonly method: string;
  readonly path: string;
  readonly summary: string;
  readonly description: string;
  readonly tag: string;
  readonly pathParams: readonly Param[];
  readonly queryParams: readonly Param[];
  readonly headerParams: readonly Param[];
  readonly bodyParams: readonly Param[];
  readonly responses: readonly { status: string; description: string }[];
}

const doc = openapi as unknown as {
  info: { title: string; version: string; description?: string };
  tags?: { name: string; description?: string }[];
  paths: Record<string, Record<string, RawOperation>>;
  components?: { schemas?: Record<string, Schema> };
};

function resolve(schema: Schema | undefined): Schema {
  if (schema?.$ref) {
    const name = schema.$ref.split('/').at(-1) ?? '';
    return resolve(doc.components?.schemas?.[name]);
  }
  return schema ?? {};
}

const ID_PREFIX = /^\^([a-z]+_)\[/;

/** A schema's type as the reference shows it: string, "a" | "b", array of object, evt_… ID. */
export function typeLabel(input: Schema | undefined): string {
  const s = resolve(input);
  if (s.enum) return s.enum.map((v) => JSON.stringify(v)).join(' | ');
  if (s.const !== undefined) return JSON.stringify(s.const);
  const variants = s.anyOf ?? s.oneOf;
  if (variants) return [...new Set(variants.map(typeLabel))].join(' | ');
  if (s.allOf?.[0]) return typeLabel(s.allOf[0]);
  const type = Array.isArray(s.type) ? s.type.filter((t) => t !== 'null') : [s.type];
  const nullable = Array.isArray(s.type) && s.type.includes('null');
  const [first] = type;
  let label: string;
  if (first === 'array') label = `array of ${typeLabel(s.items)}`;
  else if (first === 'string' && s.pattern && ID_PREFIX.test(s.pattern)) {
    label = `${ID_PREFIX.exec(s.pattern)?.[1]}… ID`;
  } else if (first === 'string' && s.format === 'date-time') label = 'timestamp';
  else label = type.filter(Boolean).join(' | ') || 'any';
  return nullable ? `${label} | null` : label;
}

function describe(s: Schema): string {
  const r = resolve(s);
  const parts = [r.description ?? s.description ?? ''];
  if (r.default !== undefined && JSON.stringify(r.default) !== '{}') {
    parts.push(`Defaults to ${JSON.stringify(r.default)}.`);
  }
  if (r.minimum !== undefined && r.maximum !== undefined && r.maximum < 1e9) {
    parts.push(`From ${r.minimum} to ${r.maximum}.`);
  }
  return brand(parts.filter(Boolean).join(parts[0]?.endsWith('.') ? ' ' : '. '));
}

function objectParams(input: Schema | undefined, depth: number): Param[] {
  const s = resolve(input);
  const required = new Set(s.required ?? []);
  return Object.entries(s.properties ?? {}).map(([name, prop]) => {
    const r = resolve(prop);
    const nested = r.type === 'object' ? r : r.type === 'array' ? resolve(r.items) : null;
    return {
      name,
      type: typeLabel(prop),
      required: required.has(name),
      description: describe(prop),
      children: nested?.properties && depth < 2 ? objectParams(nested, depth + 1) : [],
    };
  });
}

function parameters(op: RawOperation, where: RawParameter['in']): Param[] {
  return (op.parameters ?? [])
    .filter((p) => p.in === where)
    .map((p) => ({
      name: where === 'header' ? headerName(p.name) : p.name,
      type: typeLabel(p.schema),
      required: p.required === true || where === 'path',
      description: brand(p.description ?? p.schema?.description ?? ''),
      children: [],
    }));
}

/** idempotency-key as Idempotency-Key, the way the headers are written in requests. */
function headerName(name: string): string {
  return brand(name)
    .split('-')
    .map((w) => (w ? w[0]?.toUpperCase() + w.slice(1) : w))
    .join('-');
}

const METHODS = ['get', 'post', 'put', 'patch', 'delete'];

let cached: ApiOperation[] | null = null;

/** Every operation, grouped by tag in the document's tag order. */
export function apiOperations(): ApiOperation[] {
  if (cached) return cached;
  const ops: ApiOperation[] = [];
  for (const [path, item] of Object.entries(doc.paths)) {
    for (const method of METHODS) {
      const op = item[method];
      if (!op) continue;
      const body = op.requestBody?.content?.['application/json']?.schema;
      ops.push({
        operationId: op.operationId,
        anchor: slugify(op.operationId.replace(/([a-z])([A-Z])/g, '$1-$2')),
        method: method.toUpperCase(),
        path,
        summary: brand(op.summary ?? op.operationId),
        description: brand(op.description ?? ''),
        tag: op.tags?.[0] ?? 'Other',
        pathParams: parameters(op, 'path'),
        queryParams: parameters(op, 'query'),
        headerParams: parameters(op, 'header'),
        bodyParams: body ? objectParams(body, 0) : [],
        responses: Object.entries(op.responses).map(([status, r]) => ({
          status,
          description: brand(r.description ?? ''),
        })),
      });
    }
  }
  const order = (doc.tags ?? []).map((t) => t.name);
  const rank = (tag: string) => (order.includes(tag) ? order.indexOf(tag) : order.length);
  cached = ops
    .map((op, i) => ({ op, i }))
    .sort((a, b) => rank(a.op.tag) - rank(b.op.tag) || a.i - b.i)
    .map((x) => x.op);
  return cached;
}

export function apiTags(): { name: string; description: string; operations: ApiOperation[] }[] {
  const ops = apiOperations();
  const names = [...new Set(ops.map((o) => o.tag))];
  return names.map((name) => ({
    name,
    description: brand(doc.tags?.find((t) => t.name === name)?.description ?? ''),
    operations: ops.filter((o) => o.tag === name),
  }));
}
