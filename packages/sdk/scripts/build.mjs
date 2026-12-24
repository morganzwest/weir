// Builds the publishable package: tsc emits ESM and declarations to dist, then relative
// specifiers get their `.js` extension, which Node's ESM loader and NodeNext types need.
// The workspace imports the TypeScript sources directly (package.json `exports`).

import { execFileSync } from 'node:child_process';
import { readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = fileURLToPath(new URL('..', import.meta.url));
const dist = join(root, 'dist');
const tsc = createRequire(import.meta.url).resolve('typescript/bin/tsc');

rmSync(dist, { recursive: true, force: true });
execFileSync(process.execPath, [tsc, '-p', join(root, 'tsconfig.build.json')], {
  stdio: 'inherit',
});

const RELATIVE = /(\bfrom\s+|\bimport\s*\(\s*)(['"])(\.\.?\/[^'"]+?)\2/g;
for (const file of readdirSync(dist)) {
  if (!/\.(js|d\.ts)$/.test(file)) continue;
  const path = join(dist, file);
  const text = readFileSync(path, 'utf8');
  const fixed = text.replace(RELATIVE, (_m, lead, quote, spec) =>
    /\.(js|json)$/.test(spec)
      ? `${lead}${quote}${spec}${quote}`
      : `${lead}${quote}${spec}.js${quote}`,
  );
  if (fixed !== text) writeFileSync(path, fixed);
}
