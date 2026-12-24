'use server';

// Test retrieval on the Knowledge page (T3.7, SPEC FR-52, FR-53, D-122). Re-reads the tenant
// context from the session (D-88) and calls the core service, which checks the workspace, the
// question and the source, and runs the same hybrid retrieval agents get. The question is never
// logged; domain errors become `{ ok: false, error }` for the card.

import { testKnowledgeRetrieval } from '@weir/core';
import { isWeirError, RETRIEVAL_COPY, type RetrievalResult } from '@weir/schemas';
import { createLogger } from '@weir/telemetry';
import { z } from 'zod';
import { knowledgeRetrievalDeps } from '../server/model-providers';
import { getTenantContext, type TenantParams } from '../server/tenant-context';

export type TestRetrievalActionResult =
  | { ok: true; value: RetrievalResult }
  | { ok: false; code: 'not_found' | 'invalid' | 'unavailable' | 'failed'; error: string };

const logger = createLogger({ serviceName: 'weir-console' }).child({
  component: 'knowledge-retrieval-action',
});

const paramsSchema = z.strictObject({
  org: z.string().min(1).max(100),
  ws: z.string().min(1).max(100),
});

/** The top chunks for a question over one source (`sourceId`) or every source (null). */
export async function testRetrievalAction(
  rawParams: TenantParams,
  input: unknown,
): Promise<TestRetrievalActionResult> {
  const params = paramsSchema.safeParse(rawParams);
  if (!params.success) return { ok: false, code: 'not_found', error: 'Page not found.' };
  const ctx = await getTenantContext(params.data as TenantParams);
  try {
    const value = await testKnowledgeRetrieval(
      ctx,
      ctx.workspace.id,
      input,
      knowledgeRetrievalDeps(),
    );
    return { ok: true, value };
  } catch (error) {
    if (isWeirError(error)) {
      if (error.code === 'validation_failed') {
        return { ok: false, code: 'invalid', error: error.detail };
      }
      if (error.code === 'not_found') return { ok: false, code: 'not_found', error: error.detail };
      if (error.code === 'provider_error') {
        // The provider's own fixed copy names it and the fix (R5, D-213); never provider text.
        return {
          ok: false,
          code: 'unavailable',
          error: error.detail || RETRIEVAL_COPY.unavailable,
        };
      }
    }
    logger.error(
      {
        action: 'test-retrieval',
        orgId: ctx.org.id,
        workspaceId: ctx.workspace.id,
        err: error instanceof Error ? { name: error.name } : {},
      },
      'test retrieval failed',
    );
    return { ok: false, code: 'failed', error: 'Something went wrong. Try again in a moment.' };
  }
}
