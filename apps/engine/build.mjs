import { buildNodeApp } from '@weir/config/esbuild/node-app';

await buildNodeApp({
  entryPoints: ['src/main.ts', 'src/cancel-unfinished.ts', 'src/read-document.ts'],
});
