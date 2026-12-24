// Bundles the migration runner (packages/db/scripts/migrate.ts) into one self-contained ESM file
// for the weir-migrate image (infra/migrate/Dockerfile, T0.6). Unlike the app images, npm
// packages (drizzle-orm, pg) are bundled too, so the image needs no node_modules.
//
// Run from packages/config (which depends on esbuild):
//   node ../../infra/migrate/build.mjs <outfile>

import { createRequire } from 'node:module';
import { resolve } from 'node:path';

// Resolve esbuild from the working directory's package, not from this file's location.
const require = createRequire(resolve(process.cwd(), 'package.json'));
const { build } = require('esbuild');

const repoRoot = resolve(import.meta.dirname, '..', '..');
const outfile = process.argv[2] ?? resolve(repoRoot, 'infra', 'migrate', 'dist', 'migrate.mjs');

await build({
  entryPoints: [resolve(repoRoot, 'packages', 'db', 'scripts', 'migrate.ts')],
  outfile,
  bundle: true,
  platform: 'node',
  format: 'esm',
  target: 'node22',
  sourcemap: true,
  keepNames: true,
  legalComments: 'none',
  logLevel: 'info',
  // pg loads its optional native binding lazily; it is not installed.
  external: ['pg-native'],
  // CommonJS dependencies (pg) call require() for Node built-ins inside an ESM bundle.
  banner: {
    js: "import { createRequire as __weirCreateRequire } from 'node:module'; const require = __weirCreateRequire(import.meta.url);",
  },
});
