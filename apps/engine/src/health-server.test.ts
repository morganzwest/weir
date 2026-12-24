import type { AddressInfo } from 'node:net';
import { afterEach, describe, expect, it } from 'vitest';
import { close, createHealthServer, listen } from './health-server';

let healthy = true;
const server = createHealthServer({ service: 'engine', isHealthy: () => healthy });

const url = async (path: string) => {
  if (!server.listening) await listen(server, 0, '127.0.0.1');
  const { port } = server.address() as AddressInfo;
  return `http://127.0.0.1:${port}${path}`;
};

afterEach(() => {
  healthy = true;
});

describe('engine health endpoint', () => {
  it('returns 200 when healthy', async () => {
    const response = await fetch(await url('/health'));
    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({ status: 'ok', service: 'engine' });
  });

  it('returns 503 when not healthy', async () => {
    healthy = false;
    const response = await fetch(await url('/health'));
    expect(response.status).toBe(503);
    expect(await response.json()).toEqual({ status: 'unavailable', service: 'engine' });
  });

  it('answers other paths with a 404 problem', async () => {
    const response = await fetch(await url('/jobs'));
    expect(response.status).toBe(404);
    expect(response.headers.get('content-type')).toMatch(/^application\/problem\+json/);
    expect(await response.json()).toMatchObject({ code: 'not_found', status: 404 });
  });

  it('closes cleanly', async () => {
    await url('/health');
    await close(server);
    expect(server.listening).toBe(false);
  });
});
