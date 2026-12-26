// Writes the API's OpenAPI document (GET /v1/openapi.json) to apps/api/openapi.json, which the
// published API reference is generated from (D-216). Run after changing a route's schema, then commit the result:
//
//   pnpm --filter @weir/app-api openapi:export
//
// src/openapi-snapshot.test.ts fails while the committed copy differs from the live document.

import { writeFileSync } from 'node:fs';
import { createLogger } from '@weir/telemetry';
import { OPENAPI_SNAPSHOT } from '../src/openapi-snapshot';
import { buildServer } from '../src/server';

const app = await buildServer({ logger: createLogger({ serviceName: 'openapi', level: 'warn' }) });
try {
  const res = await app.inject({ url: '/v1/openapi.json' });
  writeFileSync(OPENAPI_SNAPSHOT, `${JSON.stringify(res.json(), null, 2)}\n`);
  process.stdout.write(`openapi:export: wrote ${OPENAPI_SNAPSHOT.pathname}\n`);
} finally {
  await app.close();
}
