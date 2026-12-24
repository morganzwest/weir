import { afterEach, describe, expect, it, vi } from 'vitest';
import type { ConnectionResolver } from '../connection-store';
import type { HttpRequest, HttpResponse } from '../http/transport';
import { stepContext, stepDeps, stepNode } from '../test/step-fixtures';

afterEach(() => {
  vi.unstubAllEnvs();
  vi.resetModules();
});

describe('handler registry (D-104, D-110)', () => {
  it('reads no environment when the module is imported', async () => {
    vi.stubEnv('WEIR_EGRESS_PRIVATE_HOSTS', '10.0.0.1');
    vi.resetModules();
    const module = await import('./index');
    expect(typeof module.createHandlerRegistry).toBe('function');
    // A cold import of every handler (the agent step's included) is slow under turbo's parallel load.
  }, 20_000);

  it('builds the http handler from the transport and connections it is given', async () => {
    const { createHandlerRegistry } = await import('./index');
    const requests: HttpRequest[] = [];
    const transport = {
      async send(request: HttpRequest): Promise<HttpResponse> {
        requests.push(request);
        return { status: 200, headers: {}, body: '' };
      },
    };
    const connections: ConnectionResolver = { resolve: async () => null };
    const registry = createHandlerRegistry({}, { http: { transport, connections } });
    const http = registry.http;
    expect(http).toBeDefined();
    await http?.run(
      stepNode('http', { method: 'GET', url: 'https://api.example.com/ping', headers: {} }),
      stepContext(),
      stepDeps(),
    );
    expect(requests).toHaveLength(1);
  });

  it('lets overrides replace built-in handlers', async () => {
    const { createHandlerRegistry } = await import('./index');
    const { conditionHandler } = await import('./condition');
    const registry = createHandlerRegistry({ emit: conditionHandler as never });
    expect(registry.emit).toBe(conditionHandler);
  });
});
