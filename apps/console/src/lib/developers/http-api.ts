// Developers > HTTP API examples (T7.6, prototype gov-pages.md §3.3, D-87, D-161). The request and
// the sample response follow the real `POST /v1/events` contract (the unit test parses the sample
// with the route's own response schema), replacing the prototype's flattened sample (gov#15).
// The example event is a contract of the sample tenant (guest.checkin.early_request v3), so the
// checks show what the gateway really says for a contract event sent with an API key.

import type { PublishEventAccepted } from '@weir/schemas';

/** The prototype's example event (an early check-in request from the web chat). */
export const EXAMPLE_EVENT = {
  name: 'guest.checkin.early_request',
  data: {
    reservationId: 'AA-24811',
    guestName: 'Amelia Hart',
    requestedTime: '12:30',
    conversationId: 'conv_1',
  },
} as const;

export function sendEventCurl(apiBaseUrl: string): string {
  const body = JSON.stringify(EXAMPLE_EVENT, null, 2)
    .split('\n')
    .map((line, index) => (index === 0 ? line : `    ${line}`))
    .join('\n');
  return [
    `curl ${apiBaseUrl}/v1/events \\`,
    '  -H "Authorization: Bearer $WEIR_KEY" \\',
    '  -H "Content-Type: application/json" \\',
    '  -H "Idempotency-Key: AA-24811:early" \\',
    `  -d '${body}'`,
  ].join('\n');
}

const EXAMPLE_IDS = {
  org: 'org_01kbqz3t5ee8j9w0r5w1y2z3a4',
  ws: 'ws_01kbqz3t5ee8j9w0r5w1y2z3a4',
  event: 'evt_01kbr0c2x8f4m6n7p8q9r0s1t2',
  correlation: 'cor_01kbr0c2x8f4m6n7p8q9r0s1t3',
  run: 'run_01kbr0c2x8f4m6n7p8q9r0s1t4',
  key: 'key_01kbqz3t5ee8j9w0r5w1y2z3a5',
  contract: 'ctr_01kbqz3t5ee8j9w0r5w1y2z3a6',
} as const;

/** Version of the example contract in the sample tenant. */
const EXAMPLE_CONTRACT_VERSION = 3;

/** Shown under the request: what a contract event needs from the key. */
export const SEND_EVENT_NOTE =
  'This event is a contract, so the key needs contracts:call as well as events:write. POST /v1/contracts/{name} takes the data alone.';

const SAMPLE_CHECKS: PublishEventAccepted['checks'] = [
  { k: 'Authentication', ok: true, d: 'API key' },
  {
    k: 'Schema',
    ok: true,
    d: `Valid against ${EXAMPLE_EVENT.name} v${EXAMPLE_CONTRACT_VERSION}`,
  },
  { k: 'Permission', ok: true, d: 'API key with contracts:call' },
  { k: 'Budget', ok: true, d: 'Not an agent source' },
  { k: 'Rate limit', ok: true, d: '599 of 600 left this minute; 299 of 300 left for this API key' },
  { k: 'Hop limit', ok: true, d: '0 of 8' },
  { k: 'Agent chain', ok: true, d: 'Not an agent source' },
  { k: 'Idempotency', ok: true, d: 'No earlier event with this key' },
];

/** A 202 body as the route returns it: the stored event, the runs it started, every check. */
export const SAMPLE_ACCEPTED: PublishEventAccepted = {
  event: {
    id: EXAMPLE_IDS.event,
    orgId: EXAMPLE_IDS.org,
    workspaceId: EXAMPLE_IDS.ws,
    ts: '2026-12-06T10:42:07.118Z',
    name: EXAMPLE_EVENT.name,
    data: { ...EXAMPLE_EVENT.data },
    source: { kind: 'api', id: EXAMPLE_IDS.key, label: 'API key cdt_8f2a7k3m' },
    correlationId: EXAMPLE_IDS.correlation,
    causationId: null,
    hop: 0,
    status: 'accepted',
    reason: null,
    checks: SAMPLE_CHECKS,
    contractId: EXAMPLE_IDS.contract,
    contractVersion: EXAMPLE_CONTRACT_VERSION,
    idempotencyKey: 'AA-24811:early',
    test: false,
    meta: {},
  },
  runs: [{ id: EXAMPLE_IDS.run }],
  checks: SAMPLE_CHECKS,
};

/** "Other endpoints" (prototype §3.3, completed to SPEC §8). */
export const OTHER_ENDPOINTS = [
  {
    method: 'POST',
    path: '/v1/contracts/{name}',
    description: 'Call a contract',
    scope: 'contracts:call',
  },
  {
    method: 'GET',
    path: '/v1/events/{id}',
    description: 'Event with its checks and runs',
    scope: 'runs:read',
  },
  {
    method: 'GET',
    path: '/v1/runs',
    description: 'Runs, newest first, by status or flow',
    scope: 'runs:read',
  },
  {
    method: 'GET',
    path: '/v1/runs/{id}',
    description: 'Run with steps and outputs',
    scope: 'runs:read',
  },
  {
    method: 'POST',
    path: '/v1/runs/{id}/retry',
    description: 'Resume from the failed step',
    scope: 'runs:write',
  },
  {
    method: 'POST',
    path: '/v1/runs/{id}/cancel',
    description: 'Cancel a run',
    scope: 'runs:write',
  },
  {
    method: 'GET',
    path: '/v1/approvals',
    description: 'Approvals, newest first',
    scope: 'runs:read or approvals:write',
  },
  {
    method: 'POST',
    path: '/v1/approvals/{id}',
    description: 'Approve or reject',
    scope: 'approvals:write',
  },
  {
    method: 'GET',
    path: '/v1/ledger?correlationId=',
    description: 'Ledger entries with hashes',
    scope: 'ledger:read',
  },
  {
    method: 'POST',
    path: '/v1/ledger/verify',
    description: 'Verify the hash chain',
    scope: 'ledger:read',
  },
  {
    method: 'GET',
    path: '/v1/stream?topics=events,runs',
    description: 'Live updates (server-sent events)',
    scope: 'any read',
  },
] as const;
