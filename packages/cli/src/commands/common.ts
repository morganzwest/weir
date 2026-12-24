// Helpers shared by the commands: event data from flags, listing with --since/--limit/--all, and
// waiting for runs.

import { readFile } from 'node:fs/promises';
import type { Page, RunDetail } from '@weirlabs/sdk';
import { FINAL_RUN_STATUSES } from '@weirlabs/sdk';
import { bool, intFlag, type OptionSpec, str, type Values } from '../command';
import type { Context } from '../context';
import { parseDuration } from '../duration';
import { CliError, EXIT, usageError } from '../errors';
import { readStdin } from '../prompt';

export const DATA_OPTIONS: Readonly<Record<string, OptionSpec>> = {
  data: { type: 'string', value: '<json>', description: 'Data as JSON' },
  'data-file': {
    type: 'string',
    value: '<path>',
    description: 'Read data from a file; - reads stdin',
  },
  'idempotency-key': {
    type: 'string',
    value: '<key>',
    description: 'The same key within the window is blocked as a duplicate',
  },
  wait: { type: 'boolean', description: 'Wait for the runs it started (exit 8 if one fails)' },
  timeout: {
    type: 'string',
    value: '<dur>',
    description: 'With --wait, give up after this long (exit 9)',
  },
};

export const LIST_OPTIONS: Readonly<Record<string, OptionSpec>> = {
  since: { type: 'string', value: '<dur>', description: 'Only the last 1h, 2d and so on' },
  limit: { type: 'string', value: '<n>', description: 'Page size (default 20)' },
  all: { type: 'boolean', description: 'Follow cursors to the end' },
};

/** The JSON object given with --data or --data-file (default `{}`). */
export async function readData(ctx: Context, values: Values): Promise<Record<string, unknown>> {
  const inline = str(values, 'data');
  const file = str(values, 'data-file');
  if (inline !== undefined && file !== undefined) {
    throw usageError('Use --data or --data-file, not both.');
  }
  let text: string;
  let where: string;
  if (inline !== undefined) {
    text = inline;
    where = '--data';
  } else if (file !== undefined) {
    where = file === '-' ? 'stdin' : file;
    try {
      text = file === '-' ? await readStdin(ctx.terminal.stdin) : await readFile(file, 'utf8');
    } catch {
      throw usageError(`Could not read ${file}.`);
    }
  } else {
    return {};
  }
  let value: unknown;
  try {
    value = JSON.parse(text);
  } catch {
    throw usageError(`${where} is not valid JSON.`);
  }
  if (!value || typeof value !== 'object' || Array.isArray(value)) {
    throw usageError(`${where} must be a JSON object.`);
  }
  return value as Record<string, unknown>;
}

export interface Listing<T> {
  /** One page as the API returned it, or every item with --all. */
  json: Page<T> | T[];
  items: T[];
  more: boolean;
}

/**
 * Lists newest first. --since stops at the first item older than the window; --all follows
 * cursors to the end; otherwise one page of --limit.
 */
export async function list<T>(
  ctx: Context,
  values: Values,
  load: (query: { cursor?: string; limit?: number }) => Promise<Page<T>>,
  timeOf: (item: T) => string,
): Promise<Listing<T>> {
  const limit = intFlag(values, 'limit', 1, 100);
  const sinceRaw = str(values, 'since');
  const since =
    sinceRaw === undefined ? null : ctx.now().getTime() - parseDuration(sinceRaw, '--since');
  const inWindow = (item: T) => since === null || Date.parse(timeOf(item)) >= since;
  if (!bool(values, 'all') && since === null) {
    const page = await load(limit === undefined ? {} : { limit });
    return { json: page, items: page.items, more: page.nextCursor !== null };
  }
  const items: T[] = [];
  let cursor: string | null = null;
  const max = bool(values, 'all') ? Number.POSITIVE_INFINITY : (limit ?? 20);
  do {
    const query: { cursor?: string; limit?: number } = { limit: Math.min(100, limit ?? 100) };
    if (cursor !== null) query.cursor = cursor;
    const page: Page<T> = await load(query);
    for (const item of page.items) {
      if (!inWindow(item)) return { json: items, items, more: false };
      items.push(item);
      if (items.length >= max) return { json: items, items, more: page.nextCursor !== null };
    }
    cursor = page.nextCursor;
  } while (cursor !== null);
  return { json: items, items, more: false };
}

const runSucceeded = (run: RunDetail): boolean => run.status === 'completed';

/** Waits for runs to finish; exit 0 when all completed, 8 when one did not, 9 on timeout. */
export async function waitForRuns(
  ctx: Context,
  runIds: readonly string[],
  timeoutRaw: string | undefined,
  defaultTimeout = '30m',
): Promise<{ runs: RunDetail[]; exitCode: number }> {
  const timeoutMs = parseDuration(timeoutRaw ?? defaultTimeout, '--timeout');
  const { client } = await ctx.session();
  const runs = await Promise.all(
    runIds.map((id) =>
      client.runs.wait(id, { timeoutMs, signal: ctx.signal }).catch((error: unknown) => {
        if (error instanceof Error && /did not finish in time/.test(error.message)) {
          throw new CliError(
            EXIT.timedOut,
            `Run ${id} did not finish within ${timeoutRaw ?? defaultTimeout}.`,
          );
        }
        throw error;
      }),
    ),
  );
  const failed = runs.some((run) => FINAL_RUN_STATUSES.includes(run.status) && !runSucceeded(run));
  return { runs, exitCode: failed ? EXIT.runFailed : EXIT.ok };
}
