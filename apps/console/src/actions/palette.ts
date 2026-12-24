'use server';

// Command palette search (T6.5, FR-123, CONVENTIONS §8, D-88): re-reads the tenant context from the
// session, validates the input and searches the request's workspace. The query is never logged.

import { type PaletteSearchResults, searchPalette } from '@weir/core';
import { createLogger } from '@weir/telemetry';
import { z } from 'zod';
import { getTenantContext, type TenantParams } from '../server/tenant-context';

const logger = createLogger({ serviceName: 'weir-console' }).child({ component: 'palette-action' });

const inputSchema = z.strictObject({
  params: z.strictObject({ org: z.string().min(1).max(100), ws: z.string().min(1).max(100) }),
  query: z.string().max(200),
});

export type PaletteSearchResult =
  | { ok: true; value: PaletteSearchResults }
  | { ok: false; error: string };

export async function searchPaletteAction(
  params: TenantParams,
  query: string,
): Promise<PaletteSearchResult> {
  const input = inputSchema.safeParse({ params, query });
  if (!input.success) return { ok: false, error: 'Search could not run.' };
  const ctx = await getTenantContext(input.data.params as TenantParams);
  try {
    return { ok: true, value: await searchPalette(ctx, input.data.query) };
  } catch (error) {
    logger.error(
      {
        orgId: ctx.org.id,
        workspaceId: ctx.workspace.id,
        queryLength: input.data.query.length,
        err: error instanceof Error ? { name: error.name } : {},
      },
      'palette search failed',
    );
    return { ok: false, error: 'Search could not run. Try again in a moment.' };
  }
}
