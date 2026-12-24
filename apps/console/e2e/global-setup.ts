// Compiles every console route once before the first test (D-141). `next dev` compiles a page or
// route handler on its first request; under a parallel run that first request (a sidebar link, the
// ledger entry route, the UI kit page) took longer than the assertion waiting on it, and a
// compile finishing could reload pages other workers had open. Playwright starts the web servers
// before this runs, so the requests below meet the same `next dev` the tests use. Signed-out
// requests are enough: the route still compiles before its layout redirects to sign-in.

import { readdirSync } from 'node:fs';
import { join, relative, sep } from 'node:path';
import { fileURLToPath } from 'node:url';
import type { FullConfig } from '@playwright/test';

const appDir = fileURLToPath(new URL('../src/app', import.meta.url));
const ROUTE_FILE = /^(page|route)\.tsx?$/;
const PLACEHOLDER_WS = `ws_${'0'.repeat(26)}`;

function routeFiles(dir: string): string[] {
  return readdirSync(dir, { withFileTypes: true }).flatMap((entry) => {
    const path = join(dir, entry.name);
    if (entry.isDirectory()) return entry.name.startsWith('_') ? [] : routeFiles(path);
    return ROUTE_FILE.test(entry.name) ? [path] : [];
  });
}

/** `src/app/[org]/[ws]/runs/[id]/page.tsx` -> `/warmup/ws_000…/runs/1`. */
export function urlPathFor(file: string): string {
  const segments = relative(appDir, file).split(sep).slice(0, -1);
  const path = segments
    .filter((segment) => !/^\(.+\)$/.test(segment))
    .map((segment) => {
      if (segment === '[org]') return 'warmup';
      if (segment === '[ws]') return PLACEHOLDER_WS;
      if (segment.startsWith('[')) return '1';
      return decodeURIComponent(segment);
    })
    .join('/');
  return `/${path}`;
}

export default async function globalSetup(config: FullConfig) {
  const baseURL = config.projects[0]?.use.baseURL;
  if (!baseURL || process.env.WEB_E2E_BASE_URL) return;
  const paths = [...new Set(routeFiles(appDir).map(urlPathFor))].sort();
  const started = Date.now();
  // A few at a time: `next dev` compiles them in parallel without starving itself.
  const queue = [...paths];
  await Promise.all(
    Array.from({ length: 4 }, async () => {
      for (let path = queue.shift(); path !== undefined; path = queue.shift()) {
        const response = await fetch(new URL(path, baseURL), {
          redirect: 'manual',
          signal: AbortSignal.timeout(180_000),
        });
        await response.arrayBuffer();
        // A 5xx still compiled the route; the test that visits it reports the real failure.
        if (response.status >= 500) {
          process.stdout.write(`Warm-up: ${path} answered HTTP ${response.status}.\n`);
        }
      }
    }),
  );
  process.stdout.write(
    `Compiled ${paths.length} console routes in ${Math.round((Date.now() - started) / 1000)} s.\n`,
  );
}
