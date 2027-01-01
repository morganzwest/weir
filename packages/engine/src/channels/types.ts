// Message channels (SPEC §6.3 message, §7.3, D-106, D-123): how a message step or an agent turn
// delivers text. An adapter is the side-effect boundary: it receives the side-effect key
// (`runId:nodeId:firstAttempt` for a step, `turn:<turnId>` for a turn) and must deliver at most once
// per key (or document why it cannot).

import type { AgentTurnId, OrgId, RunId, WorkspaceId } from '@weir/db';

/** Channels that deliver; `conversation` in a step resolves to one of these. */
const DELIVERY_CHANNELS = ['webchat', 'hubspot', 'sms', 'whatsapp', 'email'] as const;
export type DeliveryChannel = (typeof DELIVERY_CHANNELS)[number];

/** Names used in step copy (sentence case inside sentences). */
export const CHANNEL_LABELS: Readonly<Record<DeliveryChannel, string>> = {
  webchat: 'web chat',
  hubspot: 'HubSpot',
  sms: 'SMS',
  whatsapp: 'WhatsApp',
  email: 'email',
};

export interface ChannelMessage {
  tenant: { orgId: OrgId; workspaceId: WorkspaceId };
  /** Rendered recipient: a conversation ID, phone number or address, per channel. */
  to: string;
  text: string;
  idempotencyKey: string;
  /** The message step that sent it: both set, or neither (then `turnId`). */
  runId?: RunId;
  nodeId?: string;
  /** The agent turn that replied (D-123). */
  turnId?: AgentTurnId;
  /**
   * D-237: the HubSpot connection and channel account a WhatsApp, SMS or email step chose; none
   * chosen means the oldest active connection with the channel, and any of its accounts.
   */
  via?: { connectionId?: string; channelAccountId?: string };
  /** D-241: links to files in the HubSpot account to attach (WhatsApp, SMS and email steps). */
  attachments?: readonly string[];
  test: boolean;
  now: Date;
  signal: AbortSignal;
}

export interface ChannelDelivery {
  messageId: string;
  /** True when this key had already been delivered; nothing was sent again. */
  duplicate: boolean;
}

export interface ChannelAdapter {
  readonly channel: DeliveryChannel;
  send(message: ChannelMessage): Promise<ChannelDelivery>;
}

export type ChannelRegistry = Readonly<Partial<Record<DeliveryChannel, ChannelAdapter>>>;

/** A delivery failure; `message` is shown on the step (no recipient, no text). */
export class ChannelError extends Error {
  override readonly name = 'ChannelError';
  readonly retryable: boolean;

  constructor(message: string, options: { retryable: boolean }) {
    super(message);
    this.retryable = options.retryable;
  }
}
