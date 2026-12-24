import { span } from '@weir/telemetry';

// Never prerendered or cached: the probe must reach the running server.
export const dynamic = 'force-dynamic';

/** Liveness probe for Docker, Caddy and the deploy script. No auth, no database access. */
export async function GET(): Promise<Response> {
  return span('web.health', {}, () =>
    Response.json({ status: 'ok', service: 'web' }, { headers: { 'cache-control': 'no-store' } }),
  );
}
