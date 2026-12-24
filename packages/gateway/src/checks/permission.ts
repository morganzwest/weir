// FR-22 #3 Permission (D-41, D-115): deprecated contracts are refused for every source; agents may
// publish only contracts they are granted; API and MCP keys need `contracts:call` (and the
// contract in their allow-list) for contract events and `events:write` for other events; MCP
// clients authorised through OAuth (D-265) need an active grant with `contracts:call` and may
// publish contracts only. Other sources were authorised where they were configured (console role,
// published flow, signed webhook, scheduler), so they pass once Authentication bound them.

import type { EventSourceKind } from '@weir/schemas';
import type { CheckContext, CheckOutcome } from '../types';
import { PLAYGROUND_DETAIL } from './authentication';

const pass = (d: string): CheckOutcome => ({ ok: true, d });
const deny = (d: string): CheckOutcome => ({ ok: false, d, reason: `Permission denied: ${d}` });

const TRUSTED: Record<Exclude<EventSourceKind, 'agent' | 'api' | 'mcp'>, string> = {
  human: 'Signed-in console user',
  flow: 'Published flow, workspace scope',
  webhook: 'Signed webhook, HMAC verified',
  channel: 'Signed channel webhook',
  schedule: 'Platform scheduler',
};

async function checkAgent({ event, contract, facts }: CheckContext): Promise<CheckOutcome> {
  if (!contract) {
    return {
      ok: false,
      d: 'Agents can only publish through contracts',
      reason: 'Agent tried to publish an event that is not a contract',
    };
  }
  const agent = event.source.label;
  // Authentication already required an agent ID bound to the agent runtime (D-78).
  const granted =
    event.source.id !== undefined && (await facts.agentHasContract(event.source.id, contract.id));
  return granted
    ? pass(`${agent} is granted ${contract.name}`)
    : deny(`${agent} is not granted ${contract.name}`);
}

async function checkKey({ event, contract, facts, now }: CheckContext): Promise<CheckOutcome> {
  const key = event.source.id ? await facts.apiKey(event.source.id) : null;
  if (key?.status !== 'active') return deny('The API key is no longer active');
  if (key.expiresAt !== null && Date.parse(key.expiresAt) <= now.getTime()) {
    return deny('The API key has expired');
  }
  const viaMcp = event.source.kind === 'mcp';
  if (!contract) {
    if (!key.scopes.includes('events:write')) return deny('API key lacks the events:write scope');
    return pass(viaMcp ? 'MCP client token' : 'API key with events:write');
  }
  if (!key.scopes.includes('contracts:call')) return deny('API key lacks the contracts:call scope');
  if (key.contractNames !== null && !key.contractNames.includes(contract.name)) {
    return deny(`This API key may not call ${contract.name}`);
  }
  return pass(viaMcp ? 'MCP client token' : 'API key with contracts:call');
}

/** D-265: an MCP client a person authorised through OAuth, acting as that person. */
async function checkGrant({ event, contract, facts }: CheckContext): Promise<CheckOutcome> {
  const grant = event.source.id ? await facts.oauthGrant(event.source.id) : null;
  if (grant?.status !== 'active') return deny('The MCP client’s access was revoked');
  if (!contract) return deny('MCP clients authorised through OAuth can only call contracts');
  if (!grant.scopes.includes('contracts:call')) {
    return deny('The MCP client was not given the contracts:call scope');
  }
  return pass('MCP client authorised through OAuth, contracts:call');
}

/**
 * D-345: the Weir CLI acting as a person. API v1 already narrowed the session's scopes to what the
 * person's role can do; this re-checks that the grant is active and holds the scope.
 */
async function checkCliGrant({ event, contract, facts }: CheckContext): Promise<CheckOutcome> {
  const grant = event.source.id ? await facts.oauthGrant(event.source.id) : null;
  if (grant?.status !== 'active') return deny('The CLI session was signed out');
  const scope = contract ? 'contracts:call' : 'events:write';
  if (!grant.scopes.includes(scope))
    return deny(`The CLI session was not given the ${scope} scope`);
  return pass(`Weir CLI signed in by a person, ${scope}`);
}

/** Grants are `ogr_` IDs; keys are `key_` IDs. */
const isGrantSource = (id: string | undefined) => id?.startsWith('ogr_') === true;

export async function checkPermission(context: CheckContext): Promise<CheckOutcome> {
  const { event, contract } = context;
  if (contract?.status === 'deprecated') return deny(`${contract.name} is deprecated`);
  switch (event.source.kind) {
    case 'agent':
      return checkAgent(context);
    case 'mcp':
      return isGrantSource(event.source.id) ? checkGrant(context) : checkKey(context);
    case 'api':
      return isGrantSource(event.source.id) ? checkCliGrant(context) : checkKey(context);
    case 'channel':
      // D-124: a person in the Playground (Authentication bound the user ID to the session), or
      // a signed channel endpoint.
      return pass(
        event.source.id?.startsWith('usr_') ? PLAYGROUND_DETAIL : TRUSTED[event.source.kind],
      );
    default:
      return pass(TRUSTED[event.source.kind]);
  }
}
