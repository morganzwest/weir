// Finding and loading weir.config.ts: the nearest one at or above the working directory. Node
// 22.18 and later strip TypeScript types natively, so it is imported as it is.

import { existsSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import type { WeirConfig } from '../config';
import { CliError, EXIT } from '../errors';
import { importTs } from '../import-ts';

const CONFIG_FILE = 'weir.config.ts';
export const DEFAULT_FLOWS_DIR = 'weir/flows';

export interface Project {
  /** The folder holding weir.config.ts. */
  root: string;
  configPath: string;
  config: WeirConfig;
  /** Absolute folder of flow files. */
  flowsDir: string;
  /** Absolute path of weir.lock.json, next to the flows folder. */
  lockPath: string;
}

function findConfig(cwd: string): string | null {
  let dir = resolve(cwd);
  for (;;) {
    const candidate = join(dir, CONFIG_FILE);
    if (existsSync(candidate)) return candidate;
    const parent = dirname(dir);
    if (parent === dir) return null;
    dir = parent;
  }
}

const WORKSPACE_ID = /^ws_[0-7][0-9a-hjkmnp-tv-z]{25}$/;

export function projectFrom(configPath: string, config: WeirConfig): Project {
  if (!config || typeof config !== 'object' || typeof config.workspace !== 'string') {
    throw new CliError(
      EXIT.usage,
      `${configPath} must export default defineConfig({ workspace: "ws_…" }).`,
    );
  }
  if (!WORKSPACE_ID.test(config.workspace)) {
    throw new CliError(EXIT.usage, `${configPath}: workspace must be a workspace ID (ws_…).`);
  }
  const root = dirname(configPath);
  const flowsDir = resolve(root, config.flowsDir ?? DEFAULT_FLOWS_DIR);
  return {
    root,
    configPath,
    config,
    flowsDir,
    lockPath: join(dirname(flowsDir), 'weir.lock.json'),
  };
}

/** Imports weir.config.ts. Returns null when there is none. */
export async function loadProject(cwd: string): Promise<Project | null> {
  const configPath = findConfig(cwd);
  if (!configPath) return null;
  let mod: { default?: WeirConfig };
  try {
    mod = await importTs<{ default?: WeirConfig }>(configPath);
  } catch (error) {
    const message = error instanceof Error ? error.message.split('\n')[0] : String(error);
    throw new CliError(EXIT.usage, `Could not load ${configPath}: ${message}`);
  }
  return projectFrom(configPath, mod.default as WeirConfig);
}
