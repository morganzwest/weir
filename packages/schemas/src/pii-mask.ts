// PII masking for agent turns (SPEC FR-45, SEC-09, D-123, D-268). When the workspace policy has
// `redactPii` on, the values of the fields listed in `policy.piiFields` found anywhere in the
// triggering event's data are replaced by placeholders (`[guestName]`) in every text sent to the
// provider: the inbound message, the history, retrieved chunks, live records, tool results and
// the event details. A name is also masked by its parts (`[guestName.first]`, `[guestName.last]`)
// so "Maya" alone does not leak. Email addresses and phone numbers are masked by pattern when
// `email` or `phone` is listed. With `detect` (policy `piiDetect`, D-268), the local free-text
// detector (pii-detect.ts) also masks person names, postal addresses, UK postcodes, dates of
// birth, passport and ID numbers, card numbers and IBANs wherever they appear (`[person]`,
// `[address]`, `[card]`...); a value found once is masked the same way in every later text. The
// model's reply and tool arguments are unmasked inside the tenant.
//
// Pure: no clock, no randomness, no I/O. Kept in @weir/schemas (D-232) so the engine's turns and
// steps and the console's "How this sounds" preview (packages/core) share one masker.

import { detectPii, type PiiFinding } from './pii-detect';
import { AMBIGUOUS_NAMES, NAME_PARTICLES, NOT_NAME_WORDS, STOP_WORDS } from './pii-names';

export interface PiiMasker {
  /** Replaces every known value with its placeholder. */
  mask(text: string): string;
  /** Puts the values back into text the model wrote. */
  unmask(text: string): string;
  /** Unmasks every string inside a JSON value (tool arguments). */
  unmaskValue(value: unknown): unknown;
  /** Distinct values that were masked at least once so far. */
  readonly maskedCount: number;
  /**
   * Listed fields holding a full name, as placeholders: the whole name and its first and last
   * parts. The prompt names them, because the model cannot tell `[guestName]` is a full name.
   */
  readonly names: readonly MaskedName[];
}

export interface MaskedName {
  full: string;
  first: string;
  last: string;
}

interface Replacement {
  placeholder: string;
  value: string;
  pattern: RegExp;
}

const MIN_VALUE_CHARS = 2;
/** Listed field values read from the event data. */
const MAX_VALUES = 200;
/**
 * Placeholders of one turn above which detected values are left as they are (D-268). Fields,
 * their parts and email and phone patterns are always masked, as before the detector.
 */
const MAX_PLACEHOLDERS = 1000;
/** D-268: how much of the event data is read for personal data before the first text. */
const DATA_SCAN_CHARS = 20_000;

// A whole run of the characters an email starts with, then the rest of the email if there is one.
// The run is read once either way, so the work grows in proportion to the length of the text.
const EMAIL = /[\p{L}\p{N}._%+-]+(@[\p{L}\p{N}.-]+\.[\p{L}]{2,})?/gu;
// Seven or more digits with optional +, spaces, dots, dashes and brackets between them.
const PHONE = /(?<![\p{L}\p{N}])\+?\d[\d\s().-]{5,}\d(?![\p{L}\p{N}])/gu;

/**
 * Booking, reservation and order references are not personal data, and agents must see them to
 * look a booking up. Two shapes that the phone pattern would otherwise take are left as they are:
 * a reference that starts with a date (`20270115-00042`: eight digits that read as a date, then a
 * separator and more digits) and any number written straight after a reference label ("Booking
 * ref: 4471 0093", "Reservation #2207-114").
 */
const DATED_REFERENCE = /^(?:19|20)\d{2}(?:0[1-9]|1[0-2])(?:0[1-9]|[12]\d|3[01])[-/.]\d+/u;
const REFERENCE_LABEL =
  /(?:booking|reservation|confirmation|order|invoice|folio|ref|reference)(?:\s+(?:ref|reference|no|number|id|code))?\.?\s*(?:[:#]|no\.?|number)?\s*$/iu;

/** True when a phone-shaped match is a booking or other reference (see above). */
function isReferenceNotPhone(match: string, before: string): boolean {
  if (DATED_REFERENCE.test(match.replace(/^\+/u, ''))) return true;
  return REFERENCE_LABEL.test(before.slice(-40));
}

const escapeRegExp = (text: string) => text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

/** Matches `value` as a whole word, case-insensitively. */
const wordPattern = (value: string) =>
  new RegExp(`(?<![\\p{L}\\p{N}_])${escapeRegExp(value)}(?![\\p{L}\\p{N}_])`, 'giu');

/** Field name to placeholder key: `guest.email` stays readable, odd characters are dropped. */
const keyOf = (field: string) => field.replace(/[^\p{L}\p{N}._-]/gu, '').slice(0, 60) || 'pii';

/** Every string or number found under a listed key, at any depth (arrays included). */
function collect(
  value: unknown,
  fields: ReadonlySet<string>,
  out: Map<string, string>,
  depth = 0,
): void {
  if (depth > 8 || value === null || typeof value !== 'object') return;
  const entries = Array.isArray(value) ? value.map((v) => ['', v] as const) : Object.entries(value);
  for (const [key, child] of entries) {
    if (key && fields.has(key) && (typeof child === 'string' || typeof child === 'number')) {
      const text = String(child).trim();
      if (text.length >= MIN_VALUE_CHARS && !out.has(text) && out.size < MAX_VALUES) {
        out.set(text, keyOf(key));
      }
    } else {
      collect(child, fields, out, depth + 1);
    }
  }
}

/** Every string in `value` (depth-first, at most `max` characters in all). */
function strings(value: unknown, out: string[], budget = { left: DATA_SCAN_CHARS }, depth = 0) {
  if (budget.left <= 0 || depth > 8) return;
  if (typeof value === 'string') {
    const text = value.slice(0, budget.left);
    budget.left -= text.length;
    out.push(text);
    return;
  }
  if (value === null || typeof value !== 'object') return;
  for (const child of Array.isArray(value) ? value : Object.values(value)) {
    strings(child, out, budget, depth + 1);
  }
}

/** A detected name part that is safe to mask on its own everywhere (not "Will", not "van"). */
const maskablePart = (part: string) => {
  const lower = part.toLowerCase();
  return (
    part.length >= 3 &&
    /\p{L}/u.test(part) &&
    !AMBIGUOUS_NAMES.has(lower) &&
    !NOT_NAME_WORDS.has(lower) &&
    !STOP_WORDS.has(lower) &&
    !NAME_PARTICLES.has(lower)
  );
};

/**
 * A masker for one turn. `fields` are `policy.piiFields`; `data` is the triggering event's data.
 * With `enabled` false (policy `redactPii` off) it changes nothing. `detect` (policy `piiDetect`)
 * also masks what the free-text detector finds (D-268).
 */
export function createPiiMasker(options: {
  enabled: boolean;
  fields: readonly string[];
  data: unknown;
  detect?: boolean;
}): PiiMasker {
  const replacements: Replacement[] = [];
  const masked = new Set<string>();
  const fields = new Set(options.fields);
  const byPlaceholder = new Map<string, string>();
  /** Placeholders by value, and by lower-case value for those masked everywhere. */
  const byValue = new Map<string, string>();
  const byLowerValue = new Map<string, string>();
  const used = new Map<string, number>();
  const detect = options.enabled && options.detect === true;
  const names: MaskedName[] = [];

  /** The next placeholder for `key`, shared by field, pattern and detected values. */
  const nextPlaceholder = (key: string) => {
    const n = (used.get(key) ?? 0) + 1;
    used.set(key, n);
    return `[${key}${n > 1 ? `#${n}` : ''}]`;
  };
  const existing = (value: string) => byLowerValue.get(value.toLowerCase()) ?? byValue.get(value);
  /**
   * Registers `value` under `key`; `everywhere` also masks it in every later text. `detected`
   * values are dropped once the turn has `MAX_PLACEHOLDERS`; nothing else is.
   */
  const add = (key: string, value: string, everywhere = true, detected = false): string | null => {
    if (value.length < MIN_VALUE_CHARS) return null;
    const known = existing(value);
    if (known) return known;
    if (detected && byPlaceholder.size >= MAX_PLACEHOLDERS) return null;
    const placeholder = nextPlaceholder(key);
    byPlaceholder.set(placeholder, value);
    byValue.set(value, placeholder);
    if (everywhere) {
      byLowerValue.set(value.toLowerCase(), placeholder);
      replacements.push({ placeholder, value, pattern: wordPattern(value) });
      // Longest first, so a value containing another is replaced whole.
      replacements.sort((a, b) => b.value.length - a.value.length);
    }
    return placeholder;
  };

  if (options.enabled) {
    const found = new Map<string, string>();
    collect(options.data, fields, found);
    for (const [value, key] of found) add(key, value);
    // Name parts, after the whole values so "Maya Lindqvist" is replaced before "Maya".
    for (const [value, key] of found) {
      const parts = value.split(/\s+/).filter((p) => p.length >= 3 && /\p{L}/u.test(p));
      if (parts.length < 2 || value.includes('@')) continue;
      const full = existing(value);
      const first = add(`${key}.first`, parts[0] as string);
      const last = add(`${key}.last`, parts[parts.length - 1] as string);
      if (full && first && last) names.push({ full, first, last });
    }
  }

  const patternFields = options.enabled
    ? { email: fields.has('email'), phone: fields.has('phone') }
    : { email: false, phone: false };

  const maskMatch = (kind: 'email' | 'phone', match: string): string => {
    const placeholder = add(kind, match, false);
    if (!placeholder) return match;
    masked.add(placeholder);
    return placeholder;
  };
  const maskEmails = (text: string) =>
    text.replace(EMAIL, (match: string, domain: string | undefined) =>
      domain === undefined ? match : maskMatch('email', match),
    );
  const maskPhones = (text: string) =>
    text.replace(PHONE, (match: string, offset: number) =>
      isReferenceNotPhone(match, text.slice(0, offset)) ? match : maskMatch('phone', match),
    );

  /** A detected value's placeholder; a person's name parts are masked from now on too. */
  const register = (finding: PiiFinding): string | null => {
    const { kind, value } = finding;
    const words = value.split(/\s+/);
    const single = words.length === 1;
    // A lone "Will" or "May" is masked here only, never as a word everywhere.
    const placeholder = add(kind, value, kind !== 'person' || !single || maskablePart(value), true);
    if (kind === 'person' && !single && placeholder) {
      const first = words[0] as string;
      const last = words[words.length - 1] as string;
      if (maskablePart(first)) add(`${kind}.first`, first, true, true);
      if (maskablePart(last)) add(`${kind}.last`, last, true, true);
    }
    return placeholder;
  };

  const maskDetected = (text: string, count: boolean): string => {
    // Registered in text order: "Sarah Okonkwo" before a later "Sarah".
    let out = '';
    let from = 0;
    for (const finding of detectPii(text)) {
      const placeholder = register(finding);
      if (!placeholder) continue;
      if (count) masked.add(placeholder);
      out += `${text.slice(from, finding.start)}${placeholder}`;
      from = finding.end;
    }
    return out + text.slice(from);
  };

  const mask = (text: string): string => {
    let out = text;
    for (const r of replacements) {
      // A value longer than the text cannot be in it.
      if (r.value.length > out.length) continue;
      out = out.replace(r.pattern, () => {
        masked.add(r.placeholder);
        return r.placeholder;
      });
    }
    if (patternFields.email) out = maskEmails(out);
    // Before phones, so a card number is masked as a card.
    if (detect) out = maskDetected(out, true);
    if (patternFields.phone) out = maskPhones(out);
    return out;
  };

  // D-268: what the detector finds in the event data (the guest's message among it) is known
  // before the first text is masked, so chunks and details masked earlier use the same values.
  if (detect) {
    const texts: string[] = [];
    strings(options.data, texts);
    for (const text of texts) maskDetected(text, false);
  }

  const unmask = (text: string): string => {
    let out = text;
    // Longer placeholders first, so `[guestName.first]` is not read as `[guestName]`.
    for (const [placeholder, value] of [...byPlaceholder.entries()].sort(
      (a, b) => b[0].length - a[0].length,
    )) {
      out = out.split(placeholder).join(value);
    }
    return out;
  };

  const unmaskValue = (value: unknown): unknown => {
    if (typeof value === 'string') return unmask(value);
    if (Array.isArray(value)) return value.map(unmaskValue);
    if (value !== null && typeof value === 'object') {
      return Object.fromEntries(Object.entries(value).map(([k, v]) => [k, unmaskValue(v)]));
    }
    return value;
  };

  return {
    mask,
    unmask,
    unmaskValue,
    get maskedCount() {
      return masked.size;
    },
    names,
  };
}
