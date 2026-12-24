// Builders for gateway unit tests. Not exported from the package.

import type { ApiKeyId, CorrelationId, EventId, OrgId, UserId, WorkspaceId } from '@weir/db';
import { DEFAULT_POLICY, type Policy } from '@weir/schemas';
import type { CheckContext, ContractFacts, GatewayFacts, PendingEvent } from './types';

const ORG = 'org_01h455vb4pex5vsknk084sn02q' as OrgId;
export const WS = 'ws_01h455vb4pex5vsknk084sn02q' as WorkspaceId;
export const OTHER_WS = 'ws_01h455vb4pex5vsknk084sn02r' as WorkspaceId;
export const USER = 'usr_01h455vb4pex5vsknk084sn02q' as UserId;
export const KEY = 'key_01h455vb4pex5vsknk084sn02q' as ApiKeyId;
export const EVT = 'evt_01h455vb4pex5vsknk084sn02q' as EventId;
export const NOW = new Date('2026-12-05T10:00:00.000Z');

function pendingEvent(patch: Partial<PendingEvent> = {}): PendingEvent {
  return {
    id: 'evt_01h455vb4pex5vsknk084sn03a' as EventId,
    workspaceId: WS,
    ts: NOW.toISOString(),
    name: 'guest.checkin.requested',
    data: {},
    source: { kind: 'human', id: USER, label: 'Sam Tester' },
    principal: { kind: 'session', userId: USER },
    correlationId: 'cor_01h455vb4pex5vsknk084sn02q' as CorrelationId,
    causationId: null,
    hop: 0,
    idempotencyKey: null,
    replayOf: null,
    test: false,
    meta: {},
    ...patch,
  };
}

const noFacts: GatewayFacts = {
  takeRateToken: async () => {
    throw new Error('takeRateToken should not be called');
  },
  returnRateToken: async () => {
    throw new Error('returnRateToken should not be called');
  },
  otherAgentsInChain: async () => {
    throw new Error('otherAgentsInChain should not be called');
  },
  findAcceptedByKey: async () => {
    throw new Error('findAcceptedByKey should not be called');
  },
  agentHasContract: async () => {
    throw new Error('agentHasContract should not be called');
  },
  apiKey: async () => {
    throw new Error('apiKey should not be called');
  },
  oauthGrant: async () => {
    throw new Error('oauthGrant should not be called');
  },
  agentBudget: async () => {
    throw new Error('agentBudget should not be called');
  },
};

export function checkContext(
  event: Partial<PendingEvent> = {},
  options: {
    policy?: Partial<Policy>;
    facts?: Partial<GatewayFacts>;
    userId?: UserId;
    contract?: ContractFacts | null;
  } = {},
): CheckContext {
  return {
    tenant: {
      orgId: ORG,
      workspaceIds: [WS],
      userId: options.userId ?? USER,
      actor: { kind: 'human', id: USER, label: 'Sam Tester' },
    },
    event: pendingEvent(event),
    policy: { ...DEFAULT_POLICY, ...options.policy },
    contract: options.contract ?? null,
    now: NOW,
    facts: { ...noFacts, ...options.facts },
  };
}
