import { describe, expect, it } from 'vitest';
import { GET } from './route';

describe('GET /health', () => {
  it('returns 200 with the service status and no caching', async () => {
    const response = await GET();
    expect(response.status).toBe(200);
    expect(response.headers.get('cache-control')).toBe('no-store');
    expect(await response.json()).toEqual({ status: 'ok', service: 'web' });
  });
});
