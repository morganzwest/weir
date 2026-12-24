// Microsoft Teams (D-219): an Adaptive Card posted to a Teams Workflows webhook ("Post to a channel
// when a webhook request is received"). The URL is checked against the Workflows hosts before every
// post, redirects are never followed, and Teams' answer is never read beyond its status.

import { parseTeamsWebhookUrl } from '@weir/schemas';
import { type CallOptions, callJson, IntegrationHttpError } from './http';

export interface TeamsCardInput {
  /** The bell's title, for example "Approval needed". */
  title: string;
  /** The bell's body, for example "Early check-in for 412 · Early check-in". */
  body: string;
  /** The workspace, so a channel shared by several workspaces stays readable. */
  workspaceName: string;
  /** Absolute link into the console; no button when null. */
  link: string | null;
}

/** The Workflows message: one Adaptive Card 1.4. */
export function teamsCard(input: TeamsCardInput): Record<string, unknown> {
  return {
    type: 'message',
    attachments: [
      {
        contentType: 'application/vnd.microsoft.card.adaptive',
        contentUrl: null,
        content: {
          $schema: 'http://adaptivecards.io/schemas/adaptive-card.json',
          type: 'AdaptiveCard',
          version: '1.4',
          body: [
            {
              type: 'TextBlock',
              text: input.title,
              weight: 'Bolder',
              size: 'Medium',
              wrap: true,
            },
            { type: 'TextBlock', text: input.body, wrap: true },
            {
              type: 'TextBlock',
              text: `Weir · ${input.workspaceName}`,
              isSubtle: true,
              size: 'Small',
              wrap: true,
            },
          ],
          ...(input.link
            ? { actions: [{ type: 'Action.OpenUrl', title: 'Open in Weir', url: input.link }] }
            : {}),
        },
      },
    ],
  };
}

/** Posts `card` to the webhook. Throws IntegrationHttpError (`retryable` for 429, 5xx, network). */
export async function postTeamsCard(
  webhookUrl: string,
  card: Record<string, unknown>,
  options: CallOptions = {},
): Promise<void> {
  const url = parseTeamsWebhookUrl(webhookUrl);
  if (!url) throw new IntegrationHttpError('rejected', 'The Teams webhook URL is not allowed.');
  await callJson({ method: 'POST', url: url.toString(), body: card }, 'Teams', {
    timeoutMs: 10_000,
    ...options,
  });
}
