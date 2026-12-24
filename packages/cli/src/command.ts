// The command router: noun then verb (`weir runs list`), flags parsed with node:util parseArgs.
// Global flags work on every command.

import { parseArgs } from 'node:util';
import type { Context } from './context';
import { usageError } from './errors';

export interface OptionSpec {
  type: 'string' | 'boolean';
  short?: string;
  multiple?: boolean;
  /** Shown after the flag in help, for example `<dur>`. */
  value?: string;
  description: string;
}

export type Values = Readonly<Record<string, string | boolean | string[] | undefined>>;

interface CommandInput {
  values: Values;
  positionals: string[];
}

export interface CommandSpec {
  path: readonly string[];
  group: string;
  summary: string;
  usage: string;
  options?: Readonly<Record<string, OptionSpec>>;
  /** Positional count allowed. */
  args?: { min: number; max: number };
  run(ctx: Context, input: CommandInput): Promise<number | undefined>;
}

const GLOBAL_OPTIONS: Readonly<Record<string, OptionSpec>> = {
  json: { type: 'boolean', description: 'Machine-readable output: the API’s own JSON' },
  profile: { type: 'string', value: '<name>', description: 'Use this profile for one command' },
  'no-color': { type: 'boolean', description: 'No ANSI colour' },
  'no-input': { type: 'boolean', description: 'Never prompt; fail with exit 2 instead' },
  yes: { type: 'boolean', short: 'y', description: 'Answer yes to confirmations' },
  quiet: { type: 'boolean', short: 'q', description: 'Print only the result' },
  verbose: {
    type: 'boolean',
    description: 'Request log to stderr: method, route, status, trace ID; no bodies or secrets',
  },
  help: { type: 'boolean', short: 'h', description: 'Help for any command' },
  version: { type: 'boolean', description: 'Print the CLI and SDK versions' },
};

/** Global flags that take a value, so the router can skip it when looking for command words. */
const VALUE_FLAGS = new Set(['--profile']);

/** The leading words of argv that are not flags (and the indexes they were at). */
export function commandWords(argv: readonly string[]): { word: string; index: number }[] {
  const words: { word: string; index: number }[] = [];
  for (let i = 0; i < argv.length && words.length < 2; i++) {
    const token = argv[i] as string;
    if (token === '--') break;
    if (token.startsWith('-')) {
      if (VALUE_FLAGS.has(token)) i++;
      continue;
    }
    words.push({ word: token, index: i });
  }
  return words;
}

export interface Routed {
  spec: CommandSpec | null;
  /** The group named when no command matched (`weir runs`), for help. */
  group: string | null;
  values: Values;
  positionals: string[];
}

function toParseOptions(options: Readonly<Record<string, OptionSpec>>) {
  return Object.fromEntries(
    Object.entries(options).map(([name, o]) => [
      name,
      {
        type: o.type,
        ...(o.short ? { short: o.short } : {}),
        ...(o.multiple ? { multiple: true } : {}),
      },
    ]),
  );
}

export function route(argv: readonly string[], specs: readonly CommandSpec[]): Routed {
  const words = commandWords(argv);
  let spec: CommandSpec | null = null;
  let used = 0;
  for (const count of [2, 1]) {
    if (words.length < count) continue;
    const path = words.slice(0, count).map((w) => w.word);
    const found = specs.find(
      (s) => s.path.length === count && s.path.every((part, i) => part === path[i]),
    );
    if (found) {
      spec = found;
      used = count;
      break;
    }
  }
  const drop = new Set(words.slice(0, used).map((w) => w.index));
  const rest = argv.filter((_, i) => !drop.has(i));
  const options = { ...GLOBAL_OPTIONS, ...(spec?.options ?? {}) };
  let parsed: { values: Values; positionals: string[] };
  try {
    parsed = parseArgs({
      args: rest,
      options: toParseOptions(options),
      strict: true,
      allowPositionals: true,
      allowNegative: false,
    }) as { values: Values; positionals: string[] };
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    const where = spec ? `weir ${spec.path.join(' ')} --help` : 'weir --help';
    throw usageError(`${message.replace(/\. To specify.*$/s, '.')}\nRun ${where} for usage.`);
  }
  const group = spec ? null : (words[0]?.word ?? null);
  if (spec?.args && !parsed.values.help) {
    const n = parsed.positionals.length;
    if (n < spec.args.min || n > spec.args.max) {
      throw usageError(`Usage: ${spec.usage}\nRun weir ${spec.path.join(' ')} --help for more.`);
    }
  }
  return {
    spec,
    group,
    values: parsed.values,
    positionals: spec ? parsed.positionals : parsed.positionals.slice(1),
  };
}

// ---------------------------------------------------------------------------------------------
// Reading values

export const str = (values: Values, name: string): string | undefined => {
  const v = values[name];
  return typeof v === 'string' ? v : undefined;
};

export const bool = (values: Values, name: string): boolean => values[name] === true;

export function intFlag(
  values: Values,
  name: string,
  min: number,
  max: number,
): number | undefined {
  const raw = str(values, name);
  if (raw === undefined) return undefined;
  const n = Number(raw);
  if (!Number.isInteger(n) || n < min || n > max) {
    throw usageError(`--${name} takes a whole number from ${min} to ${max}.`);
  }
  return n;
}

export function oneOf<T extends string>(
  values: Values,
  name: string,
  allowed: readonly T[],
): T | undefined {
  const raw = str(values, name);
  if (raw === undefined) return undefined;
  if (!(allowed as readonly string[]).includes(raw)) {
    throw usageError(`--${name} must be one of ${allowed.join(', ')}.`);
  }
  return raw as T;
}

// ---------------------------------------------------------------------------------------------
// Help

function optionLines(options: Readonly<Record<string, OptionSpec>>): string[][] {
  return Object.entries(options).map(([name, o]) => [
    `${o.short ? `-${o.short}, ` : ''}--${name}${o.value ? ` ${o.value}` : ''}`,
    o.description,
  ]);
}

const columns = (rows: string[][], indent = '  '): string[] => {
  const width = Math.max(0, ...rows.map((r) => (r[0] ?? '').length));
  return rows.map((r) => `${indent}${(r[0] ?? '').padEnd(width)}   ${r[1] ?? ''}`.trimEnd());
};

export function commandHelp(spec: CommandSpec): string {
  const lines = [spec.summary, '', 'Usage:', `  ${spec.usage.split('\n').join('\n  ')}`];
  if (spec.options && Object.keys(spec.options).length > 0) {
    lines.push('', 'Flags:', ...columns(optionLines(spec.options)));
  }
  lines.push('', 'Global flags:', ...columns(optionLines(GLOBAL_OPTIONS)));
  return lines.join('\n');
}

export function overviewHelp(specs: readonly CommandSpec[], group: string | null): string {
  const shown = group ? specs.filter((s) => s.path[0] === group) : specs;
  const lines: string[] = group
    ? [`weir ${group}: commands`, '']
    : ['weir: the command line for Weir', '', 'Usage: weir <command> [flags]', ''];
  let current = '';
  const rows: string[][] = [];
  const flush = () => {
    if (rows.length > 0) lines.push(...columns(rows.splice(0)), '');
  };
  for (const spec of shown) {
    if (spec.group !== current) {
      flush();
      current = spec.group;
      lines.push(`${spec.group}:`);
    }
    rows.push([spec.path.join(' '), spec.summary]);
  }
  flush();
  lines.push('Run weir <command> --help for its flags. Docs: https://weir.morganwest.me/docs/cli');
  return lines.join('\n');
}
