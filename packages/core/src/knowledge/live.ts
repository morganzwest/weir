// "Test connection" for live knowledge sources (prototype agents-pages §6, D-22, D-121, D-190):
// checks the stored configuration against the v1 record connectors. The connectors run inside
// the engine over fixtures (D-17), so the check never reads a record and writes nothing.
// Needs `knowledge:write`, like the other row actions.

import { authorize } from '@weir/auth/authz';
import {
  isId,
  type KnowledgeSourceId,
  knowledgeSources,
  type WorkspaceId,
  withTenant,
} from '@weir/db';
import {
  Conflict,
  checkLiveSourceConfig,
  KNOWLEDGE_COPY,
  LIVE_RECORD_CONNECTORS,
  NotFound,
} from '@weir/schemas';
import { span } from '@weir/telemetry';
import { and, eq, isNull } from 'drizzle-orm';
import { assertKnowledgeWorkspace, type KnowledgeActor } from './access';

export type LiveConnectionTest =
  | { healthy: true; plugin: string; connector: string; object: string }
  | { healthy: false; plugin: string; reason: string };

export async function testLiveKnowledgeSource(
  actor: KnowledgeActor,
  workspaceId: WorkspaceId,
  sourceId: string,
): Promise<LiveConnectionTest> {
  authorize(actor, 'knowledge:write');
  assertKnowledgeWorkspace(actor, workspaceId);
  if (!isId('ks', sourceId)) throw new NotFound(KNOWLEDGE_COPY.notFound);
  const { tenant } = actor;
  return span('knowledge.live.test', { orgId: tenant.orgId, workspaceId }, () =>
    withTenant(tenant, async (tx) => {
      const [source] = await tx
        .select({
          kind: knowledgeSources.kind,
          plugin: knowledgeSources.plugin,
          config: knowledgeSources.config,
        })
        .from(knowledgeSources)
        .where(
          and(
            eq(knowledgeSources.id, sourceId as KnowledgeSourceId),
            eq(knowledgeSources.workspaceId, workspaceId),
            isNull(knowledgeSources.deletedAt),
          ),
        );
      if (!source) throw new NotFound(KNOWLEDGE_COPY.notFound);
      if (source.kind !== 'live') throw new Conflict(KNOWLEDGE_COPY.notLive);
      const check = checkLiveSourceConfig(source.config);
      if (!check.ok) {
        return { healthy: false, plugin: source.plugin ?? 'Connector', reason: check.reason };
      }
      return {
        healthy: true,
        plugin: source.plugin ?? LIVE_RECORD_CONNECTORS[check.connector].label,
        connector: check.connector,
        object: check.object,
      };
    }),
  );
}
