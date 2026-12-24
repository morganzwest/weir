/**
 * Key-based redaction of personal data and secrets in structured logs (CLAUDE.md golden rules 6 and 8).
 *
 * Matching is by object key, at any depth, after normalising the key: lower-cased with `-`, `_`,
 * `.` and spaces removed, so `guestName`, `guest_name` and `Guest-Name` all match `guestname`.
 * A key is redacted when its normalised form equals one of `keys` or ends with one of `suffixes`
 * (so `webhookSecret` and `stripeApiKey` are caught without listing every variant).
 *
 * Free text (log messages, error messages) is not scanned: never put personal data in them.
 */

export const REDACTED = '[redacted]';

/** Personal data and credential keys redacted by default. Extend with `[...DEFAULT_REDACT_KEYS, 'roomNumber']`. */
export const DEFAULT_REDACT_KEYS: readonly string[] = [
  // Personal data
  'email',
  'emailAddress',
  'phone',
  'phoneNumber',
  'mobile',
  'mobileNumber',
  'telephone',
  'name',
  'firstName',
  'lastName',
  'fullName',
  'givenName',
  'familyName',
  'surname',
  'guestName',
  'address',
  'streetAddress',
  'postcode',
  'zipCode',
  'dateOfBirth',
  'dob',
  // Credentials and secrets
  'password',
  'passwordHash',
  'passphrase',
  'token',
  'apiKey',
  'secret',
  'authorization',
  'proxyAuthorization',
  'cookie',
  'setCookie',
  'privateKey',
  'otp',
  'backupCodes',
];

/** Key endings that always indicate a secret (`accessToken`, `clientSecret`, `x-api-key`, ...). */
export const DEFAULT_REDACT_SUFFIXES: readonly string[] = [
  'token',
  'secret',
  'password',
  'apikey',
  'privatekey',
];

export type RedactOptions = {
  /** Keys to redact. Defaults to {@link DEFAULT_REDACT_KEYS}; pass a new list to replace it. */
  keys?: readonly string[];
  /** Key endings to redact. Defaults to {@link DEFAULT_REDACT_SUFFIXES}. */
  suffixes?: readonly string[];
  /** Replacement value. Defaults to {@link REDACTED}. */
  censor?: string;
  /** Nesting depth after which values are replaced with `[truncated]`. Defaults to 12. */
  maxDepth?: number;
};

export type Redactor = {
  /** True when values under this key are redacted. */
  isRedactedKey: (key: string) => boolean;
  /** Returns a deep copy of `value` with redacted keys censored. Never mutates the input. */
  redact: <T>(value: T) => T;
};

export const normaliseKey = (key: string): string => key.toLowerCase().replace(/[-_.\s]/g, '');

export function createRedactor(options: RedactOptions = {}): Redactor {
  const keys = new Set((options.keys ?? DEFAULT_REDACT_KEYS).map(normaliseKey));
  const suffixes = (options.suffixes ?? DEFAULT_REDACT_SUFFIXES).map(normaliseKey).filter(Boolean);
  const censor = options.censor ?? REDACTED;
  const maxDepth = options.maxDepth ?? 12;

  const isRedactedKey = (key: string): boolean => {
    const normalised = normaliseKey(key);
    return keys.has(normalised) || suffixes.some((suffix) => normalised.endsWith(suffix));
  };

  const visit = (value: unknown, depth: number, ancestors: WeakSet<object>): unknown => {
    if (value === null || typeof value !== 'object') return value;
    if (depth > maxDepth) return '[truncated]';
    if (ancestors.has(value)) return '[circular]';
    if (value instanceof Date || ArrayBuffer.isView(value) || value instanceof ArrayBuffer) {
      return value;
    }

    ancestors.add(value);
    try {
      if (Array.isArray(value)) return value.map((item) => visit(item, depth + 1, ancestors));

      const source = value instanceof Error ? errorToObject(value) : toPlain(value);
      if (source !== value && (source === null || typeof source !== 'object')) return source;

      const out: Record<string, unknown> = {};
      for (const [key, child] of Object.entries(source as Record<string, unknown>)) {
        out[key] = isRedactedKey(key) ? censor : visit(child, depth + 1, ancestors);
      }
      return out;
    } finally {
      ancestors.delete(value);
    }
  };

  return {
    isRedactedKey,
    redact: <T>(value: T): T => visit(value, 0, new WeakSet()) as T,
  };
}

/** Serialises an error the way pino does (type, message, stack, own fields, cause) so it can be redacted. */
function errorToObject(error: Error): Record<string, unknown> {
  const out: Record<string, unknown> = {
    type: error.constructor?.name || error.name,
    message: error.message,
    stack: error.stack,
  };
  for (const [key, value] of Object.entries(error)) out[key] = value;
  if (error.cause !== undefined) out.cause = error.cause;
  return out;
}

/** Honours `toJSON` (Map-like and class instances that define it) before walking an object. */
function toPlain(value: object): unknown {
  const toJSON = (value as { toJSON?: unknown }).toJSON;
  return typeof toJSON === 'function' ? toJSON.call(value) : value;
}

/** Redactor with the default key lists, shared by the logger and span attribute helpers. */
export const defaultRedactor: Redactor = createRedactor();
