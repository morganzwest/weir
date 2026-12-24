// The webchat channel adapter (D-106, D-123): an outbound message is a `conversation_messages` row
// of the conversation named by `to`, written in its own transaction in the sender's tenant (a
// message step's run, or an agent turn). One
// row per workspace and side-effect key: a repeated attempt finds the first row and sends nothing.
// T3.10 adds inbound messages and live delivery to the widget.

import { conversationMessages, newId, withTenant } from '@weir/db';
import { and, eq } from 'drizzle-orm';
import { type ChannelAdapter, ChannelError } from './types';

const ENGINE_ACTOR = { kind: 'system', id: 'engine', label: 'Engine' } as const;

/** Longest conversation ID the store accepts (database check). */
const CONVERSATION_ID_MAX = 200;

export function createWebchatAdapter(): ChannelAdapter {
  return {
    channel: 'webchat',
    async send(message) {
      if (message.to.length > CONVERSATION_ID_MAX) {
        throw new ChannelError('The conversation ID is longer than 200 characters.', {
          retryable: false,
        });
      }
      const { orgId, workspaceId } = message.tenant;
      return withTenant({ orgId, workspaceIds: [workspaceId], actor: ENGINE_ACTOR }, async (tx) => {
        const [inserted] = await tx
          .insert(conversationMessages)
          .values({
            id: newId('msg'),
            orgId,
            workspaceId,
            conversationId: message.to,
            channel: 'webchat',
            direction: 'outbound',
            body: message.text,
            runId: message.runId ?? null,
            nodeId: message.nodeId ?? null,
            turnId: message.turnId ?? null,
            idempotencyKey: message.idempotencyKey,
            test: message.test,
            sentAt: message.now.toISOString(),
          })
          .onConflictDoNothing({
            target: [conversationMessages.workspaceId, conversationMessages.idempotencyKey],
          })
          .returning({ id: conversationMessages.id });
        if (inserted) return { messageId: inserted.id, duplicate: false };
        const [existing] = await tx
          .select({ id: conversationMessages.id })
          .from(conversationMessages)
          .where(
            and(
              eq(conversationMessages.workspaceId, workspaceId),
              eq(conversationMessages.idempotencyKey, message.idempotencyKey),
            ),
          );
        if (!existing) throw new Error('The stored message could not be found.');
        return { messageId: existing.id, duplicate: true };
      });
    },
  };
}
