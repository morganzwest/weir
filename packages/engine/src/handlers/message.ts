// Message step (SPEC §6.3 message, §7.3, D-106): renders the recipient and the text and hands them
// to the channel's adapter with the side-effect key. `conversation` replies on the conversation's
// own channel: HubSpot for `hubspot-` conversations (D-218), else web chat. WhatsApp, SMS and email
// go through HubSpot, with the connection and channel account the step chose (D-237), and may attach
// files in the HubSpot account by link (D-241). Channels without a connected provider fail the step
// rather than pretend delivery. Logs never contain the recipient or the text.

import {
  attachmentLinkProblem,
  conversationChannel,
  isHubspotSendChannel,
  type MessageChannel,
  renderTemplateText,
  type TemplateWarning,
} from '@weir/schemas';
import {
  CHANNEL_LABELS,
  type ChannelDelivery,
  ChannelError,
  type ChannelRegistry,
  type DeliveryChannel,
} from '../channels';
import type { StepHandlerEntry, StepLogInput, StepOutcome } from '../types';

const MESSAGE_TIMEOUT_MS = 30_000;
/** Same limit as the message template (FLOW_LIMITS.messageMax) and the store. */
const MESSAGE_MAX_LENGTH = 4000;

export const MESSAGE_COPY = {
  noRecipient: 'The message has no recipient.',
  empty: 'The message is empty.',
  tooLong: 'The message is longer than 4,000 characters after filling in the values.',
  noProvider: (label: string) => `No ${label} provider is connected, so the message was not sent.`,
  unavailable: (label: string) => `The ${label} channel did not answer. The step will try again.`,
  sent: (label: string) => `Sent on ${label}`,
  duplicate: 'Already sent by this attempt before an interruption; kept the first message',
  /** D-241. */
  attachment: (n: number) =>
    `Attachment ${n} is not an https link to a file in HubSpot after filling in the values.`,
} as const;

/** `conversation` replies where the conversation lives: HubSpot or web chat (D-106, D-218). */
function deliveryChannel(channel: MessageChannel, recipient: string): DeliveryChannel {
  return channel === 'conversation' ? conversationChannel(recipient) : channel;
}

/** D-237: the HubSpot connection and channel account a WhatsApp, SMS or email step chose. */
function viaOf(cfg: {
  channel: MessageChannel;
  hubspotConnectionId?: string | undefined;
  channelAccountId?: string | undefined;
}) {
  if (cfg.channel !== 'whatsapp' && cfg.channel !== 'sms' && cfg.channel !== 'email') return {};
  if (!cfg.hubspotConnectionId && !cfg.channelAccountId) return {};
  return {
    via: {
      ...(cfg.hubspotConnectionId ? { connectionId: cfg.hubspotConnectionId } : {}),
      ...(cfg.channelAccountId ? { channelAccountId: cfg.channelAccountId } : {}),
    },
  };
}

const warningLogs = (warnings: readonly TemplateWarning[]): StepLogInput[] => {
  const byPath = new Map(warnings.map((w) => [w.path, w]));
  return [...byPath.values()].map((w) => ({ level: 'warn', msg: w.message }));
};

/** The message step handler over `channels` (CONVENTIONS §7: no database writes of its own). */
export function createMessageHandler(channels: ChannelRegistry): StepHandlerEntry<'message'> {
  return {
    timeoutMs: () => MESSAGE_TIMEOUT_MS,
    async run(node, context, deps): Promise<StepOutcome> {
      const { cfg } = node;
      const to = renderTemplateText(cfg.to, context.template);
      const text = renderTemplateText(cfg.template, context.template);
      const recipient = to.value.trim();
      const channel = deliveryChannel(cfg.channel, recipient);
      const label = CHANNEL_LABELS[channel];
      // D-241: only WhatsApp, SMS and email steps attach files (links to files in HubSpot).
      const files = isHubspotSendChannel(cfg.channel)
        ? (cfg.attachments ?? []).map((link) => renderTemplateText(link, context.template))
        : [];
      const attachments = files.map((file) => file.value.trim());
      const input = {
        channel: cfg.channel,
        deliveredOn: channel,
        to: recipient,
        text: text.value,
        // How many, not the links: a link to a private file may carry its own access token.
        ...(attachments.length > 0 ? { attachments: attachments.length } : {}),
      };
      const logs = warningLogs([
        ...to.warnings,
        ...text.warnings,
        ...files.flatMap((file) => file.warnings),
      ]);
      const fail = (error: string, retryable: boolean): StepOutcome => ({
        kind: 'failed',
        error,
        retryable,
        input,
        logs,
      });

      if (recipient === '') return fail(MESSAGE_COPY.noRecipient, false);
      if (text.value.trim() === '') return fail(MESSAGE_COPY.empty, false);
      if (text.value.length > MESSAGE_MAX_LENGTH) return fail(MESSAGE_COPY.tooLong, false);
      const badLink = attachments.findIndex((link) => attachmentLinkProblem(link) !== null);
      if (badLink !== -1) return fail(MESSAGE_COPY.attachment(badLink + 1), false);
      const adapter = channels[channel];
      if (!adapter) return fail(MESSAGE_COPY.noProvider(label), false);

      let delivery: ChannelDelivery;
      try {
        delivery = await adapter.send({
          tenant: { orgId: context.run.orgId, workspaceId: context.run.workspaceId },
          to: recipient,
          text: text.value,
          idempotencyKey: deps.idempotencyKey,
          runId: context.run.id,
          nodeId: node.id,
          ...viaOf(cfg),
          ...(attachments.length > 0 ? { attachments } : {}),
          test: context.run.test,
          now: deps.clock.now(),
          signal: deps.signal,
        });
      } catch (error) {
        if (error instanceof ChannelError) return fail(error.message, error.retryable);
        deps.logger?.error(
          { err: error, runId: context.run.id, channel },
          'message channel failed',
        );
        return fail(MESSAGE_COPY.unavailable(label), true);
      }

      return {
        kind: 'completed',
        output: { delivered: true, channel, messageId: delivery.messageId },
        input,
        logs: [
          ...logs,
          {
            level: 'info',
            msg: delivery.duplicate ? MESSAGE_COPY.duplicate : MESSAGE_COPY.sent(label),
          },
        ],
      };
    },
  };
}
