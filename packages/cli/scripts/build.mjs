// Builds the publishable package: tsc emits ESM and declarations to dist (with subfolders), then
// relative specifiers get their `.js` extension, which Node's ESM loader and NodeNext types need,
// and dist/bin.js gets its shebang so npm can link it as the `weir` command.
// The workspace imports the TypeScript sources directly (package.json `exports`).

import { execFileSync } from 'node:child_process';
import { chmodSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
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

/** Every file under `dir`, depth first. */
function files(dir) {
  return readdirSync(dir).flatMap((name) => {
    const path = join(dir, name);
    return statSync(path).isDirectory() ? files(path) : [path];
  });
}

const RELATIVE = /(\bfrom\s+|\bimport\s*\(\s*)(['"])(\.\.?\/[^'"]+?)\2/g;
for (const path of files(dist)) {
  if (!/\.(js|d\.ts)$/.test(path)) continue;
  const text = readFileSync(path, 'utf8');
  const fixed = text.replace(RELATIVE, (_m, lead, quote, spec) => {
    if (/\.(js|json)$/.test(spec)) return `${lead}${quote}${spec}${quote}`;
    // A specifier naming a folder (`./auth`) is not used; every import names a file.
    return `${lead}${quote}${spec}.js${quote}`;
  });
  if (fixed !== text) writeFileSync(path, fixed);
}

const bin = join(dist, 'bin.js');
const text = readFileSync(bin, 'utf8');
if (!text.startsWith('#!')) writeFileSync(bin, `#!/usr/bin/env node\n${text}`);
chmodSync(bin, 0o755);
