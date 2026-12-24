// weir.lock.json (D-348): which flow each file is, the version it was last pulled or published
// at, the draft revision it was last pushed as, and the definition hash. Commit it.

import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname } from 'node:path';
import { CliError, EXIT } from '../errors';

interface LockEntry {
  flowId: string;
  /** The live version when the file was last pulled or published; null before a first publish. */
  version: number | null;
  /** The draft revision the workspace had when the file and the workspace last matched. */
  revision: number;
  /** definitionHash() of what the file and the workspace last agreed on. */
  hash: string;
}

export interface LockFile {
  workspace: string;
  /** Keyed by file name relative to the flows folder. */
  flows: Record<string, LockEntry>;
}

export function readLock(path: string, workspace: string): LockFile {
  let text: string;
  try {
    text = readFileSync(path, 'utf8');
  } catch {
    return { workspace, flows: {} };
  }
  let lock: LockFile;
  try {
    lock = JSON.parse(text) as LockFile;
  } catch {
    throw new CliError(EXIT.usage, `${path} is not valid JSON. Restore it from version control.`);
  }
  if (lock.workspace !== workspace) {
    throw new CliError(
      EXIT.notAllowed,
      `${path} is for workspace ${lock.workspace}, but weir.config.ts names ${workspace}. Keep one folder per workspace.`,
    );
  }
  return { workspace, flows: lock.flows ?? {} };
}

export function writeLock(path: string, lock: LockFile): void {
  mkdirSync(dirname(path), { recursive: true });
  const sorted: LockFile = {
    workspace: lock.workspace,
    flows: Object.fromEntries(Object.entries(lock.flows).sort(([a], [b]) => (a < b ? -1 : 1))),
  };
  writeFileSync(path, `${JSON.stringify(sorted, null, 2)}\n`);
}

/** The file a flow is kept in, by flow ID. */
export function fileForFlow(lock: LockFile, flowId: string): string | undefined {
  return Object.entries(lock.flows).find(([, entry]) => entry.flowId === flowId)?.[0];
}
