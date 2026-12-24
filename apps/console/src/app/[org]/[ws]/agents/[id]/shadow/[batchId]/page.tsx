// A Shadow batch (D-323): many handled HubSpot tickets replayed against one agent version, with
// one score. Reading it needs `events:read` (it shows ticket subjects and the judge's whys); the
// client view polls while tickets are read or replies written, and offers "Run these tickets
// again" with `agents:write`.

import { can } from '@weir/auth';
import { getShadowBatch } from '@weir/core';
import { isWeirError, SHADOW_BATCH_COPY } from '@weir/schemas';
import { Button } from '@weir/ui';
import { Ghost } from 'lucide-react';
import type { Metadata } from 'next';
import Link from 'next/link';
import { cache } from 'react';
import { BreadcrumbLabel } from '../../../../../../../components/shell/breadcrumb-label';
import { workspaceBase } from '../../../../../../../lib/console-nav';
import { getTenantContext } from '../../../../../../../server/tenant-context';
import { BatchView } from './batch-view';

const loadBatch = cache(async (org: string, ws: string, batchId: string) => {
  const ctx = await getTenantContext({ org, ws });
  if (!can(ctx, 'events:read')) return null;
  try {
    return await getShadowBatch(ctx, ctx.workspace.id, batchId);
  } catch (error) {
    if (isWeirError(error) && (error.code === 'not_found' || error.code === 'forbidden')) {
      return null;
    }
    throw error;
  }
});

export async function generateMetadata({
  params,
}: PageProps<'/[org]/[ws]/agents/[id]/shadow/[batchId]'>): Promise<Metadata> {
  const { org, ws, batchId } = await params;
  const batch = await loadBatch(org, ws, batchId);
  return { title: batch ? `${batch.agentName} shadow batch` : SHADOW_BATCH_COPY.notFound };
}

export default async function ShadowBatchRoute({
  params,
}: PageProps<'/[org]/[ws]/agents/[id]/shadow/[batchId]'>) {
  const ctx = await getTenantContext(params);
  const { org, ws, id, batchId } = await params;
  const base = workspaceBase(ctx.org.slug, ctx.workspace.id);
  const batch = await loadBatch(org, ws, batchId);
  if (!batch || batch.agentId !== id) {
    return (
      <div className="flex flex-col items-center justify-center gap-2 rounded-[10px] border border-dashed px-5 py-12 text-center">
        <Ghost aria-hidden="true" className="mb-1 size-7 text-muted-foreground" />
        <h1 className="font-semibold text-[15px] tracking-[-0.02em]">
          {SHADOW_BATCH_COPY.notFound}
        </h1>
        <p className="max-w-[380px] text-[13.5px] text-muted-foreground">
          It may have been deleted with its runs after the workspace's transcript days.
        </p>
        <div className="mt-2">
          <Button asChild>
            <Link href={`${base}/agents/${id}`}>Back to the agent</Link>
          </Button>
        </div>
      </div>
    );
  }
  return (
    <>
      <BreadcrumbLabel label={`${batch.agentName} · shadow batch`} />
      <BatchView
        params={{ org, ws }}
        base={base}
        workspaceId={ctx.workspace.id}
        canWrite={can(ctx, 'agents:write')}
        initialBatch={batch}
      />
    </>
  );
}
