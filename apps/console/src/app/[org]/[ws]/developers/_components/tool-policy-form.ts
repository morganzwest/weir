// Developers > Connections: the form model of a tool's Policies sheet (D-228). Turns a saved
// policy into the sheet's draft and the draft back into the policy input, with the problems the
// console can see before sending. Pure: no React, so it is unit-tested.

import {
  MCP_TOOL_POLICY_COPY,
  MCP_TOOL_POLICY_LIMITS,
  type McpToolView,
  REDACTION_BUILTINS,
  type RedactionAction,
  type RedactionAudience,
  type RedactionBuiltin,
} from '@weir/schemas';

export type Tab = 'redaction' | 'locks' | 'caching' | 'limits';
export type Errors = Record<string, string>;

export interface RuleBase {
  action: RedactionAction;
  /** Characters kept by "Keep the last characters", as typed. */
  keep: string;
  audience: RedactionAudience;
}
export interface PathRow {
  key: string;
  path: string;
}
export interface FieldRow extends RuleBase, PathRow {}
export interface BuiltinRow extends RuleBase {
  on: boolean;
}
export interface CustomRow extends RuleBase {
  key: string;
  name: string;
  regex: string;
  ignoreCase: boolean;
}
export interface LockRow {
  on: boolean;
  value: string;
}

export interface Draft {
  allowOn: boolean;
  allowAudience: RedactionAudience;
  allowPaths: PathRow[];
  fields: FieldRow[];
  builtins: Record<RedactionBuiltin, BuiltinRow>;
  customs: CustomRow[];
  locks: Record<string, LockRow>;
  /** `off` or seconds. */
  cache: string;
  perMinute: string;
  perDay: string;
}

export interface ArgumentInfo {
  name: string;
  type: string | undefined;
  choices: unknown[] | null;
  description: string;
}

let rowSeq = 0;
export const rowKey = () => {
  rowSeq += 1;
  return `row-${rowSeq}`;
};

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === 'object' && value !== null && !Array.isArray(value);

const L = MCP_TOOL_POLICY_LIMITS;

/** "30 seconds", "5 minutes", "1 hour". */
export function cacheLabel(seconds: number): string {
  const unit = (n: number, word: string) => `${n} ${word}${n === 1 ? '' : 's'}`;
  if (seconds % 3600 === 0) return unit(seconds / 3600, 'hour');
  if (seconds >= 60 && seconds % 60 === 0) return unit(seconds / 60, 'minute');
  return unit(seconds, 'second');
}

/** Short words for what a tool's policy does, for the Connections table. */
export function policySummary(tool: McpToolView): string[] {
  const { policy } = tool;
  const out: string[] = [];
  const r = policy.redaction;
  const rules = (r?.fields.length ?? 0) + (r?.patterns.length ?? 0);
  if (r?.allow) out.push('Allow-list');
  if (rules > 0) out.push(rules === 1 ? '1 redaction rule' : `${rules} redaction rules`);
  const locked = Object.keys(policy.locks ?? {}).length;
  if (locked > 0) out.push(`${locked} locked`);
  if (policy.cacheSeconds) out.push(`Cached ${cacheLabel(policy.cacheSeconds)}`);
  if (policy.limits?.perMinute) out.push(`${policy.limits.perMinute} a minute`);
  if (policy.limits?.perDay) out.push(`${policy.limits.perDay.toLocaleString('en-GB')} a day`);
  return out;
}

function propertyType(property: unknown): string | undefined {
  if (!isRecord(property)) return undefined;
  const { type } = property;
  if (typeof type === 'string') return type;
  if (Array.isArray(type)) {
    const real = type.filter((t) => typeof t === 'string' && t !== 'null');
    return real.length === 1 ? (real[0] as string) : undefined;
  }
  return undefined;
}

export function argumentsOf(inputSchema: Record<string, unknown>): ArgumentInfo[] {
  const properties = isRecord(inputSchema.properties) ? inputSchema.properties : {};
  return Object.entries(properties).map(([name, property]) => ({
    name,
    type: propertyType(property),
    choices: isRecord(property) && Array.isArray(property.enum) ? property.enum : null,
    description:
      isRecord(property) && typeof property.description === 'string' ? property.description : '',
  }));
}

export const lockText = (value: unknown) =>
  typeof value === 'string' ? value : JSON.stringify(value);

/** The value typed for a locked argument, as the type its schema asks for. */
export function lockValue(text: string, arg: ArgumentInfo): unknown {
  if (arg.choices) return arg.choices.find((choice) => lockText(choice) === text) ?? text;
  if (arg.type === 'string') return text;
  const trimmed = text.trim();
  if (arg.type === 'number' || arg.type === 'integer') {
    return trimmed !== '' && Number.isFinite(Number(trimmed)) ? Number(trimmed) : text;
  }
  if (arg.type === 'boolean') return trimmed === 'true' ? true : trimmed === 'false' ? false : text;
  try {
    return JSON.parse(trimmed);
  } catch {
    return text;
  }
}

export const ruleBase = (rule?: {
  action: RedactionAction;
  audience: RedactionAudience;
  keep?: number | undefined;
}): RuleBase => ({
  action: rule?.action ?? 'replace',
  keep: rule?.keep === undefined ? '4' : String(rule.keep),
  audience: rule?.audience ?? 'everyone',
});

export function draftFrom(tool: McpToolView, args: ArgumentInfo[]): Draft {
  const policy = tool.policyUnreadable ? {} : tool.policy;
  const r = 'redaction' in policy ? policy.redaction : undefined;
  const locks = ('locks' in policy ? policy.locks : undefined) ?? {};
  const builtins = Object.fromEntries(
    REDACTION_BUILTINS.map((builtin) => {
      const rule = r?.patterns.find((p) => p.kind === 'builtin' && p.builtin === builtin);
      return [builtin, { on: rule !== undefined, ...ruleBase(rule) }];
    }),
  ) as Record<RedactionBuiltin, BuiltinRow>;
  const limits = 'limits' in policy ? policy.limits : undefined;
  const cacheSeconds = 'cacheSeconds' in policy ? policy.cacheSeconds : undefined;
  return {
    allowOn: r?.allow !== undefined,
    allowAudience: r?.allow?.audience ?? 'everyone',
    allowPaths: (r?.allow?.paths ?? ['']).map((path) => ({ key: rowKey(), path })),
    fields: (r?.fields ?? []).map((rule) => ({
      key: rowKey(),
      path: rule.path,
      ...ruleBase(rule),
    })),
    builtins,
    customs: (r?.patterns ?? []).flatMap((rule) =>
      rule.kind === 'custom'
        ? [
            {
              key: rowKey(),
              name: rule.name,
              regex: rule.regex,
              ignoreCase: rule.ignoreCase,
              ...ruleBase(rule),
            },
          ]
        : [],
    ),
    locks: Object.fromEntries(
      args.map((arg) => [
        arg.name,
        Object.hasOwn(locks, arg.name)
          ? { on: true, value: lockText(locks[arg.name]) }
          : { on: false, value: '' },
      ]),
    ),
    // A tool that is no longer read-only has no cache control and the server refuses a cache
    // time for it (D-226), so a stale one is dropped instead of blocking every save.
    cache: cacheSeconds && tool.annotations.readOnlyHint === true ? String(cacheSeconds) : 'off',
    perMinute: limits?.perMinute ? String(limits.perMinute) : '',
    perDay: limits?.perDay ? String(limits.perDay) : '',
  };
}

/** Pattern rules in the order they are sent: built-ins that are on, then custom ones. */
export function patternOrder(draft: Draft) {
  return [
    ...REDACTION_BUILTINS.filter((b) => draft.builtins[b].on).map((builtin) => ({
      kind: 'builtin' as const,
      builtin,
    })),
    ...draft.customs.map((row) => ({ kind: 'custom' as const, row })),
  ];
}

/** The policy input to send, and the problems the console can see before sending. */
export function inputFrom(draft: Draft, args: ArgumentInfo[]) {
  const errors: Errors = {};
  const ruleOf = (row: RuleBase, at: string) => {
    if (row.action !== 'last') return { action: row.action, audience: row.audience };
    const keep = Number(row.keep);
    if (!Number.isInteger(keep) || keep < L.keepMin || keep > L.keepMax) {
      errors[`${at}.keep`] = MCP_TOOL_POLICY_COPY.keep;
    }
    return { action: row.action, keep, audience: row.audience };
  };
  const patterns = patternOrder(draft).map((entry, i) => {
    if (entry.kind === 'builtin') {
      const row = draft.builtins[entry.builtin];
      return { kind: 'builtin', builtin: entry.builtin, ...ruleOf(row, `redaction.patterns.${i}`) };
    }
    const { row } = entry;
    return {
      kind: 'custom',
      name: row.name.trim(),
      regex: row.regex,
      ignoreCase: row.ignoreCase,
      ...ruleOf(row, `redaction.patterns.${i}`),
    };
  });
  const redaction = {
    ...(draft.allowOn
      ? {
          allow: {
            paths: draft.allowPaths.map((row) => row.path.trim()),
            audience: draft.allowAudience,
          },
        }
      : {}),
    fields: draft.fields.map((row, i) => ({
      path: row.path.trim(),
      ...ruleOf(row, `redaction.fields.${i}`),
    })),
    patterns,
  };
  const locks = Object.fromEntries(
    args.flatMap((arg) => {
      const row = draft.locks[arg.name];
      return row?.on ? [[arg.name, lockValue(row.value, arg)]] : [];
    }),
  );
  const limit = (text: string, max: number, key: string, message: string) => {
    if (text.trim() === '') return undefined;
    const n = Number(text);
    if (!Number.isInteger(n) || n < 1 || n > max) errors[key] = message;
    return n;
  };
  const perMinute = limit(
    draft.perMinute,
    L.perMinuteMax,
    'limits.perMinute',
    MCP_TOOL_POLICY_COPY.perMinute,
  );
  const perDay = limit(draft.perDay, L.perDayMax, 'limits.perDay', MCP_TOOL_POLICY_COPY.perDay);
  const input = {
    redaction,
    ...(Object.keys(locks).length > 0 ? { locks } : {}),
    ...(draft.cache !== 'off' ? { cacheSeconds: Number(draft.cache) } : {}),
    ...(perMinute !== undefined || perDay !== undefined
      ? {
          limits: {
            ...(perMinute !== undefined ? { perMinute } : {}),
            ...(perDay !== undefined ? { perDay } : {}),
          },
        }
      : {}),
  };
  return { input, errors };
}

export const tabOf = (key: string): Tab =>
  key.startsWith('locks')
    ? 'locks'
    : key === 'cacheSeconds'
      ? 'caching'
      : key.startsWith('limits')
        ? 'limits'
        : 'redaction';
