// Knowledge (T3.6, SPEC FR-50, FR-51, FR-54, prototype agents-pages §6, D-121). The server renders
// the workspace's sources with their files and readers, and the embedding model card; the client
// view keeps them live while sources index and offers add, re-index and remove to roles with
// `knowledge:write`, and the embedding model to `providers:manage` (the services check again).

import { can } from '@weir/auth';
import { knowledgeEmbeddingView, listKnowledgeSources } from '@weir/core';
import type { Metadata } from 'next';
import { getTenantContext } from '../../../../server/tenant-context';
import { KnowledgeView } from './knowledge-view';

export const metadata: Metadata = { title: 'Knowledge' };

export default async function KnowledgePage({ params }: PageProps<'/[org]/[ws]/knowledge'>) {
  const ctx = await getTenantContext(params);
  const [rows, embedding] = await Promise.all([
    listKnowledgeSources(ctx, ctx.workspace.id),
    knowledgeEmbeddingView(ctx, ctx.workspace.id),
  ]);
  const { org, ws } = await params;
  return (
    <KnowledgeView
      params={{ org, ws }}
      workspaceId={ctx.workspace.id}
      canWrite={can(ctx, 'knowledge:write')}
      canManageProviders={can(ctx, 'providers:manage')}
      initialRows={rows}
      initialEmbedding={embedding}
      timeZone={ctx.org.timeZone}
    />
  );
}
