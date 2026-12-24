// Response redaction for connector tools (D-223): applies a tool's redaction rules to a result,
// for one audience at a time. "Everyone" rules run inside ConnectorTools.call, so run step
// outputs, the ledger's result hash, the cache and the agent all get the redacted result; "Agent
// only" rules run on top of that, where the agent turn builds the text the model reads.
//
// Order: the allow-list first (only the listed paths survive), then field rules in their order,
// then pattern rules on every string that is left. Each changed value or match counts as one
// redaction. Hashes are keyed per workspace (HMAC-SHA-256), so a value can be matched across
// results but not read; the key is passed in as a hasher.
//
// Pure and deterministic: no clock, no randomness, no I/O. Custom patterns were checked by
// `customPatternProblem` when the policy was saved and parsed (D-224).

import { createHash, createHmac } from 'node:crypto';
import {
  parseRedactionPath,
  REDACTED_TEXT,
  type RedactionAction,
  type RedactionAudience,
  type RedactionBuiltin,
  type RedactionStep,
  type ToolRedaction,
} from '@weir/schemas';

/** Turns a value into its keyed hash, `hash_` and 24 hex characters. */
export type RedactionHasher = (text: string) => string;

/** What "keep the last characters" puts in front of them, whatever the value's length. */
export const KEPT_MASK = '****';

export interface RedactionResult {
  output: Record<string, unknown>;
  /** Values changed or removed, and pattern matches replaced. */
  count: number;
}

/** The rules of one audience, ready to apply. */
export interface RedactionPlan {
  audience: RedactionAudience;
  /** SHA-256 of the rules' canonical JSON: names what was applied without any value. */
  rulesHash: string;
  apply(value: Record<string, unknown>): RedactionResult;
}

export interface CompiledRedaction {
  everyone: RedactionPlan | null;
  agent: RedactionPlan | null;
}

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === 'object' && value !== null && !Array.isArray(value);

/**
 * JSON with object keys sorted, so equal values always give the same text. Like JSON.stringify,
 * object keys whose value is undefined are left out (a jsonb round trip drops them too).
 */
export function stableJson(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map((v) => stableJson(v)).join(',')}]`;
  if (isRecord(value)) {
    const keys = Object.keys(value)
      .filter((k) => value[k] !== undefined)
      .sort();
    return `{${keys.map((k) => `${JSON.stringify(k)}:${stableJson(value[k])}`).join(',')}}`;
  }
  return JSON.stringify(value) ?? 'null';
}

const sha256Hex = (text: string) => createHash('sha256').update(text, 'utf8').digest('hex');

/** The workspace's keyed hasher (D-223): HMAC-SHA-256 with `key`, cut to 96 bits. */
export function redactionHasher(key: Uint8Array): RedactionHasher {
  return (text) =>
    `hash_${createHmac('sha256', key).update(text, 'utf8').digest('hex').slice(0, 24)}`;
}

/** Used when the workspace key cannot be read: hashing fails closed. */
export const unavailableHasher: RedactionHasher = () => REDACTED_TEXT;

/** True when any rule hashes, so the workspace key is needed. */
export function redactionUsesHash(redaction: ToolRedaction | undefined): boolean {
  if (!redaction) return false;
  return (
    redaction.fields.some((r) => r.action === 'hash') ||
    redaction.patterns.some((r) => r.action === 'hash')
  );
}

// ---------------------------------------------------------------------------------------------
// Actions

interface Action {
  action: RedactionAction;
  keep?: number | undefined;
}

/** The last `keep` characters behind the mask; nothing at all when that would show everything. */
function keepLast(text: string, keep: number): string {
  const chars = Array.from(text);
  return chars.length <= keep ? KEPT_MASK : `${KEPT_MASK}${chars.slice(-keep).join('')}`;
}

/** A value's replacement, or `remove`. Null stays null (it carries nothing). */
function redactValue(
  value: unknown,
  rule: Action,
  hash: RedactionHasher,
): { remove: true } | { value: unknown } | null {
  if (rule.action === 'remove') return { remove: true };
  if (value === null) return null;
  switch (rule.action) {
    case 'replace':
      return { value: REDACTED_TEXT };
    case 'last': {
      const text =
        typeof value === 'string' ? value : typeof value === 'number' ? String(value) : null;
      return { value: text === null ? REDACTED_TEXT : keepLast(text, rule.keep ?? 4) };
    }
    case 'hash':
      return { value: hash(typeof value === 'string' ? value : stableJson(value)) };
  }
}

const setOwn = (target: Record<string, unknown>, key: string, value: unknown) =>
  Object.defineProperty(target, key, {
    value,
    enumerable: true,
    writable: true,
    configurable: true,
  });

// ---------------------------------------------------------------------------------------------
// Field rules

/** Applies `rule` at every place `steps` reaches below `parent`; returns how many it changed. */
function applyAt(
  parent: unknown,
  steps: readonly RedactionStep[],
  at: number,
  rule: Action,
  hash: RedactionHasher,
): number {
  const step = steps[at];
  if (!step) return 0;
  const last = at === steps.length - 1;
  if (step.kind === 'key' || step.kind === 'anyKey') {
    if (!isRecord(parent)) return 0;
    const keys =
      step.kind === 'key'
        ? Object.hasOwn(parent, step.key)
          ? [step.key]
          : []
        : Object.keys(parent);
    let count = 0;
    for (const key of keys) {
      if (!last) {
        count += applyAt(parent[key], steps, at + 1, rule, hash);
        continue;
      }
      const result = redactValue(parent[key], rule, hash);
      if (!result) continue;
      if ('remove' in result) delete parent[key];
      else setOwn(parent, key, result.value);
      count += 1;
    }
    return count;
  }
  if (!Array.isArray(parent)) return 0;
  const indices =
    step.index === null ? parent.map((_, i) => i) : step.index < parent.length ? [step.index] : [];
  if (!last) {
    return indices.reduce((sum, i) => sum + applyAt(parent[i], steps, at + 1, rule, hash), 0);
  }
  let count = 0;
  const removed: number[] = [];
  for (const i of indices) {
    const result = redactValue(parent[i], rule, hash);
    if (!result) continue;
    if ('remove' in result) removed.push(i);
    else parent[i] = result.value;
    count += 1;
  }
  for (const i of removed.reverse()) parent.splice(i, 1);
  return count;
}

// ---------------------------------------------------------------------------------------------
// Allow-list

interface AllowNode {
  end: boolean;
  keys: Map<string, AllowNode>;
  anyKey: AllowNode | null;
  items: AllowNode | null;
  index: Map<number, AllowNode>;
}

const allowNode = (): AllowNode => ({
  end: false,
  keys: new Map(),
  anyKey: null,
  items: null,
  index: new Map(),
});

function allowTree(paths: readonly (readonly RedactionStep[])[]): AllowNode {
  const root = allowNode();
  for (const steps of paths) {
    let node = root;
    for (const step of steps) {
      let next: AllowNode;
      if (step.kind === 'key') {
        next = node.keys.get(step.key) ?? allowNode();
        node.keys.set(step.key, next);
      } else if (step.kind === 'anyKey') {
        next = node.anyKey ?? allowNode();
        node.anyKey = next;
      } else if (step.index === null) {
        next = node.items ?? allowNode();
        node.items = next;
      } else {
        next = node.index.get(step.index) ?? allowNode();
        node.index.set(step.index, next);
      }
      node = next;
    }
    node.end = true;
  }
  return root;
}

const present = (nodes: (AllowNode | null | undefined)[]): AllowNode[] =>
  nodes.filter((n): n is AllowNode => n !== null && n !== undefined);

/**
 * Keeps what the allow-list reaches: a listed path keeps its whole value, a container on the way
 * to one is kept with only the allowed parts. Everything else is dropped and counted.
 */
function keepOnly(value: unknown, nodes: AllowNode[]): { value: unknown; dropped: number } {
  if (nodes.some((n) => n.end)) return { value, dropped: 0 };
  let dropped = 0;
  const child = (item: unknown, next: AllowNode[]): { keep: boolean; value: unknown } => {
    if (next.length === 0) {
      dropped += 1;
      return { keep: false, value: undefined };
    }
    if (!next.some((n) => n.end) && (item === null || typeof item !== 'object')) {
      // The path goes deeper than this value: nothing listed is in it.
      dropped += 1;
      return { keep: false, value: undefined };
    }
    const kept = keepOnly(item, next);
    dropped += kept.dropped;
    return { keep: true, value: kept.value };
  };
  if (Array.isArray(value)) {
    const out: unknown[] = [];
    value.forEach((item, i) => {
      const next = present(nodes.flatMap((n) => [n.items, n.index.get(i)]));
      const kept = child(item, next);
      if (kept.keep) out.push(kept.value);
    });
    return { value: out, dropped };
  }
  if (isRecord(value)) {
    const out: Record<string, unknown> = {};
    for (const key of Object.keys(value)) {
      const next = present(nodes.flatMap((n) => [n.keys.get(key), n.anyKey]));
      const kept = child(value[key], next);
      if (kept.keep) setOwn(out, key, kept.value);
    }
    return { value: out, dropped };
  }
  return { value, dropped };
}

// ---------------------------------------------------------------------------------------------
// Patterns

interface CompiledPattern {
  regex: RegExp;
  /**
   * The part of a match to redact as `[start, end)` within the match, or null to leave it. Built-in
   * patterns check what a regular expression cannot (Luhn, IBAN checksum, phone shapes).
   */
  pick?: (match: string) => [number, number] | null;
  /** What a hash is taken of, so the same number written two ways hashes the same. */
  normalise?: (match: string) => string;
  rule: Action;
}

/** Luhn checksum of a string of digits. */
export function luhnValid(digits: string): boolean {
  let sum = 0;
  let double = false;
  for (let i = digits.length - 1; i >= 0; i -= 1) {
    let d = digits.charCodeAt(i) - 48;
    if (d < 0 || d > 9) return false;
    if (double) {
      d *= 2;
      if (d > 9) d -= 9;
    }
    sum += d;
    double = !double;
  }
  return digits.length > 0 && sum % 10 === 0;
}

/** ISO 13616 mod-97 check of an IBAN without spaces, upper case. */
export function ibanValid(iban: string): boolean {
  if (!/^[A-Z]{2}\d{2}[A-Z0-9]{11,30}$/.test(iban)) return false;
  const moved = `${iban.slice(4)}${iban.slice(0, 4)}`;
  let remainder = 0;
  for (const c of moved) {
    const code = c.charCodeAt(0);
    const value = code >= 65 ? String(code - 55) : c;
    for (const digit of value) remainder = (remainder * 10 + (digit.charCodeAt(0) - 48)) % 97;
  }
  return remainder === 1;
}

const digitsOf = (text: string) => text.replace(/\D/g, '');

/** Card numbers are grouped in fours (or 4-6-4 and 4-6-5), never like dates. */
function cardGroupsValid(match: string): boolean {
  const groups = match.split(/[ -]/);
  if (groups.length === 1) return true;
  const lengths = groups.map((g) => g.length).join('-');
  if (lengths === '4-6-4' || lengths === '4-6-5') return true;
  return groups.every((g, i) =>
    i === groups.length - 1 ? g.length >= 1 && g.length <= 4 : g.length === 4,
  );
}

const ISO_DATE = /\d{4}-\d{2}-\d{2}/;

/** Whether `text` reads as a whole phone number. */
function phoneValid(text: string): boolean {
  if (ISO_DATE.test(text)) return false;
  const digits = digitsOf(text);
  const start = text.replace(/^\(/, '');
  if (start.startsWith('+')) return digits.length >= 8 && digits.length <= 15;
  if (digits.startsWith('00')) return digits.length >= 10 && digits.length <= 15;
  if (digits.startsWith('0')) return digits.length >= 10 && digits.length <= 11;
  return digits.length === 10 && /^\(?\d{3}\)?[ .-]?\d{3}[ .-]\d{4}$/.test(text);
}

/** The phone number in a candidate: the whole of it, or the longest valid tail after a space. */
function phonePart(match: string): [number, number] | null {
  if (phoneValid(match)) return [0, match.length];
  for (let i = 1; i < match.length; i += 1) {
    if (match.charAt(i - 1) !== ' ') continue;
    if (phoneValid(match.slice(i))) return [i, match.length];
  }
  return null;
}

/** The IBAN in a candidate, dropping trailing groups that were read in with it. */
function ibanPart(match: string): [number, number] | null {
  let end = match.length;
  for (;;) {
    const compact = match.slice(0, end).replace(/ /g, '').toUpperCase();
    if (compact.length >= 15 && compact.length <= 34 && ibanValid(compact)) return [0, end];
    const space = match.lastIndexOf(' ', end - 1);
    if (space <= 4) return null;
    end = space;
  }
}

const BUILTIN: Readonly<Record<RedactionBuiltin, Omit<CompiledPattern, 'rule'>>> = {
  card: {
    regex: /(?<!\d)\d(?:[ -]?\d){12,18}(?!\d)/g,
    pick: (match) => {
      const digits = digitsOf(match);
      return digits.length >= 13 &&
        digits.length <= 19 &&
        cardGroupsValid(match) &&
        luhnValid(digits)
        ? [0, match.length]
        : null;
    },
    normalise: digitsOf,
  },
  email: {
    regex: /[\p{L}\p{N}._%+-]{1,64}@(?:[\p{L}\p{N}-]{1,63}\.){1,8}\p{L}{2,24}/gu,
    normalise: (match) => match.toLowerCase(),
  },
  phone: {
    regex: /(?<![\p{L}\p{N}+])(?:\+|\(\+?)?\d[\d ().-]{6,20}\d(?![\p{L}\p{N}])/gu,
    pick: phonePart,
    normalise: (match) => `${match.trim().startsWith('+') ? '+' : ''}${digitsOf(match)}`,
  },
  uk_postcode: {
    regex: /\b(?:[A-Z]{1,2}\d[A-Z\d]?|GIR) ?\d[A-Z]{2}\b/giu,
    normalise: (match) => match.replace(/ /g, '').toUpperCase(),
  },
  iban: {
    regex: /\b[A-Z]{2}\d{2}(?: ?[A-Z0-9]{4}){2,7}(?: ?[A-Z0-9]{1,4})?\b/giu,
    pick: ibanPart,
    normalise: (match) => match.replace(/ /g, '').toUpperCase(),
  },
};

function replacement(text: string, compiled: CompiledPattern, hash: RedactionHasher): string {
  switch (compiled.rule.action) {
    case 'remove':
      return '';
    case 'replace':
      return REDACTED_TEXT;
    case 'last':
      return keepLast(text, compiled.rule.keep ?? 4);
    case 'hash':
      return hash(compiled.normalise ? compiled.normalise(text) : text);
  }
}

/** Every string in `value` (not object keys) run through `patterns`; returns the matches. */
function redactStrings(
  value: unknown,
  patterns: readonly CompiledPattern[],
  hash: RedactionHasher,
): { value: unknown; count: number } {
  if (typeof value === 'string') {
    let count = 0;
    let text = value;
    for (const compiled of patterns) {
      text = text.replace(compiled.regex, (match: string) => {
        if (match === '') return match;
        const part = compiled.pick ? compiled.pick(match) : [0, match.length];
        if (!part) return match;
        count += 1;
        const [start, end] = part;
        return `${match.slice(0, start)}${replacement(match.slice(start, end), compiled, hash)}${match.slice(end)}`;
      });
    }
    return { value: text, count };
  }
  if (Array.isArray(value)) {
    let count = 0;
    for (let i = 0; i < value.length; i += 1) {
      const done = redactStrings(value[i], patterns, hash);
      value[i] = done.value;
      count += done.count;
    }
    return { value, count };
  }
  if (isRecord(value)) {
    let count = 0;
    for (const key of Object.keys(value)) {
      const done = redactStrings(value[key], patterns, hash);
      if (done.count > 0) setOwn(value, key, done.value);
      count += done.count;
    }
    return { value, count };
  }
  return { value, count: 0 };
}

// ---------------------------------------------------------------------------------------------
// Plans

const stepsOf = (path: string): RedactionStep[] => {
  const parsed = parseRedactionPath(path);
  return parsed.ok ? parsed.steps : [];
};

/** The rules of `audience` in `redaction`, ready to apply, or null when it has none. */
export function planRedaction(
  redaction: ToolRedaction | undefined,
  audience: RedactionAudience,
  hash: RedactionHasher,
): RedactionPlan | null {
  if (!redaction) return null;
  const allow = redaction.allow?.audience === audience ? redaction.allow.paths : null;
  const fields = redaction.fields.filter((r) => r.audience === audience);
  const patterns = redaction.patterns.filter((r) => r.audience === audience);
  if (!allow && fields.length === 0 && patterns.length === 0) return null;

  const rulesHash = sha256Hex(stableJson({ audience, allow, fields, patterns }));
  const tree = allow ? allowTree(allow.map(stepsOf)) : null;
  const fieldSteps = fields.map((rule) => ({ rule, steps: stepsOf(rule.path) }));
  const compiled: CompiledPattern[] = patterns.map((rule) =>
    rule.kind === 'builtin'
      ? { ...BUILTIN[rule.builtin], rule }
      : { regex: new RegExp(rule.regex, rule.ignoreCase ? 'giu' : 'gu'), rule },
  );

  return {
    audience,
    rulesHash,
    apply(value) {
      let count = 0;
      let output = structuredClone(value);
      if (tree) {
        const kept = keepOnly(output, [tree]);
        output = kept.value as Record<string, unknown>;
        count += kept.dropped;
      }
      for (const { rule, steps } of fieldSteps) {
        if (steps.length > 0) count += applyAt(output, steps, 0, rule, hash);
      }
      if (compiled.length > 0) count += redactStrings(output, compiled, hash).count;
      return { output, count };
    },
  };
}

/** Both audiences' plans of a tool's redaction. */
export function compileRedaction(
  redaction: ToolRedaction | undefined,
  hash: RedactionHasher,
): CompiledRedaction {
  return {
    everyone: planRedaction(redaction, 'everyone', hash),
    agent: planRedaction(redaction, 'agent', hash),
  };
}

/** Applies a plan, or returns the value unchanged when there is none. */
export function applyPlan(
  plan: RedactionPlan | null,
  value: Record<string, unknown>,
): RedactionResult {
  return plan ? plan.apply(value) : { output: value, count: 0 };
}
