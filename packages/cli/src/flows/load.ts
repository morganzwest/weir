// Loading flow files: every .ts file in the flows folder, default export a flow(...) from
// @weirlabs/sdk. Node 22.18 strips the types; flow files must use erasable syntax only.

import { existsSync, readdirSync } from 'node:fs';
import { join, relative } from 'node:path';
import type { Flow, FlowDefinition } from '@weirlabs/sdk';
import { CliError, EXIT } from '../errors';
import { importTs } from '../import-ts';
import { definitionHash } from './hash';

export interface LocalFlow {
  /** File name relative to the flows folder (the lock file key). */
  file: string;
  path: string;
  flow: Flow;
  definition: FlowDefinition;
  hash: string;
}

export interface LoadProblem {
  file: string;
  message: string;
}

const isFlow = (value: unknown): value is Flow =>
  !!value &&
  typeof value === 'object' &&
  typeof (value as Flow).toDefinition === 'function' &&
  typeof (value as Flow).name === 'string';

function flowFiles(flowsDir: string): string[] {
  if (!existsSync(flowsDir)) return [];
  return readdirSync(flowsDir)
    .filter((name) => /\.(ts|mts|js|mjs)$/.test(name) && !/\.(test|d)\.[cm]?ts$/.test(name))
    .sort();
}

/** Imports flow files; files that fail are problems, not exceptions. */
export async function loadFlows(
  flowsDir: string,
  only?: readonly string[],
  cwd: string = process.cwd(),
): Promise<{ flows: LocalFlow[]; problems: LoadProblem[] }> {
  let files = flowFiles(flowsDir);
  if (only && only.length > 0) {
    const wanted = only.map((f) => relative(flowsDir, join(cwd, f)).replace(/\\/g, '/'));
    files = files.filter((file) => wanted.includes(file) || only.includes(file));
    if (files.length === 0) {
      throw new CliError(EXIT.notFound, `No flow files match ${only.join(', ')} in ${flowsDir}.`);
    }
  }
  const flows: LocalFlow[] = [];
  const problems: LoadProblem[] = [];
  for (const file of files) {
    const path = join(flowsDir, file);
    try {
      const mod = await importTs<{ default?: unknown }>(path);
      if (!isFlow(mod.default)) {
        problems.push({
          file,
          message: 'The default export is not a flow(...) from @weirlabs/sdk.',
        });
        continue;
      }
      const definition = mod.default.toDefinition();
      flows.push({
        file,
        path,
        flow: mod.default,
        definition,
        hash: definitionHash(definition as unknown as Record<string, unknown>),
      });
    } catch (error) {
      const message = error instanceof Error ? (error.message.split('\n')[0] ?? '') : String(error);
      problems.push({ file, message });
    }
  }
  const byName = new Map<string, string>();
  for (const f of flows) {
    const other = byName.get(f.flow.name);
    if (other)
      problems.push({
        file: f.file,
        message: `Another file (${other}) defines a flow called "${f.flow.name}".`,
      });
    byName.set(f.flow.name, f.file);
  }
  return { flows, problems };
}

/** A file name for a flow: its name in kebab case, unique in `taken`. */
export function fileNameFor(name: string, taken: ReadonlySet<string>): string {
  const base =
    name
      .normalize('NFKD')
      .replace(/[̀-ͯ]/g, '')
      .toLowerCase()
      .replace(/[^a-z0-9]+/g, '-')
      .replace(/^-+|-+$/g, '')
      .slice(0, 60) || 'flow';
  let candidate = `${base}.ts`;
  for (let i = 2; taken.has(candidate); i++) candidate = `${base}-${i}.ts`;
  return candidate;
}
