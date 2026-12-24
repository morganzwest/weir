import type { FastifyPluginAsyncZod } from 'fastify-type-provider-zod';
import { z } from 'zod';

const healthResponseSchema = z.object({
  status: z.literal('ok'),
  service: z.literal('api'),
});

/** Liveness probe for Docker, Caddy and the deploy script. No auth, no database access. */
export const healthRoutes: FastifyPluginAsyncZod = async (app) => {
  app.get(
    '/health',
    { schema: { response: { 200: healthResponseSchema } } },
    async () => ({ status: 'ok', service: 'api' }) as const,
  );
};
