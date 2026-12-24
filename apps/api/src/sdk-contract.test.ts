// The TypeScript SDK's client against the OpenAPI document (D-186): every operation the SDK
// calls exists in /v1/openapi.json with the same method, path and operationId, so the client
// cannot drift from the routes.

import { createLogger } from '@weir/telemetry';
import { API_OPERATIONS } from '@weirlabs/sdk';
import { describe, expect, it } from 'vitest';
import { buildServer } from './server';

describe('@weirlabs/sdk client and /v1/openapi.json', () => {
  it('calls only operations the API documents, with the same method and path', async () => {
    const app = await buildServer({ logger: createLogger({ serviceName: 'sdk', level: 'warn' }) });
    try {
      const res = await app.inject({ url: '/v1/openapi.json' });
      const doc = res.json() as {
        paths: Record<string, Record<string, { operationId?: string }>>;
      };
      for (const op of API_OPERATIONS) {
        expect(
          doc.paths[op.path]?.[op.method.toLowerCase()]?.operationId,
          `${op.method} ${op.path}`,
        ).toBe(op.operationId);
      }
    } finally {
      await app.close();
    }
  });
});
