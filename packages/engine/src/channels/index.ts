// Channel adapters for message steps and agent replies (D-106, D-218): web chat and HubSpot.
// WhatsApp, SMS and email steps deliver only through the workspace's HubSpot connection (D-237).

import { hubspotOAuthClientFromEnv } from '@weir/integrations';
import type { Vault } from '@weir/vault';
import { engineVaultFromEnv } from '../connection-store';
import { createHubspotAdapter, type HubspotAdapterOptions } from './hubspot';
import { createHubspotSendAdapter } from './hubspot-send';
import type { ChannelRegistry } from './types';
import { createWebchatAdapter } from './webchat';

export {
  CHANNEL_LABELS,
  type ChannelAdapter,
  type ChannelDelivery,
  ChannelError,
  type ChannelMessage,
  type ChannelRegistry,
  type DeliveryChannel,
} from './types';
export { createWebchatAdapter } from './webchat';

export interface ChannelRegistryOptions {
  /** Opens HubSpot tokens; defaults to the engine's vault from the environment. */
  vault?: Vault;
  /** Tests only: HubSpot's API. */
  hubspot?: Omit<HubspotAdapterOptions, 'vault'>;
}

/**
 * Web chat (stored in the conversation), HubSpot (sent into the thread, D-218), and WhatsApp, SMS
 * and email through HubSpot (D-237).
 */
export function createChannelRegistry(options: ChannelRegistryOptions = {}): ChannelRegistry {
  const hubspot = {
    vault: options.vault ?? engineVaultFromEnv(),
    // D-242: renews OAuth tokens (WEIR_HUBSPOT_CLIENT_ID and WEIR_HUBSPOT_CLIENT_SECRET).
    oauth: hubspotOAuthClientFromEnv(),
    ...options.hubspot,
  };
  return {
    webchat: createWebchatAdapter(),
    hubspot: createHubspotAdapter(hubspot),
    whatsapp: createHubspotSendAdapter('whatsapp', hubspot),
    sms: createHubspotSendAdapter('sms', hubspot),
    email: createHubspotSendAdapter('email', hubspot),
  };
}
