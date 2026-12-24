// Shared production build for the Node apps (api, engine, sandbox): one ESM bundle per app.
//
// Workspace packages (@weir/*) export TypeScript sources, so they are compiled into the bundle.
// Every other bare import (npm packages and Node built-ins) stays external and is loaded from the
// app's production node_modules at runtime (see the app Dockerfiles: `pnpm deploy --prod`).

import { build } from 'esbuild';

const WORKSPACE_SCOPE = '@weir/';
const WINDOWS_ABSOLUTE = /^[A-Za-z]:[\\/]/;

/** @type {import('esbuild').Plugin} */
const externalNpmPackages = {
  name: 'weir-external-npm-packages',
  setup(pluginBuild) {
    pluginBuild.onResolve({ filter: /^[^./]/ }, (args) => {
      if (args.kind === 'entry-point') return undefined;
      if (args.path.startsWith(WORKSPACE_SCOPE) || WINDOWS_ABSOLUTE.test(args.path)) {
        return undefined;
      }
      return { path: args.path, external: true };
    });
  },
};

/** @type {import('./node-app.d.mts').buildNodeApp} */
export async function buildNodeApp(options = {}) {
  const { entryPoints = ['src/main.ts'], outdir = 'dist' } = options;
  await build({
    entryPoints,
    outdir,
    bundle: true,
    platform: 'node',
    format: 'esm',
    target: 'node22',
    outExtension: { '.js': '.js' },
    sourcemap: true,
    // Keeps class names readable in logs and error.name (WeirError subclasses rely on it).
    keepNames: true,
    legalComments: 'none',
    logLevel: 'info',
    plugins: [externalNpmPackages],
  });
}
