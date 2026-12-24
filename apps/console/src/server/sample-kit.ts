// "Start with a sample" (R4, D-210): where the console finds the hospitality kit's knowledge files.
// They are the reference tenant's fixtures in packages/knowledge/fixtures; next.config.ts traces
// them into the standalone build for the setup route, so the same relative path works in
// development (cwd apps/console) and in the image (cwd the standalone root).

import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { providerKeyDeps } from './model-providers';

const CANDIDATES = [
  join(process.cwd(), '..', '..', 'packages', 'knowledge', 'fixtures'),
  join(process.cwd(), 'packages', 'knowledge', 'fixtures'),
];

function fixturesDir(): string {
  const found = CANDIDATES.find((dir) => existsSync(dir));
  if (!found) throw new Error('The sample knowledge files are missing from this build.');
  return found;
}

export function sampleKitDeps() {
  const dir = fixturesDir();
  return {
    vault: providerKeyDeps().vault,
    readKnowledgeFile: (path: string) => new Uint8Array(readFileSync(join(dir, path))),
  };
}
