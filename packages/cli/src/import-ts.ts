// Imports a project's TypeScript files (weir.config.ts and flow files) as ES modules.
// Node strips the types but picks the module format from the nearest package.json, and
// npm 11's `npm init -y` writes "type": "commonjs", where `import` statements fail. A load
// hook treats those files as ES modules whatever the package type; files in node_modules
// keep their own format.

import { readFileSync } from 'node:fs';
import { registerHooks } from 'node:module';
import { pathToFileURL } from 'node:url';

let registered = false;

function ensureHook(): void {
  if (registered) return;
  registered = true;
  registerHooks({
    load(url, context, nextLoad) {
      const result = nextLoad(url, context);
      if (result.format !== 'commonjs-typescript' || url.includes('/node_modules/')) return result;
      return {
        ...result,
        format: 'module-typescript',
        source: result.source ?? readFileSync(new URL(url)),
      };
    },
  });
}

export async function importTs<T>(path: string): Promise<T> {
  ensureHook();
  return (await import(pathToFileURL(path).href)) as T;
}
