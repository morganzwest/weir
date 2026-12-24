// RFC 8785 JSON Canonicalization Scheme (JCS), used for `payload_hash` (SPEC §6.5) and flow
// `definition_hash`. Strict: anything that is not I-JSON (RFC 7493) is rejected rather than
// coerced, so the hash always describes exactly the JSON the database stores.
//
// RFC 8785 serialises primitives the way ECMAScript's JSON.stringify does (§3.2.2.2 strings,
// §3.2.2.3 numbers), so this implementation delegates primitives to JSON.stringify and only owns
// structure, property order (UTF-16 code units, §3.2.3) and validation.

/** A JSON value as JCS accepts it. */
export type JsonValue = null | boolean | number | string | JsonValue[] | JsonObject;
export type JsonObject = { [key: string]: JsonValue };

/** The value cannot be canonicalised (not I-JSON). The message names the path, never the value. */
export class CanonicalizeError extends TypeError {
  readonly code = 'canonicalize';
  readonly path: string;

  constructor(path: string, problem: string) {
    super(`Cannot canonicalise ${path}: ${problem}.`);
    this.name = 'CanonicalizeError';
    this.path = path;
  }
}

/** True when the string has a UTF-16 surrogate without its partner (not valid Unicode). */
const LONE_SURROGATE = /\p{Surrogate}/u;

function serialiseString(value: string, path: string): string {
  if (LONE_SURROGATE.test(value)) {
    throw new CanonicalizeError(path, 'string contains a lone UTF-16 surrogate');
  }
  return JSON.stringify(value);
}

function isPlainObject(value: object): boolean {
  const proto: unknown = Object.getPrototypeOf(value);
  return proto === Object.prototype || proto === null;
}

function childPath(path: string, key: string): string {
  return /^[A-Za-z_$][\w$]*$/.test(key) ? `${path}.${key}` : `${path}[${JSON.stringify(key)}]`;
}

function serialise(value: unknown, path: string, ancestors: Set<object>): string {
  switch (typeof value) {
    case 'string':
      return serialiseString(value, path);
    case 'boolean':
      return value ? 'true' : 'false';
    case 'number':
      if (!Number.isFinite(value)) {
        throw new CanonicalizeError(path, 'number is not finite');
      }
      // ECMAScript Number serialisation is exactly RFC 8785 §3.2.2.3 (and turns -0 into 0).
      return JSON.stringify(value);
    case 'object':
      break;
    default:
      throw new CanonicalizeError(path, `${typeof value} is not a JSON value`);
  }
  if (value === null) {
    return 'null';
  }
  if (ancestors.has(value)) {
    throw new CanonicalizeError(path, 'structure is cyclic');
  }
  ancestors.add(value);
  try {
    if (Array.isArray(value)) {
      // Index loop, not map(): map() skips holes, which would emit `[1,,3]` for a sparse array.
      const items: string[] = [];
      for (let index = 0; index < value.length; index += 1) {
        const item: unknown = value[index];
        if (item === undefined) {
          throw new CanonicalizeError(`${path}[${index}]`, 'undefined is not a JSON value');
        }
        items.push(serialise(item, `${path}[${index}]`, ancestors));
      }
      return `[${items.join(',')}]`;
    }
    if (!isPlainObject(value)) {
      throw new CanonicalizeError(path, 'only plain objects and arrays are JSON values');
    }
    const record = value as Record<string, unknown>;
    // Default sort compares UTF-16 code units, which is what RFC 8785 §3.2.3 requires.
    const keys = Object.keys(record)
      .filter((key) => record[key] !== undefined)
      .sort();
    const members = keys.map((key) => {
      const memberPath = childPath(path, key);
      return `${serialiseString(key, memberPath)}:${serialise(record[key], memberPath, ancestors)}`;
    });
    return `{${members.join(',')}}`;
  } finally {
    ancestors.delete(value);
  }
}

/**
 * Canonical JSON text of `value` per RFC 8785. Object members whose value is `undefined` are
 * omitted (as JSON.stringify does); every other non-JSON value (non-finite numbers, bigint,
 * functions, class instances such as Date, lone surrogates, cycles) throws CanonicalizeError.
 */
export function canonicalize(value: unknown): string {
  return serialise(value, '$', new Set());
}
