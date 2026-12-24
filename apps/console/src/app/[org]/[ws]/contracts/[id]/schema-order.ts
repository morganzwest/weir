// Display order for a contract's JSON Schema (D-190): the stored key order is whatever the
// builder wrote ('type', 'title', '$schema', …), which is hard to read. The Schema and MCP and
// API tabs show (and copy) it with the usual keys first, recursively. Display only: the stored
// schema and its hash are untouched.

const ORDER = [
  '$schema',
  '$id',
  'title',
  'description',
  'type',
  'format',
  'enum',
  'const',
  'minimum',
  'maximum',
  'minLength',
  'maxLength',
  'pattern',
  'items',
  'properties',
  'required',
  'additionalProperties',
] as const;

const rank = new Map<string, number>(ORDER.map((key, i) => [key, i]));

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/** The schema with its keys in a stable, readable order; unknown keys keep their stored order. */
export function readableSchema<T>(schema: T): T {
  if (!isRecord(schema)) return schema;
  const keys = Object.keys(schema);
  const sorted = [...keys].sort((a, b) => {
    const ra = rank.get(a) ?? ORDER.length;
    const rb = rank.get(b) ?? ORDER.length;
    return ra !== rb ? ra - rb : keys.indexOf(a) - keys.indexOf(b);
  });
  const out: Record<string, unknown> = {};
  for (const key of sorted) {
    const value = schema[key];
    if (key === 'properties' && isRecord(value)) {
      // Property names keep their order; each property's schema is ordered too.
      out[key] = Object.fromEntries(
        Object.entries(value).map(([name, sub]) => [name, readableSchema(sub)]),
      );
    } else if (key === 'items' || key === 'additionalProperties') {
      out[key] = readableSchema(value);
    } else {
      out[key] = value;
    }
  }
  return out as T;
}
