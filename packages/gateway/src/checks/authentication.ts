// FR-22 #1 Authentication (D-78): the edge verified a principal; the gateway checks that one was
// presented and that it is bound to the event's source, workspace and session user. A `channel`
// source is a signed channel endpoint, or the Playground's signed-in person (D-124).

import type { EventSourceKind } from '@weir/schemas';
import type { CheckContext, CheckOutcome, Principal } from '../types';

const fail = (d: string): CheckOutcome => ({ ok: false, d, reason: `Authentication failed: ${d}` });
const pass = (d: string): CheckOutcome => ({ ok: true, d });

const mismatch = (kind: EventSourceKind) => fail(`Credentials do not match the ${kind} source`);
const otherWorkspace = () => fail('Credentials are for another workspace');

/** The principal kind and, for internal ones, the service each source kind needs. */
const INTERNAL_SERVICE = {
  flow: 'flow',
  agent: 'agent',
  schedule: 'scheduler',
} as const satisfies Partial<Record<EventSourceKind, string>>;

const PASS_DETAIL: Record<EventSourceKind, string> = {
  human: 'Signed-in console user',
  api: 'API key',
  mcp: 'MCP client token',
  webhook: 'Signed webhook, HMAC verified',
  channel: 'Signed channel webhook',
  flow: 'Published flow, workspace scope',
  agent: 'Agent runtime',
  schedule: 'Platform scheduler',
};

/** A `channel` source bound to a console session (the Playground, D-124). */
export const PLAYGROUND_DETAIL = 'Signed-in console user in the playground';

/** A `channel` source that is a connected HubSpot account the engine polls (D-218). */
const HUBSPOT_DETAIL = 'HubSpot private app, polled by Weir';

/** D-350: a `channel` source that is a connected Stripe account's signed webhook call. */
const STRIPE_DETAIL = 'Stripe webhook, signature verified';
/** A `channel` source that is a connected Aircall company's webhook (D-351). */
const AIRCALL_DETAIL = 'Aircall webhook, token verified';

/** An `mcp` source that is an MCP client a person authorised through OAuth (D-265). */
const MCP_OAUTH_DETAIL = 'MCP client authorised by a person through OAuth';
const CLI_OAUTH_DETAIL = 'Weir CLI signed in by a person through OAuth';

const SUBJECT: Record<EventSourceKind, string> = {
  human: 'user',
  api: 'API key',
  mcp: 'API key',
  webhook: 'webhook',
  channel: 'webhook',
  flow: 'flow',
  agent: 'agent',
  schedule: 'schedule',
};

function bind({ tenant, event }: CheckContext, principal: Principal): CheckOutcome {
  const { source, workspaceId } = event;
  const different = () => fail(`Credentials belong to a different ${SUBJECT[source.kind]}`);
  switch (source.kind) {
    case 'human': {
      if (principal.kind !== 'session') return mismatch(source.kind);
      if (principal.userId !== source.id || principal.userId !== tenant.userId) return different();
      break;
    }
    case 'api':
    case 'mcp': {
      // D-265: an OAuth access token acts as the person who authorised the client, in one
      // workspace; the source is the grant.
      // D-345: a Weir CLI session acts the same way on API v1, with source kind `api`.
      if (principal.kind === 'oauth') {
        if (principal.workspaceId !== workspaceId) return otherWorkspace();
        if (principal.grantId !== source.id) return different();
        if (principal.userId !== tenant.userId)
          return fail('Credentials belong to a different user');
        return pass(source.kind === 'mcp' ? MCP_OAUTH_DETAIL : CLI_OAUTH_DETAIL);
      }
      if (principal.kind !== 'api_key' || principal.via !== source.kind) {
        return mismatch(source.kind);
      }
      if (principal.workspaceId !== workspaceId) return otherWorkspace();
      if (principal.keyId !== source.id) return different();
      break;
    }
    case 'webhook':
    case 'channel': {
      // D-124: the Playground sends guest messages as the signed-in person who typed them.
      if (source.kind === 'channel' && principal.kind === 'session') {
        if (principal.userId !== source.id || principal.userId !== tenant.userId) {
          return fail('Credentials belong to a different user');
        }
        return pass(PLAYGROUND_DETAIL);
      }
      // D-218: a HubSpot connection publishes its own guest messages and tickets; D-350: a Stripe
      // connection its own payment events; D-351: an Aircall connection its own call and contact
      // events.
      if (source.kind === 'channel' && principal.kind === 'integration') {
        if (principal.workspaceId !== workspaceId) return otherWorkspace();
        if (principal.connectionId !== source.id) return different();
        if (principal.integration === 'stripe') return pass(STRIPE_DETAIL);
        if (principal.integration === 'aircall') {
          if (!principal.connectionId.startsWith('acn_')) return different();
          return pass(AIRCALL_DETAIL);
        }
        if (!principal.connectionId.startsWith('hsc_')) return different();
        return pass(HUBSPOT_DETAIL);
      }
      if (principal.kind !== 'webhook') return mismatch(source.kind);
      if (principal.workspaceId !== workspaceId) return otherWorkspace();
      if (principal.webhookId !== source.id) return different();
      if (!principal.signatureVerified) return fail('Webhook signature was not verified');
      break;
    }
    case 'flow':
    case 'agent':
    case 'schedule': {
      if (principal.kind !== 'internal' || principal.service !== INTERNAL_SERVICE[source.kind]) {
        return mismatch(source.kind);
      }
      if (principal.workspaceId !== workspaceId) return otherWorkspace();
      // A schedule source may omit its ID; flows and agents never may.
      const optional = source.kind === 'schedule' && source.id === undefined;
      if (!optional && principal.id !== source.id) return different();
      break;
    }
  }
  return pass(PASS_DETAIL[source.kind]);
}

export function checkAuthentication(context: CheckContext): CheckOutcome {
  const { principal } = context.event;
  if (!principal) return fail('No credentials were presented');
  return bind(context, principal);
}
