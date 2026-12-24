// Request and response examples for the API reference, by operationId (D-216).
// Written to match content/api/openapi.json; src/docs/api.test.ts checks that every operation has
// one and that nothing here names an operation the API does not have.

import type { ApiExamples } from '../../src/docs/api-types';

export const API_FACTS: ApiExamples['facts'] = [
  { label: 'API version', value: 'v1' },
  { label: 'Read rate limit', value: '300 a minute per key' },
  { label: 'Idempotency window', value: '60 minutes by default' },
  { label: 'Max event data', value: '256 KiB' },
];

const CLIENT = `import { WeirClient } from '@weirlabs/sdk';

const weir = new WeirClient({
  apiKey: process.env.WEIR_API_KEY!,
  baseUrl: 'https://api.your-domain.example',
});`;

// The checks every accepted event from an API key carries, in the order the gateway runs them.
const checks = (schema: string, permission: string, idempotency: string, indent: string) =>
  [
    `{ "k": "Authentication", "ok": true, "d": "API key" }`,
    `{ "k": "Schema", "ok": true, "d": "${schema}" }`,
    `{ "k": "Permission", "ok": true, "d": "${permission}" }`,
    `{ "k": "Budget", "ok": true, "d": "Not an agent source" }`,
    `{ "k": "Rate limit", "ok": true, "d": "599 of 600 left this minute; 299 of 300 left for this API key" }`,
    `{ "k": "Hop limit", "ok": true, "d": "0 of 8" }`,
    `{ "k": "Agent chain", "ok": true, "d": "Not an agent source" }`,
    `{ "k": "Idempotency", "ok": true, "d": "${idempotency}" }`,
  ].join(`,\n${indent}`);

const PUBLISH_CHECKS = (indent: string) =>
  checks(
    'Typed event, no contract attached',
    'API key with events:write',
    'No earlier event with this key',
    indent,
  );

const CONTRACT_CHECKS = (indent: string) =>
  checks(
    'Valid against guest.checkin.early_request v3',
    'API key with contracts:call',
    'No idempotency key',
    indent,
  );

export const API_EXAMPLES: ApiExamples['operations'] = {
  publishEvent: {
    curl: `curl https://api.your-domain.example/v1/events \\
  -H "Authorization: Bearer $WEIR_API_KEY" \\
  -H "Content-Type: application/json" \\
  -H "Idempotency-Key: pms-HH-24811-rev-7" \\
  -d '{
    "name": "pms.reservation.modified",
    "data": {
      "reservationId": "HH-24811",
      "site": "London",
      "unit": "4B",
      "arrival": "2026-12-14",
      "nights": 3
    }
  }'`,
    typescript: `${CLIENT}

const { event, runs } = await weir.events.publish(
  {
    name: 'pms.reservation.modified',
    data: { reservationId: 'HH-24811', site: 'London', unit: '4B', arrival: '2026-12-14', nights: 3 },
  },
  { idempotencyKey: 'pms-HH-24811-rev-7' },
);
console.log(event.id, runs.map((run) => run.id));`,
    response: {
      status: '202 Accepted',
      body: `{
  "event": {
    "id": "evt_01jf8q2k9m3t7v5x8y0z2a4b6c",
    "orgId": "org_01jcz4m8n2p6q0r4s8t2v6w0x4",
    "workspaceId": "ws_01jcz4m9a3b7c1d5e9f3g7h1j5",
    "ts": "2026-12-08T09:14:03.512Z",
    "name": "pms.reservation.modified",
    "data": {
      "reservationId": "HH-24811",
      "site": "London",
      "unit": "4B",
      "arrival": "2026-12-14",
      "nights": 3
    },
    "source": {
      "kind": "api",
      "id": "key_01jd2x7r5t3v1w9y7z5a3b1c9d",
      "label": "API key cdt_7h2k9m3q"
    },
    "correlationId": "cor_01jf8q2k9n4v8w2x6y0z4a8b2c",
    "causationId": null,
    "hop": 0,
    "status": "accepted",
    "reason": null,
    "checks": [
      ${PUBLISH_CHECKS('      ')}
    ],
    "contractId": null,
    "contractVersion": null,
    "idempotencyKey": "pms-HH-24811-rev-7",
    "test": false,
    "meta": {}
  },
  "runs": [
    { "id": "run_01jf8q2kb6d8f0g2h4j6k8m0n2" }
  ],
  "checks": [
    ${PUBLISH_CHECKS('    ')}
  ]
}`,
    },
    notes: `The response is \`202\` because the event is accepted and its runs are queued, not finished: follow them with [Get a run](#get-run) or [live updates](#stream-live-updates). \`runs\` is empty when no published flow is triggered by the event name.

A blocked event is stored too and answers \`422 gateway_blocked\`, with \`checks\` showing the check that failed, \`eventId\` and, for a duplicate, \`duplicateOf\`. \`data\` may be at most 256 KiB as canonical JSON. Events named after a contract need the \`contracts:call\` scope: use [Call a contract](#call-contract) for those.`,
  },

  getEvent: {
    curl: `curl https://api.your-domain.example/v1/events/evt_01jf8q3m5n7p9q1r3s5t7v9w1x \\
  -H "Authorization: Bearer $WEIR_API_KEY"`,
    typescript: `${CLIENT}

const { event, runs } = await weir.events.get('evt_01jf8q3m5n7p9q1r3s5t7v9w1x');
if (event.status === 'blocked') console.log(event.reason);`,
    response: {
      status: '200 OK',
      body: `{
  "event": {
    "id": "evt_01jf8q3m5n7p9q1r3s5t7v9w1x",
    "orgId": "org_01jcz4m8n2p6q0r4s8t2v6w0x4",
    "workspaceId": "ws_01jcz4m9a3b7c1d5e9f3g7h1j5",
    "ts": "2026-12-08T09:16:41.087Z",
    "name": "pms.reservation.modified",
    "data": {
      "reservationId": "HH-24811",
      "site": "London",
      "unit": "4B",
      "arrival": "2026-12-14",
      "nights": 3
    },
    "source": {
      "kind": "api",
      "id": "key_01jd2x7r5t3v1w9y7z5a3b1c9d",
      "label": "API key cdt_7h2k9m3q"
    },
    "correlationId": "cor_01jf8q3m5p8q2r6s0t4v8w2x6y",
    "causationId": null,
    "hop": 0,
    "status": "blocked",
    "reason": "Duplicate: same idempotency key as evt_01jf8q2k9m3t7v5x8y0z2a4b6c within 60 minutes",
    "checks": [
      { "k": "Authentication", "ok": true, "d": "API key" },
      { "k": "Schema", "ok": true, "d": "Typed event, no contract attached" },
      { "k": "Permission", "ok": true, "d": "API key with events:write" },
      { "k": "Budget", "ok": true, "d": "Not an agent source" },
      { "k": "Rate limit", "ok": true, "d": "597 of 600 left this minute; 297 of 300 left for this API key" },
      { "k": "Hop limit", "ok": true, "d": "0 of 8" },
      { "k": "Agent chain", "ok": true, "d": "Not an agent source" },
      { "k": "Idempotency", "ok": false, "d": "Duplicate of evt_01jf8q2k9m3t7v5x8y0z2a4b6c" }
    ],
    "contractId": null,
    "contractVersion": null,
    "idempotencyKey": "pms-HH-24811-rev-7",
    "test": false,
    "meta": {}
  },
  "runs": []
}`,
    },
    notes: `This example reads a blocked event: a resend of the reservation update within the idempotency window. A blocked event started no runs, and \`reason\` says why it was blocked. Reading an event needs the \`runs:read\` scope.`,
  },

  listEvents: {
    curl: `curl "https://api.your-domain.example/v1/events?status=blocked&limit=1" \\
  -H "Authorization: Bearer $WEIR_API_KEY"`,
    typescript: `${CLIENT}

const page = await weir.events.list({ status: 'blocked', limit: 1 });

// Or every blocked event, page by page:
for await (const event of weir.events.all({ status: 'blocked' })) {
  console.log(event.id, event.name, event.reason);
}`,
    response: {
      status: '200 OK',
      body: `{
  "items": [
    {
      "id": "evt_01jf8q3m5n7p9q1r3s5t7v9w1x",
      "orgId": "org_01jcz4m8n2p6q0r4s8t2v6w0x4",
      "workspaceId": "ws_01jcz4m9a3b7c1d5e9f3g7h1j5",
      "ts": "2026-12-08T09:16:41.087Z",
      "name": "pms.reservation.modified",
      "source": {
        "kind": "api",
        "id": "key_01jd2x7r5t3v1w9y7z5a3b1c9d",
        "label": "API key cdt_7h2k9m3q"
      },
      "correlationId": "cor_01jf8q3m5p8q2r6s0t4v8w2x6y",
      "causationId": null,
      "hop": 0,
      "status": "blocked",
      "reason": "Duplicate: same idempotency key as evt_01jf8q2k9m3t7v5x8y0z2a4b6c within 60 minutes",
      "checks": [
        { "k": "Authentication", "ok": true, "d": "API key" },
        { "k": "Schema", "ok": true, "d": "Typed event, no contract attached" },
        { "k": "Permission", "ok": true, "d": "API key with events:write" },
        { "k": "Budget", "ok": true, "d": "Not an agent source" },
        { "k": "Rate limit", "ok": true, "d": "597 of 600 left this minute; 297 of 300 left for this API key" },
        { "k": "Hop limit", "ok": true, "d": "0 of 8" },
        { "k": "Agent chain", "ok": true, "d": "Not an agent source" },
        { "k": "Idempotency", "ok": false, "d": "Duplicate of evt_01jf8q2k9m3t7v5x8y0z2a4b6c" }
      ],
      "contractId": null,
      "contractVersion": null,
      "idempotencyKey": "pms-HH-24811-rev-7",
      "test": false
    }
  ],
  "nextCursor": "WyIyMDI2LTEyLTA4VDA5OjE2OjQxLjA4N1oiLCJldnRfMDFqZjhxM201bjdwOXExcjNzNXQ3djl3MXgiXQ"
}`,
    },
    notes: `Rows leave out the event's \`data\` and \`meta\`, so a list never spreads personal data. Read one event with [Get an event](#get-event) for those. Test events are listed only with \`test=true\`.`,
  },

  callContract: {
    curl: `curl https://api.your-domain.example/v1/contracts/guest.checkin.early_request \\
  -H "Authorization: Bearer $WEIR_API_KEY" \\
  -H "Content-Type: application/json" \\
  -d '{
    "reservationId": "HH-24811",
    "site": "London",
    "unit": "4B",
    "requestedTime": "11:00"
  }'`,
    typescript: `${CLIENT}

const { event, runs } = await weir.contracts.call('guest.checkin.early_request', {
  reservationId: 'HH-24811',
  site: 'London',
  unit: '4B',
  requestedTime: '11:00',
});`,
    response: {
      status: '202 Accepted',
      body: `{
  "event": {
    "id": "evt_01jf8r4n2p6q0r4s8t2v6w0x4y",
    "orgId": "org_01jcz4m8n2p6q0r4s8t2v6w0x4",
    "workspaceId": "ws_01jcz4m9a3b7c1d5e9f3g7h1j5",
    "ts": "2026-12-08T09:21:17.244Z",
    "name": "guest.checkin.early_request",
    "data": {
      "reservationId": "HH-24811",
      "site": "London",
      "unit": "4B",
      "requestedTime": "11:00"
    },
    "source": {
      "kind": "api",
      "id": "key_01jd2x7r5t3v1w9y7z5a3b1c9d",
      "label": "API key cdt_7h2k9m3q"
    },
    "correlationId": "cor_01jf8r4n2q7r1s5t9v3w7x1y5z",
    "causationId": null,
    "hop": 0,
    "status": "accepted",
    "reason": null,
    "checks": [
      ${CONTRACT_CHECKS('      ')}
    ],
    "contractId": "ctr_01jd4k6m8n0p2q4r6s8t0v2w4x",
    "contractVersion": 3,
    "idempotencyKey": null,
    "test": false,
    "meta": {}
  },
  "runs": [
    { "id": "run_01jf8r4n3a5b7c9d1e3f5g7h9j" }
  ],
  "checks": [
    ${CONTRACT_CHECKS('    ')}
  ]
}`,
    },
    notes: `The body is the contract data itself, with no \`name\` or \`data\` wrapper. The gateway validates it against the contract's current version, and a mismatch answers \`422 gateway_blocked\` with the Schema check's detail. A key limited to named contracts answers \`422\` for any other contract, and a deprecated contract is refused. Send \`Idempotency-Key\` exactly as for [Send an event](#publish-event).`,
  },

  listRuns: {
    curl: `curl "https://api.your-domain.example/v1/runs?status=failed&limit=2" \\
  -H "Authorization: Bearer $WEIR_API_KEY"`,
    typescript: `${CLIENT}

const page = await weir.runs.list({ status: 'failed', limit: 2 });

// Or every failed run, page by page:
for await (const run of weir.runs.all({ status: 'failed' })) {
  console.log(run.id, run.flowName, run.error);
}`,
    response: {
      status: '200 OK',
      body: `{
  "items": [
    {
      "id": "run_01jf7z1a3b5c7d9e1f3g5h7j9k",
      "flowId": "flw_01jd9x5b7c9d1e3f5g7h9j1k3m",
      "flowName": "Late checkout",
      "flowVersion": 5,
      "status": "failed",
      "test": false,
      "eventId": "evt_01jf7z1a2a4b6c8d0e2f4g6h8j",
      "eventName": "guest.checkout.late_request",
      "correlationId": "cor_01jf7z1a2b5c9d3e7f1g5h9j3k",
      "error": "Update reservation failed after 3 attempts",
      "createdAt": "2026-12-08T08:02:11.630Z",
      "startedAt": "2026-12-08T08:02:11.702Z",
      "endedAt": "2026-12-08T08:03:40.118Z",
      "tokens": 0,
      "costMicroPence": 0
    },
    {
      "id": "run_01jf7y8c0d2e4f6g8h0j2k4m6n",
      "flowId": "flw_01jd9w3e5r7t9y1a3s5d7f9g1h",
      "flowName": "Reservation sync",
      "flowVersion": 2,
      "status": "failed",
      "test": false,
      "eventId": "evt_01jf7y8b9c1d3e5f7g9h1j3k5m",
      "eventName": "pms.reservation.modified",
      "correlationId": "cor_01jf7y8b9d2e6f0g4h8j2k6m0n",
      "error": "Notify housekeeping failed after 3 attempts",
      "createdAt": "2026-12-08T07:41:52.904Z",
      "startedAt": "2026-12-08T07:41:52.977Z",
      "endedAt": "2026-12-08T07:43:05.311Z",
      "tokens": 0,
      "costMicroPence": 0
    }
  ],
  "nextCursor": "WyIyMDI2LTEyLTA4VDA3OjQxOjUyLjkwNFoiLCJydW5fMDFqZjd5OGMwZDJlNGY2ZzhoMGoyazRtNm4iXQ"
}`,
    },
    notes: `\`tokens\` and \`costMicroPence\` add up the model use of the run's agent steps; cost is in millionths of a penny, so \`1104000\` is 1.104p. Test runs are listed only with \`test=true\`.`,
  },

  getRun: {
    curl: `curl https://api.your-domain.example/v1/runs/run_01jf8r4n3a5b7c9d1e3f5g7h9j \\
  -H "Authorization: Bearer $WEIR_API_KEY"`,
    typescript: `${CLIENT}

const run = await weir.runs.get('run_01jf8r4n3a5b7c9d1e3f5g7h9j');
const waiting = run.steps.find((step) => step.status === 'waiting');`,
    response: {
      status: '200 OK',
      body: `{
  "id": "run_01jf8r4n3a5b7c9d1e3f5g7h9j",
  "flowId": "flw_01jd9w3e5r7t9y1a3s5d7f9g1h",
  "flowName": "Early check-in",
  "flowVersion": 3,
  "status": "waiting",
  "test": false,
  "eventId": "evt_01jf8r4n2p6q0r4s8t2v6w0x4y",
  "eventName": "guest.checkin.early_request",
  "correlationId": "cor_01jf8r4n2q7r1s5t9v3w7x1y5z",
  "error": null,
  "createdAt": "2026-12-08T09:21:17.251Z",
  "startedAt": "2026-12-08T09:21:17.318Z",
  "endedAt": null,
  "tokens": 1840,
  "costMicroPence": 1104000,
  "steps": [
    {
      "id": "stp_01jf8r4n4b6c8d0e2f4g6h8j0k",
      "nodeId": "n1",
      "name": "Early check-in request",
      "type": "trigger",
      "status": "completed",
      "attempt": 1,
      "startedAt": "2026-12-08T09:21:17.320Z",
      "endedAt": "2026-12-08T09:21:17.326Z",
      "input": { "reservationId": "HH-24811", "site": "London", "unit": "4B", "requestedTime": "11:00" },
      "output": { "reservationId": "HH-24811", "site": "London", "unit": "4B", "requestedTime": "11:00" },
      "error": null,
      "logs": []
    },
    {
      "id": "stp_01jf8r4n5c7d9e1f3g5h7j9k1m",
      "nodeId": "n2",
      "name": "Check readiness",
      "type": "agent",
      "status": "completed",
      "attempt": 1,
      "startedAt": "2026-12-08T09:21:17.331Z",
      "endedAt": "2026-12-08T09:21:21.904Z",
      "input": { "unit": "4B", "requestedTime": "11:00" },
      "output": { "recommendation": "approve", "reason": "Unit 4B was cleaned and inspected at 09:40" },
      "error": null,
      "logs": [
        { "ts": "2026-12-08T09:21:21.902Z", "level": "info", "msg": "Recommended approve" }
      ]
    },
    {
      "id": "stp_01jf8r4n6d8e0f2g4h6j8k0m2n",
      "nodeId": "n3",
      "name": "Duty manager approval",
      "type": "approval",
      "status": "waiting",
      "attempt": 1,
      "startedAt": "2026-12-08T09:21:21.911Z",
      "endedAt": null,
      "input": { "title": "Early check-in for HH-24811 at 11:00" },
      "output": null,
      "error": null,
      "logs": []
    }
  ]
}`,
    },
    notes: `A \`waiting\` run is parked on a step, here an approval: it resumes when someone decides it in the console or through [Approve or reject](#decide-approval). Step inputs and outputs can hold the event's data, so treat this response as you would the event itself.`,
  },

  retryRun: {
    curl: `curl -X POST https://api.your-domain.example/v1/runs/run_01jf7z1a3b5c7d9e1f3g5h7j9k/retry \\
  -H "Authorization: Bearer $WEIR_API_KEY"`,
    typescript: `${CLIENT}

const { status } = await weir.runs.retry('run_01jf7z1a3b5c7d9e1f3g5h7j9k');`,
    response: {
      status: '200 OK',
      body: `{
  "runId": "run_01jf7z1a3b5c7d9e1f3g5h7j9k",
  "status": "queued"
}`,
    },
    notes: `Steps that completed before the failure are not run again: the run continues from the step that failed. \`queued\` means the engine has the run and will pick it up; follow it with [Get a run](#get-run). Only failed runs can be retried; anything else answers \`409\`.`,
  },

  cancelRun: {
    curl: `curl -X POST https://api.your-domain.example/v1/runs/run_01jf8r4n3a5b7c9d1e3f5g7h9j/cancel \\
  -H "Authorization: Bearer $WEIR_API_KEY"`,
    typescript: `${CLIENT}

await weir.runs.cancel('run_01jf8r4n3a5b7c9d1e3f5g7h9j');`,
    response: {
      status: '200 OK',
      body: `{
  "runId": "run_01jf8r4n3a5b7c9d1e3f5g7h9j",
  "status": "cancelled"
}`,
    },
    notes: `Cancelling cannot be undone. A run that has already completed, failed, been rejected or been cancelled answers \`409\`.`,
  },

  listApprovals: {
    curl: `curl "https://api.your-domain.example/v1/approvals?status=pending" \\
  -H "Authorization: Bearer $WEIR_API_KEY"`,
    typescript: `${CLIENT}

const { items } = await weir.approvals.list({ status: 'pending' });`,
    response: {
      status: '200 OK',
      body: `{
  "items": [
    {
      "id": "apr_01jf8r4p7e9f1g3h5j7k9m1n3p",
      "runId": "run_01jf8r4n3a5b7c9d1e3f5g7h9j",
      "flowId": "flw_01jd9w3e5r7t9y1a3s5d7f9g1h",
      "stepName": "Duty manager approval",
      "title": "Early check-in for HH-24811 at 11:00",
      "status": "pending",
      "risk": "medium",
      "role": "approver",
      "sla": "PT15M",
      "slaDueAt": "2026-12-08T09:36:21.911Z",
      "slaBreachedAt": null,
      "createdAt": "2026-12-08T09:21:21.911Z",
      "decidedAt": null
    }
  ],
  "nextCursor": null
}`,
    },
    notes: `\`sla\` is an ISO 8601 duration and \`slaDueAt\` the time it runs out; \`slaBreachedAt\` is set once it has. \`role\` is who may decide it: an API key can decide only approvals whose role is \`approver\`; the others need an admin or owner in the console. The list leaves out the approval's context, the agent's recommendation and any comment, because they can hold personal data: open the run in the console for those.`,
  },

  getApproval: {
    curl: `curl https://api.your-domain.example/v1/approvals/apr_01jf8r4p7e9f1g3h5j7k9m1n3p \\
  -H "Authorization: Bearer $WEIR_API_KEY"`,
    typescript: `${CLIENT}

const approval = await weir.approvals.get('apr_01jf8r4p7e9f1g3h5j7k9m1n3p');`,
    response: {
      status: '200 OK',
      body: `{
  "id": "apr_01jf8r4p7e9f1g3h5j7k9m1n3p",
  "runId": "run_01jf8r4n3a5b7c9d1e3f5g7h9j",
  "flowId": "flw_01jd9w3e5r7t9y1a3s5d7f9g1h",
  "stepName": "Duty manager approval",
  "title": "Early check-in for HH-24811 at 11:00",
  "status": "pending",
  "risk": "medium",
  "role": "approver",
  "sla": "PT15M",
  "slaDueAt": "2026-12-08T09:36:21.911Z",
  "slaBreachedAt": null,
  "createdAt": "2026-12-08T09:21:21.911Z",
  "decidedAt": null
}`,
    },
    notes: `The approval has the same fields as a row of [List approvals](#list-approvals). Use it when a live update or a ledger entry names an approval. A key with \`runs:read\` or \`approvals:write\` can read it.`,
  },

  decideApproval: {
    curl: `curl https://api.your-domain.example/v1/approvals/apr_01jf8r4p7e9f1g3h5j7k9m1n3p \\
  -H "Authorization: Bearer $WEIR_API_KEY" \\
  -H "Content-Type: application/json" \\
  -d '{ "decision": "approved", "comment": "Unit 4B is ready" }'`,
    typescript: `${CLIENT}

await weir.approvals.decide('apr_01jf8r4p7e9f1g3h5j7k9m1n3p', {
  decision: 'approved',
  comment: 'Unit 4B is ready',
});`,
    response: {
      status: '200 OK',
      body: `{
  "approvalId": "apr_01jf8r4p7e9f1g3h5j7k9m1n3p",
  "runId": "run_01jf8r4n3a5b7c9d1e3f5g7h9j",
  "status": "approved",
  "decidedAt": "2026-12-08T09:24:05.362Z"
}`,
    },
    notes: `The decision is recorded in the ledger with the API key as the actor, and the run's step log reads "Approved through the API" or "Rejected through the API". The comment can be up to 2,000 characters.`,
  },

  listLedger: {
    curl: `curl "https://api.your-domain.example/v1/ledger?correlationId=cor_01jf8r4n2q7r1s5t9v3w7x1y5z&limit=2" \\
  -H "Authorization: Bearer $WEIR_API_KEY"`,
    typescript: `${CLIENT}

const page = await weir.ledger.list({
  correlationId: 'cor_01jf8r4n2q7r1s5t9v3w7x1y5z',
  limit: 2,
});`,
    response: {
      status: '200 OK',
      body: `{
  "items": [
    {
      "orgId": "org_01jcz4m8n2p6q0r4s8t2v6w0x4",
      "workspaceId": "ws_01jcz4m9a3b7c1d5e9f3g7h1j5",
      "seq": 18441,
      "ts": "2026-12-08T09:21:17.318Z",
      "type": "run.started",
      "actor": {
        "kind": "flow",
        "id": "flw_01jd9w3e5r7t9y1a3s5d7f9g1h",
        "label": "Early check-in"
      },
      "subject": { "kind": "run", "id": "run_01jf8r4n3a5b7c9d1e3f5g7h9j" },
      "correlationId": "cor_01jf8r4n2q7r1s5t9v3w7x1y5z",
      "summary": "Early check-in v3 started by guest.checkin.early_request",
      "payload": {
        "flowId": "flw_01jd9w3e5r7t9y1a3s5d7f9g1h",
        "version": 3,
        "draftRevision": null,
        "eventId": "evt_01jf8r4n2p6q0r4s8t2v6w0x4y",
        "test": false,
        "replayOf": null
      },
      "payloadHash": "5d0c8e7a1f3b9d2c4e6a8b0d2f4a6c8e0b2d4f6a8c0e2b4d6f8a0c2e4b6d8f0a",
      "prevHash": "9a1c3e5b7d9f1a3c5e7b9d1f3a5c7e9b1d3f5a7c9e1b3d5f7a9c1e3b5d7f9a1c",
      "hash": "c4e2a0b8d6f4c2e0a8b6d4f2c0e8a6b4d2f0c8e6a4b2d0f8c6e4a2b0d8f6c4e2",
      "redacted": false
    },
    {
      "orgId": "org_01jcz4m8n2p6q0r4s8t2v6w0x4",
      "workspaceId": "ws_01jcz4m9a3b7c1d5e9f3g7h1j5",
      "seq": 18442,
      "ts": "2026-12-08T09:21:17.326Z",
      "type": "step.completed",
      "actor": {
        "kind": "flow",
        "id": "flw_01jd9w3e5r7t9y1a3s5d7f9g1h",
        "label": "Early check-in"
      },
      "subject": { "kind": "step", "id": "stp_01jf8r4n4b6c8d0e2f4g6h8j0k" },
      "correlationId": "cor_01jf8r4n2q7r1s5t9v3w7x1y5z",
      "summary": "Early check-in request completed",
      "payload": {
        "runId": "run_01jf8r4n3a5b7c9d1e3f5g7h9j",
        "nodeId": "n1",
        "type": "trigger",
        "attempt": 1,
        "port": "out",
        "outputHash": "2f7b9d1e3a5c7f9b1d3e5a7c9f1b3d5e7a9c1f3b5d7e9a1c3f5b7d9e1a3c5f7b"
      },
      "payloadHash": "e8b6d4f2a0c8e6b4d2f0a8c6e4b2d0f8a6c4e2b0d8f6a4c2e0b8d6f4a2c0e8b6",
      "prevHash": "c4e2a0b8d6f4c2e0a8b6d4f2c0e8a6b4d2f0c8e6a4b2d0f8c6e4a2b0d8f6c4e2",
      "hash": "71a3c5e7b9d1f3a5c7e9b1d3f5a7c9e1b3d5f7a9c1e3b5d7f9a1c3e5b7d9f1a3",
      "redacted": false
    }
  ],
  "nextCursor": "c2VxOjE4NDQy"
}`,
    },
    notes: `Each entry's \`prevHash\` is the \`hash\` of the entry before it in the workspace, which is what makes the ledger tamper evident: check it yourself, or call [Verify the ledger](#verify-ledger). A \`redacted\` entry had personal data removed after it was written; its \`payloadHash\` is kept so the chain still verifies.`,
  },

  verifyLedger: {
    curl: `curl -X POST https://api.your-domain.example/v1/ledger/verify \\
  -H "Authorization: Bearer $WEIR_API_KEY"`,
    typescript: `${CLIENT}

const result = await weir.ledger.verify();
if (!result.ok) console.error('Ledger chain broken', result);`,
    response: {
      status: '200 OK',
      body: `{
  "ok": true,
  "count": 18452,
  "failures": 0,
  "head": "3e5a7c9f1b3d5e7a9c1f3b5d7e9a1c3f5b7d9e1a3c5f7b9d1e3a5c7f9b1d3e5a",
  "headSeq": 18452,
  "anchor": "0000000000000000000000000000000000000000000000000000000000000000",
  "firstBreak": null,
  "recordedSeq": 18453
}`,
    },
    notes: `\`count\` entries were checked up to \`headSeq\`, whose hash is \`head\`. \`anchor\` is the hash the first checked entry builds on: all zeros when the ledger is complete from its first entry. When \`ok\` is false, \`firstBreak\` gives the first entry that failed and why (\`seq_gap\`, \`prev_hash_mismatch\`, \`payload_hash_mismatch\`, \`hash_mismatch\` or \`ts_precision\`). \`recordedSeq\` is the \`ledger.verified\` entry that records this check.`,
  },

  listContracts: {
    curl: `curl https://api.your-domain.example/v1/contracts \\
  -H "Authorization: Bearer $WEIR_API_KEY"`,
    typescript: `${CLIENT}

const { items } = await weir.contracts.list();
for (const contract of items) console.log(contract.name, \`v\${contract.version}\`, contract.status);`,
    response: {
      status: '200 OK',
      body: `{
  "items": [
    {
      "id": "ctr_01jd9v2c4d6e8f0g2h4j6k8m0n",
      "name": "guest.checkin.early_request",
      "title": "Early check-in request",
      "description": "A guest asks to check in before the standard time.",
      "risk": "medium",
      "status": "active",
      "version": 3,
      "jsonSchema": {
        "$schema": "https://json-schema.org/draft/2020-12/schema",
        "title": "guest.checkin.early_request",
        "type": "object",
        "properties": {
          "reservationId": { "type": "string", "minLength": 1 },
          "requestedTime": { "type": "string", "pattern": "^([01][0-9]|2[0-3]):[0-5][0-9]$" },
          "conversationId": { "type": "string" }
        },
        "required": ["reservationId", "requestedTime"],
        "additionalProperties": false
      },
      "updatedAt": "2026-11-28T14:05:12.448Z"
    }
  ]
}`,
    },
    notes: `Each contract comes with its live version and the JSON Schema the gateway validates its data against, so you can commit the schemas and generate types from them. A key with \`flows:read\` sees every contract, deprecated ones included. A key with only \`contracts:call\` sees the active contracts it may call: with **Only these** contracts set on the key, only those, as the MCP server's \`tools/list\` does.`,
  },

  listAgents: {
    curl: `curl https://api.your-domain.example/v1/agents \\
  -H "Authorization: Bearer $WEIR_API_KEY"`,
    typescript: `${CLIENT}

const { items } = await weir.agents.list();`,
    response: {
      status: '200 OK',
      body: `{
  "items": [
    {
      "id": "ag_01jd9t5f7g9h1j3k5m7n9p1q3r",
      "name": "Maintenance triage",
      "purpose": "Classifies guest fault reports by severity using the maintenance SLA.",
      "provider": "anthropic",
      "model": "claude-sonnet-5-5",
      "status": "active",
      "contracts": ["guest.issue.report", "maintenance.dispatch.request"],
      "subscribes": ["guest.issue.reported"],
      "updatedAt": "2026-12-02T10:41:37.205Z"
    }
  ]
}`,
    },
    notes: `Use the \`id\` as the \`agentId\` of an agent step in a flow. \`contracts\` are the contracts the agent is granted, and \`subscribes\` the events that start its turns. The agent's instructions and settings are not listed: they stay in the console. Needs the \`flows:read\` scope.`,
  },

  listFlows: {
    curl: `curl "https://api.your-domain.example/v1/flows?status=active" \\
  -H "Authorization: Bearer $WEIR_API_KEY"`,
    typescript: `${CLIENT}

const { items } = await weir.flows.list({ status: 'active' });`,
    response: {
      status: '200 OK',
      body: `{
  "items": [
    {
      "id": "flw_01jd9x5b7c9d1e3f5g7h9j1k3m",
      "name": "Late checkout",
      "description": "Checks availability and asks the duty manager before granting a late checkout.",
      "status": "active",
      "currentVersion": 5,
      "trigger": { "kind": "contract", "name": "guest.checkout.late_request" },
      "hasUnpublishedChanges": true,
      "updatedAt": "2026-12-12T16:20:03.512Z",
      "publishedAt": "2026-12-04T11:02:45.930Z"
    }
  ]
}`,
    },
    notes: `The list is not paged. \`status\` is \`all\` (the default), \`active\`, \`paused\` or \`draft\`, and \`search\` matches the name, description and trigger. \`hasUnpublishedChanges\` is true when the draft differs from the live version, \`currentVersion\`.`,
  },

  getMe: {
    curl: `curl https://api.your-domain.example/v1/me \\
  -H "Authorization: Bearer $WEIR_API_KEY"`,
    response: {
      status: '200 OK',
      body: `{
  "credential": {
    "kind": "oauth",
    "client": "Weir CLI",
    "grantId": "ogr_01jf8s2b4c6d8e0f2g4h6j8k0m",
    "sessionExpiresAt": "2027-03-13T09:12:04.000Z"
  },
  "person": { "id": "usr_01jc3wq2k7d9f1g3h5j7k9m1n3", "name": "Sam Taylor", "email": "sam@example.com" },
  "role": "builder",
  "organisation": { "id": "org_01jc3wq8m4d2tt9e6h0k7v5abc", "name": "Acme Stays", "slug": "acme-stays" },
  "workspace": { "id": "ws_01jc3wq8m4d2tt9e6h0k7v5xyz", "name": "Operations" },
  "scopes": ["events:write", "runs:read", "runs:write", "flows:read", "flows:write"]
}`,
    },
    notes:
      'With an API key, `credential` is `{ "kind": "api_key", "name", "prefix", "expiresAt" }`, and `person` and `role` are `null`. The [Weir CLI](/docs/cli) calls this for `weir whoami`.',
  },
  getFlow: {
    curl: `curl https://api.your-domain.example/v1/flows/flw_01jd9x5b7c9d1e3f5g7h9j1k3m \\
  -H "Authorization: Bearer $WEIR_API_KEY"`,
    typescript: `${CLIENT}

const flow = await weir.flows.get('flw_01jd9x5b7c9d1e3f5g7h9j1k3m');`,
    response: {
      status: '200 OK',
      body: `{
  "id": "flw_01jd9x5b7c9d1e3f5g7h9j1k3m",
  "name": "Late checkout",
  "description": "Checks availability and asks the duty manager before granting a late checkout.",
  "status": "active",
  "currentVersion": 5,
  "trigger": { "kind": "contract", "name": "guest.checkout.late_request" },
  "hasUnpublishedChanges": true,
  "updatedAt": "2026-12-12T16:20:03.512Z",
  "publishedAt": "2026-12-04T11:02:45.930Z",
  "draft": {
    "schemaVersion": 1,
    "trigger": {
      "kind": "contract",
      "name": "guest.checkout.late_request",
      "contractId": "ctr_01jd9v3d5e7f9g1h3j5k7m9n1p"
    },
    "settings": { "retries": 3, "timeoutMinutes": 30, "concurrency": 20, "idempotency": "" },
    "nodes": [
      { "id": "n1", "type": "trigger", "name": "Contract: guest.checkout.late_request", "x": 0, "y": 0, "cfg": {} },
      {
        "id": "n2",
        "type": "emit",
        "name": "Request late checkout",
        "x": 0,
        "y": 160,
        "cfg": {
          "event": "housekeeping.late_checkout.requested",
          "data": { "reservationId": "{{ event.data.reservationId }}" }
        }
      }
    ],
    "edges": [{ "id": "n1-n2-out", "from": "n1", "to": "n2", "port": "out" }]
  },
  "draftRevision": 12,
  "draftHash": "9c2f4e6a8b0d2f4a6c8e0b2d4f6a8c0e2b4d6f8a0c2e4b6d8f0a2c4e6b8d0f2a",
  "definitionHash": "4a6c8e0b2d4f6a8c0e2b4d6f8a0c2e4b6d8f0a2c4e6b8d0f2a9c2f4e6a8b0d2f",
  "createdAt": "2026-10-21T08:14:56.301Z"
}`,
    },
    notes: `\`draft\` is the draft as the flow builder stores it, with canvas positions. Send \`draftRevision\` back as \`expectedRevision\` when you [save the draft](#save-flow-draft) or [publish](#publish-flow): if someone saved the draft in between, for example on the canvas, the API answers \`409\` instead of overwriting their work. \`definitionHash\` is the hash of the live version's definition, \`null\` until the first publish.`,
  },

  listFlowVersions: {
    curl: `curl https://api.your-domain.example/v1/flows/flw_01jd9x5b7c9d1e3f5g7h9j1k3m/versions \\
  -H "Authorization: Bearer $WEIR_API_KEY"`,
    typescript: `${CLIENT}

const { items } = await weir.flows.versions('flw_01jd9x5b7c9d1e3f5g7h9j1k3m');`,
    response: {
      status: '200 OK',
      body: `{
  "items": [
    {
      "version": 5,
      "note": "Ask the duty manager only for checkouts after 14:00.",
      "definitionHash": "4a6c8e0b2d4f6a8c0e2b4d6f8a0c2e4b6d8f0a2c4e6b8d0f2a9c2f4e6a8b0d2f",
      "publishedAt": "2026-12-04T11:02:45.930Z",
      "live": true
    },
    {
      "version": 4,
      "note": "Check availability before asking for approval.",
      "definitionHash": "7e9a1c3e5a7c9e1b3d5f7a9c1e3b5d7f9a1c3e5b7d9f1a3c5e7b9d1f3a5c7e9b",
      "publishedAt": "2026-11-26T15:37:10.004Z",
      "live": false
    }
  ]
}`,
    },
    notes: `Versions are listed newest first. \`live\` marks the version new runs use; after a rollback it can be an older one. Published versions never change.`,
  },

  getFlowVersion: {
    curl: `curl https://api.your-domain.example/v1/flows/flw_01jd9x5b7c9d1e3f5g7h9j1k3m/versions/5 \\
  -H "Authorization: Bearer $WEIR_API_KEY"`,
    typescript: `${CLIENT}

const live = await weir.flows.version('flw_01jd9x5b7c9d1e3f5g7h9j1k3m', 5);`,
    response: {
      status: '200 OK',
      body: `{
  "version": 5,
  "note": "Ask the duty manager only for checkouts after 14:00.",
  "definitionHash": "4a6c8e0b2d4f6a8c0e2b4d6f8a0c2e4b6d8f0a2c4e6b8d0f2a9c2f4e6a8b0d2f",
  "publishedAt": "2026-12-04T11:02:45.930Z",
  "live": true,
  "definition": {
    "schemaVersion": 1,
    "trigger": {
      "kind": "contract",
      "name": "guest.checkout.late_request",
      "contractId": "ctr_01jd9v3d5e7f9g1h3j5k7m9n1p"
    },
    "settings": { "retries": 3, "timeoutMinutes": 30, "concurrency": 20, "idempotency": "" },
    "nodes": [
      { "id": "n1", "type": "trigger", "name": "Contract: guest.checkout.late_request", "x": 0, "y": 0, "cfg": {} },
      {
        "id": "n2",
        "type": "emit",
        "name": "Request late checkout",
        "x": 0,
        "y": 160,
        "cfg": {
          "event": "housekeeping.late_checkout.requested",
          "data": { "reservationId": "{{ event.data.reservationId }}" }
        }
      }
    ],
    "edges": [{ "id": "n1-n2-out", "from": "n1", "to": "n2", "port": "out" }]
  }
}`,
    },
    notes: `\`definition\` is exactly what runs of this version follow. Turn it into TypeScript with \`generateSdkCode\` from \`@weirlabs/sdk/codegen\` to review it in a repository.`,
  },

  createFlow: {
    curl: `curl https://api.your-domain.example/v1/flows \\
  -H "Authorization: Bearer $WEIR_API_KEY" \\
  -H "Content-Type: application/json" \\
  -d '{
    "name": "Late checkout",
    "description": "Checks availability and asks the duty manager before granting a late checkout.",
    "draft": {
      "schemaVersion": 1,
      "trigger": { "kind": "contract", "name": "guest.checkout.late_request", "contractId": "ctr_01jd9v3d5e7f9g1h3j5k7m9n1p" },
      "settings": { "retries": 3, "timeoutMinutes": 30, "concurrency": 20, "idempotency": "" },
      "nodes": [
        { "id": "n1", "type": "trigger", "name": "Contract: guest.checkout.late_request", "x": 0, "y": 0, "cfg": {} }
      ],
      "edges": []
    }
  }'`,
    typescript: `${CLIENT}
import lateCheckout from './flows/late-checkout';

const flow = await weir.flows.create({
  name: lateCheckout.name,
  draft: lateCheckout.toDefinition(),
});`,
    response: {
      status: '201 Created',
      body: `{
  "id": "flw_01jfa2b4c6d8e0f2g4h6j8k0m2",
  "name": "Late checkout",
  "description": "Checks availability and asks the duty manager before granting a late checkout.",
  "status": "draft",
  "currentVersion": null,
  "trigger": { "kind": "contract", "name": "guest.checkout.late_request" },
  "hasUnpublishedChanges": true,
  "updatedAt": "2026-12-13T10:04:18.226Z",
  "publishedAt": null,
  "draft": {
    "schemaVersion": 1,
    "trigger": {
      "kind": "contract",
      "name": "guest.checkout.late_request",
      "contractId": "ctr_01jd9v3d5e7f9g1h3j5k7m9n1p"
    },
    "settings": { "retries": 3, "timeoutMinutes": 30, "concurrency": 20, "idempotency": "" },
    "nodes": [
      { "id": "n1", "type": "trigger", "name": "Contract: guest.checkout.late_request", "x": 0, "y": 0, "cfg": {} }
    ],
    "edges": []
  },
  "draftRevision": 1,
  "draftHash": "1b3d5f7a9c1e3b5d7f9a1c3e5b7d9f1a3c5e7b9d1f3a5c7e9b2d4f6a8c0e2b4d",
  "definitionHash": null,
  "createdAt": "2026-12-13T10:04:18.226Z"
}`,
    },
    notes: `A new flow is a draft: nothing runs until you [publish it](#publish-flow). The name is 3 to 100 characters and the description at most 500. A draft must have the shape of a definition to be saved, but it may still have problems that block publishing; [Validate a flow draft](#validate-flow) lists them.`,
  },

  validateFlow: {
    curl: `curl https://api.your-domain.example/v1/flows/validate \\
  -H "Authorization: Bearer $WEIR_API_KEY" \\
  -H "Content-Type: application/json" \\
  -d @late-checkout.json`,
    typescript: `${CLIENT}
import lateCheckout from './flows/late-checkout';

const result = await weir.flows.validate(lateCheckout.toDefinition(), {
  flowId: 'flw_01jd9x5b7c9d1e3f5g7h9j1k3m',
});
if (!result.ok) console.error(result.errors.map((error) => error.message));`,
    response: {
      status: '200 OK',
      body: `{
  "ok": false,
  "errors": [
    {
      "severity": "error",
      "code": "approval_required",
      "message": "guest.checkout.late_request is high risk: add an approval before Request late checkout.",
      "nodeId": "n2"
    }
  ],
  "warnings": []
}`,
    },
    notes: `The body is \`{ "draft": { … }, "flowId": "flw_…" }\`; \`flowId\` is optional and names the flow the draft belongs to, so checks such as "a flow cannot run itself" use it. Validation checks the draft against the workspace as publishing would, including contracts, agents, connections and the approval rule, and stores nothing. \`ok\` is true when there are no errors. Warnings never block publishing.`,
  },

  saveFlowDraft: {
    curl: `curl -X PUT https://api.your-domain.example/v1/flows/flw_01jd9x5b7c9d1e3f5g7h9j1k3m/draft \\
  -H "Authorization: Bearer $WEIR_API_KEY" \\
  -H "Content-Type: application/json" \\
  -d @late-checkout-draft.json`,
    typescript: `${CLIENT}
import lateCheckout from './flows/late-checkout';

const current = await weir.flows.get('flw_01jd9x5b7c9d1e3f5g7h9j1k3m');
const saved = await weir.flows.saveDraft(current.id, {
  expectedRevision: current.draftRevision,
  draft: lateCheckout.toDefinition(),
});`,
    response: {
      status: '200 OK',
      body: `{
  "id": "flw_01jd9x5b7c9d1e3f5g7h9j1k3m",
  "name": "Late checkout",
  "description": "Checks availability and asks the duty manager before granting a late checkout.",
  "status": "active",
  "currentVersion": 5,
  "trigger": { "kind": "contract", "name": "guest.checkout.late_request" },
  "hasUnpublishedChanges": true,
  "updatedAt": "2026-12-13T10:12:40.871Z",
  "publishedAt": "2026-12-04T11:02:45.930Z",
  "draft": {
    "schemaVersion": 1,
    "trigger": {
      "kind": "contract",
      "name": "guest.checkout.late_request",
      "contractId": "ctr_01jd9v3d5e7f9g1h3j5k7m9n1p"
    },
    "settings": { "retries": 3, "timeoutMinutes": 30, "concurrency": 20, "idempotency": "" },
    "nodes": [
      { "id": "n1", "type": "trigger", "name": "Contract: guest.checkout.late_request", "x": 0, "y": 0, "cfg": {} }
    ],
    "edges": []
  },
  "draftRevision": 13,
  "draftHash": "5d7f9a1c3e5b7d9f1a3c5e7b9d1f3a5c7e9b2d4f6a8c0e2b4d1b3d5f7a9c1e3b",
  "definitionHash": "4a6c8e0b2d4f6a8c0e2b4d6f8a0c2e4b6d8f0a2c4e6b8d0f2a9c2f4e6a8b0d2f",
  "createdAt": "2026-10-21T08:14:56.301Z"
}`,
    },
    notes: `The body is \`{ "expectedRevision": 12, "draft": { … } }\`, with an optional \`name\` and \`description\`. The draft replaces the whole stored draft; the live version does not change until you publish. If someone saved the draft after you read \`draftRevision\`, the API answers \`409\` with "Someone saved a newer version of this draft. Reload to see it.": [get the flow](#get-flow) again and retry.`,
  },

  publishFlow: {
    curl: `curl https://api.your-domain.example/v1/flows/flw_01jd9x5b7c9d1e3f5g7h9j1k3m/publish \\
  -H "Authorization: Bearer $WEIR_API_KEY" \\
  -H "Content-Type: application/json" \\
  -d '{ "expectedRevision": 13, "note": "Ask the duty manager for every late checkout." }'`,
    typescript: `${CLIENT}

const { version } = await weir.flows.publish('flw_01jd9x5b7c9d1e3f5g7h9j1k3m', {
  expectedRevision: 13,
  note: 'Ask the duty manager for every late checkout.',
});

// Or save and publish a flow written in code in one call:
// await weir.flows.push(lateCheckout, { publish: { note: 'Ask the duty manager for every late checkout.' } });`,
    response: {
      status: '200 OK',
      body: `{
  "flow": {
    "id": "flw_01jd9x5b7c9d1e3f5g7h9j1k3m",
    "name": "Late checkout",
    "description": "Checks availability and asks the duty manager before granting a late checkout.",
    "status": "active",
    "currentVersion": 6,
    "trigger": { "kind": "contract", "name": "guest.checkout.late_request" },
    "hasUnpublishedChanges": false,
    "updatedAt": "2026-12-13T10:15:02.390Z",
    "publishedAt": "2026-12-13T10:15:02.390Z",
    "draft": {
      "schemaVersion": 1,
      "trigger": {
        "kind": "contract",
        "name": "guest.checkout.late_request",
        "contractId": "ctr_01jd9v3d5e7f9g1h3j5k7m9n1p"
      },
      "settings": { "retries": 3, "timeoutMinutes": 30, "concurrency": 20, "idempotency": "" },
      "nodes": [
        { "id": "n1", "type": "trigger", "name": "Contract: guest.checkout.late_request", "x": 0, "y": 0, "cfg": {} }
      ],
      "edges": []
    },
    "draftRevision": 13,
    "draftHash": "5d7f9a1c3e5b7d9f1a3c5e7b9d1f3a5c7e9b2d4f6a8c0e2b4d1b3d5f7a9c1e3b",
    "definitionHash": "8f0a2c4e6b8d0f2a3c5e7b9d1f3a5c7e9b1d3f5a7c9e1b3d5f7a9c1e3b5d7f9a",
    "createdAt": "2026-10-21T08:14:56.301Z"
  },
  "version": {
    "version": 6,
    "note": "Ask the duty manager for every late checkout.",
    "definitionHash": "8f0a2c4e6b8d0f2a3c5e7b9d1f3a5c7e9b1d3f5a7c9e1b3d5f7a9c1e3b5d7f9a",
    "publishedAt": "2026-12-13T10:15:02.390Z",
    "live": true
  }
}`,
    },
    notes: `New events use the new version at once; runs already in flight keep the version they started on. The first publish makes a draft flow active. The note (3 to 500 characters) shows in the version history, and the \`flow.published\` ledger entry names the API key as the actor. The API answers \`409\` when the draft changed since you read \`draftRevision\`, or when it is the same as the live version ("Nothing to publish: the draft is the same as v5."), and \`422\` when the draft has errors.`,
  },

  receiveWebhook: {
    curl: `BODY='{"reservationId":"HH-24811","site":"London","status":"confirmed"}'
T=$(date +%s)
SIG=$(printf '%s.%s' "$T" "$BODY" \\
  | openssl dgst -sha256 -hmac "$WEIR_WEBHOOK_SECRET" -hex | sed 's/^.* //')

curl https://hooks.your-domain.example/v1/hooks/ws_01jcz4m9a3b7c1d5e9f3g7h1j5/pms-reservations \\
  -H "Content-Type: application/json" \\
  -H "Weir-Signature: t=$T,v1=$SIG" \\
  --data-raw "$BODY"`,
    typescript: `import { SIGNATURE_HEADER, signWebhook } from '@weirlabs/sdk';

const body = JSON.stringify({ reservationId: 'HH-24811', site: 'London', status: 'confirmed' });

await fetch('https://hooks.your-domain.example/v1/hooks/ws_01jcz4m9a3b7c1d5e9f3g7h1j5/pms-reservations', {
  method: 'POST',
  headers: {
    'content-type': 'application/json',
    [SIGNATURE_HEADER]: await signWebhook(process.env.WEIR_WEBHOOK_SECRET!, body),
  },
  body,
});`,
    response: {
      status: '202 Accepted',
      body: `{
  "eventId": "evt_01jf8s2b4c6d8e0f2g4h6j8k0m"
}`,
    },
    notes: `Copy the endpoint URL and its signing secret from **Developers > Webhooks** in the console. The webhook needs no API key: the signature proves the sender, so sign the exact bytes you send and do not re-serialise the body afterwards. The time \`t\` must be within 5 minutes of Weir's clock.

Resending the same signed request answers \`200\` with \`"duplicate": true\` and the first \`eventId\`, so you can retry safely. A web chat channel takes a guest message instead (\`messageId\`, \`conversationId\`, \`message\` and \`guest\`), publishes it as \`guest.message.received\`, and answers with the \`conversationId\` too. Bodies may be at most 64 KB.`,
  },

  listWebchatReplies: {
    curl: `BODY='{"conversationId":"conv-7f3a9c2e5b","after":"msg_01jf8s3c5d7e9f1g3h5j7k9m1n"}'
T=$(date +%s)
SIG=$(printf '%s.%s' "$T" "$BODY" \\
  | openssl dgst -sha256 -hmac "$WEIR_WEBHOOK_SECRET" -hex | sed 's/^.* //')

curl https://hooks.your-domain.example/v1/hooks/ws_01jcz4m9a3b7c1d5e9f3g7h1j5/guest-chat/replies \\
  -H "Content-Type: application/json" \\
  -H "Weir-Signature: t=$T,v1=$SIG" \\
  --data-raw "$BODY"`,
    response: {
      status: '200 OK',
      body: `{
  "messages": [
    {
      "id": "msg_01jf8s4d6e8f0g2h4j6k8m0n2p",
      "text": "Good news: your apartment will be ready for check-in at 11:00.",
      "sentAt": "2026-12-08T09:24:07.918Z"
    }
  ],
  "writing": [
    {
      "id": "turn_01jf8s4f8g0h2j4k6m8n0p2q4r",
      "text": "You are welcome to leave your bags with us from"
    }
  ]
}`,
    },
    notes: `This is how a web chat widget shows replies: poll with the \`id\` of the last reply you displayed as \`after\` (leave it out the first time). It is a \`POST\` so the request body can be signed like a delivery.

\`writing\` lists the replies agents are writing into the conversation right now (oldest first, at most 10), each with its agent turn ID and the text so far. Each response gives the whole list: show each entry as it grows and remove any that is no longer listed. Its finished reply comes in \`messages\`, unless it stopped part way. Poll about every second while \`writing\` is not empty.`,
  },

  streamLiveUpdates: {
    curl: `curl -N "https://api.your-domain.example/v1/stream?topics=runs,approvals" \\
  -H "Authorization: Bearer $WEIR_API_KEY" \\
  -H "Last-Event-ID: 18440"`,
    response: {
      status: '200 OK',
      body: `retry: 3000

id: 18440
event: ready
data: {"workspaceId":"ws_01jcz4m9a3b7c1d5e9f3g7h1j5","topics":["runs","approvals"],"head":18440,"resumed":true}

id: 18441
event: runs
data: {"seq":18441,"type":"run.started","subject":{"kind":"run","id":"run_01jf8r4n3a5b7c9d1e3f5g7h9j"},"correlationId":"cor_01jf8r4n2q7r1s5t9v3w7x1y5z","ts":"2026-12-08T09:21:17.318Z"}

: keep-alive`,
    },
    notes: `The body is \`text/event-stream\`, not JSON. Each frame is an \`id\` (the ledger \`seq\`), an \`event\` named after its topic, and one \`data\` line of JSON with \`seq\`, \`type\`, \`subject\`, \`correlationId\` and \`ts\`. The stream starts with \`ready\`, which lists the topics you were granted. Send the last \`id\` you processed as \`Last-Event-ID\` (or the \`lastEventId\` query parameter) when you reconnect; if you were more than 1,000 entries behind, you get \`reset\` instead of a replay and should reload what you show. \`touch\` frames, which have no \`id\`, say that a run changed without a new ledger entry (a step started, say). Open streams end when the key is revoked or expires, and each key may hold 25 open at once.`,
  },
};
