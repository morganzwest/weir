// The website's API reference is generated from a copy of /v1/openapi.json (D-216). This fails when
// a route's schema changes and the copy was not refreshed with `pnpm openapi:export`.

import { readFileSync } from 'node:fs';
import { createLogger } from '@weir/telemetry';
import { describe, expect, it } from 'vitest';
import { OPENAPI_SNAPSHOT } from './openapi-snapshot';
import { buildServer } from './server';

describe("the website's copy of /v1/openapi.json", () => {
  it('matches the document the API serves', async () => {
    const app = await buildServer({
      logger: createLogger({ serviceName: 'openapi', level: 'warn' }),
    });
    try {
      const res = await app.inject({ url: '/v1/openapi.json' });
      const snapshot: unknown = JSON.parse(readFileSync(OPENAPI_SNAPSHOT, 'utf8'));
      expect(snapshot, 'run: pnpm --filter @weir/app-api openapi:export').toEqual(res.json());
    } finally {
      await app.close();
    }
  });
});
