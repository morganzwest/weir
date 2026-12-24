// Contract payload validation (SPEC FR-22 #2, D-20, D-115): JSON Schema draft 2020-12 compiled by
// Ajv into a bounded cache keyed by the version's `schema_hash`. Equal schemas share one compiled
// validator whichever tenant they belong to, because the key is the hash of the schema itself.
// Messages name fields only, never values (golden rule 8).

import { canonicalize, sha256Hex } from '@weir/ledger';
import type { FieldIssue } from '@weir/schemas';
import Ajv2020, { type ErrorObject, type ValidateFunction } from 'ajv/dist/2020.js';
import addFormats from 'ajv-formats';

/** Most compiled validators kept in memory (D-115). */
export const CONTRACT_VALIDATOR_CACHE_SIZE = 500;

const FIELD_NAME = /^[A-Za-z_][A-Za-z0-9_]{0,63}$/;

function newAjv(): Ajv2020 {
  const ajv = new Ajv2020({ strict: true, allErrors: true, allowUnionTypes: false });
  addFormats(ajv, ['date', 'date-time', 'email']);
  return ajv;
}

interface Entry {
  validate: ValidateFunction;
  schema: object;
}

const ajv = newAjv();
const cache = new Map<string, Entry>();

/** Thrown when a stored schema does not hash to its stored `schema_hash` (a broken invariant). */
export class ContractSchemaIntegrityError extends Error {
  constructor() {
    super('The contract schema does not match its hash.');
    this.name = 'ContractSchemaIntegrityError';
  }
}

/** sha256_hex(JCS(schema)): the `schema_hash` of a contract version (D-115). */
export function contractSchemaHash(schema: unknown): string {
  return sha256Hex(canonicalize(schema));
}

/**
 * The compiled validator for a schema, from the cache when this hash was compiled before. The
 * first compile of a hash checks that the schema really hashes to it. Throws when Ajv refuses the
 * schema (strict mode), which the contracts service relies on before it stores a version.
 */
export function contractValidator(schemaHash: string, schema: object): ValidateFunction {
  const hit = cache.get(schemaHash);
  if (hit) {
    // Least recently used goes first: move the hit to the end.
    cache.delete(schemaHash);
    cache.set(schemaHash, hit);
    return hit.validate;
  }
  if (contractSchemaHash(schema) !== schemaHash) throw new ContractSchemaIntegrityError();
  const validate = ajv.compile(schema);
  cache.set(schemaHash, { validate, schema });
  while (cache.size > CONTRACT_VALIDATOR_CACHE_SIZE) {
    const oldest = cache.keys().next().value;
    if (oldest === undefined) break;
    const evicted = cache.get(oldest);
    cache.delete(oldest);
    // Ajv keeps its own reference to every compiled schema object; drop it too.
    if (evicted) ajv.removeSchema(evicted.schema);
  }
  return validate;
}

/** Number of compiled validators held (tests and metrics). */
export function contractValidatorCacheSize(): number {
  return cache.size;
}

/** Empties the cache (tests only). */
export function clearContractValidators(): void {
  for (const entry of cache.values()) ajv.removeSchema(entry.schema);
  cache.clear();
}

/**
 * The field a JSON pointer names, nested fields included (D-221): `/guest/name` is `guest.name` and
 * `/rooms/0/beds` is `rooms[0].beds`. Ajv only reports pointers into properties the schema names,
 * so every key is a field name; anything else is left out rather than repeated.
 */
function fieldOf(instancePath: string): string {
  let path = '';
  for (const raw of instancePath.split('/').slice(1)) {
    const key = raw.replaceAll('~1', '/').replaceAll('~0', '~');
    if (/^\d+$/.test(key)) path += `[${key}]`;
    else if (FIELD_NAME.test(key)) path += path ? `.${key}` : key;
    else path += path ? '.?' : '?';
  }
  return path;
}

const within = (parent: string, name: string) => (parent ? `${parent}.${name}` : name);

/** "a list" and "an object" for D-221's types; JSON Schema's own name otherwise. */
const TYPE_NOUNS: Record<string, string> = { array: 'a list', object: 'an object' };

const FORMAT_MESSAGES: Record<string, (field: string) => string> = {
  date: (field) => `${field} must be a date (YYYY-MM-DD)`,
  'date-time': (field) => `${field} must be a date and time`,
  email: (field) => `${field} must be an email address`,
};

function messageFor(error: ErrorObject): FieldIssue {
  const field = fieldOf(error.instancePath);
  const params = error.params as Record<string, unknown>;
  switch (error.keyword) {
    case 'required': {
      const missing = within(field, String(params.missingProperty ?? ''));
      return { path: missing, message: `${missing} is required` };
    }
    case 'minLength':
      return { path: field, message: `${field} is required` };
    case 'type': {
      const type = String(params.type ?? '');
      if (!field) return { path: '', message: 'Payload must be a JSON object' };
      if (type === 'boolean') return { path: field, message: `${field} must be true or false` };
      return { path: field, message: `${field} must be ${TYPE_NOUNS[type] ?? `a ${type}`}` };
    }
    case 'enum': {
      const allowed = Array.isArray(params.allowedValues) ? params.allowedValues : [];
      return { path: field, message: `${field} must be one of ${allowed.map(String).join(', ')}` };
    }
    case 'format': {
      const format = String(params.format ?? '');
      const message = FORMAT_MESSAGES[format];
      return { path: field, message: message ? message(field) : `${field} is not valid` };
    }
    case 'pattern':
      // The only pattern a contract schema has is D-20's time.
      return { path: field, message: `${field} must be HH:MM` };
    case 'additionalProperties': {
      const extra = String(params.additionalProperty ?? '');
      // An unknown key is caller text: name it only when it looks like a field name.
      if (!FIELD_NAME.test(extra)) {
        return field
          ? { path: field, message: `${field} has a field that is not part of this contract` }
          : { path: '', message: 'A field is not part of this contract' };
      }
      const path = within(field, extra);
      return { path, message: `${path} is not a field of this contract` };
    }
    default:
      return { path: field, message: field ? `${field} is not valid` : 'The payload is not valid' };
  }
}

export type ContractValidation = { ok: true } | { ok: false; issues: FieldIssue[] };

/** Validates a payload against a contract version's schema (FR-22 #2). */
export function validateContractData(
  schemaHash: string,
  schema: object,
  data: unknown,
): ContractValidation {
  const validate = contractValidator(schemaHash, schema);
  if (validate(data)) return { ok: true };
  const seen = new Set<string>();
  const issues: FieldIssue[] = [];
  for (const error of validate.errors ?? []) {
    const issue = messageFor(error);
    if (seen.has(issue.message)) continue;
    seen.add(issue.message);
    issues.push(issue);
  }
  // Report in the contract's field order (the order of the form and the docs), nested fields with
  // the field that holds them; unknown fields last.
  const properties = (schema as { properties?: Record<string, unknown> }).properties ?? {};
  const order = new Map(Object.keys(properties).map((name, index) => [name, index]));
  const rank = (issue: FieldIssue) => order.get(issue.path.split(/[.[]/)[0] ?? '') ?? order.size;
  issues.sort((a, b) => rank(a) - rank(b));
  return { ok: false, issues };
}
