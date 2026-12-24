// The reference tenant's flows (prototype `data.js`, sim-engine.md §8.9, build-pages.md) as real
// §6.3 definitions (Appendix A build#7, build#14, build#22, shell#14; D-11, D-15, D-17, D-18,
// D-97, D-102). Pure: `sampleFlowsFor()` only builds data. `seedSampleFlows()` (seed.ts) stores
// them through the flow service.

import { type AgentId, type ContractId, type KnowledgeSourceId, newId } from '@weir/db';
import {
  edgeIdFor,
  type FlowDefinition,
  type FlowEdge,
  type FlowNode,
  type FlowSettings,
  type FlowTrigger,
  triggerStepName,
} from '@weir/schemas';

/** The prototype's workspaces (sim-engine §8.2). */
export const SAMPLE_WORKSPACES = ['arvel', 'ndk', 'ngn'] as const;
export type SampleWorkspace = (typeof SAMPLE_WORKSPACES)[number];

/**
 * Real IDs for the prototype's symbolic references (shell#14). Connection IDs are the opaque
 * `connections` row IDs of the "SMS gateway" and "Payments" connections (D-17).
 */
export interface SampleFlowRefs {
  contracts: {
    checkin: ContractId;
    issue: ContractId;
    refund: ContractId;
    dkIssue: ContractId;
    quote: ContractId;
  };
  agents: {
    ops: AgentId;
    maint: AgentId;
    guest: AgentId;
    rev: AgentId;
    dk: AgentId;
    report: AgentId;
    source: AgentId;
  };
  knowledge: {
    sla: KnowledgeSourceId;
    handbook: KnowledgeSourceId;
    checkin: KnowledgeSourceId;
    ngn: KnowledgeSourceId;
  };
  connections: {
    smsGateway: string;
    payments: string;
  };
}

/** Fresh placeholder IDs, until contracts, agents, sources and connections exist (T3.x, T4.6). */
export function newSampleFlowRefs(): SampleFlowRefs {
  return {
    contracts: {
      checkin: newId('ctr'),
      issue: newId('ctr'),
      refund: newId('ctr'),
      dkIssue: newId('ctr'),
      quote: newId('ctr'),
    },
    agents: {
      ops: newId('ag'),
      maint: newId('ag'),
      guest: newId('ag'),
      rev: newId('ag'),
      dk: newId('ag'),
      report: newId('ag'),
      source: newId('ag'),
    },
    knowledge: {
      sla: newId('ks'),
      handbook: newId('ks'),
      checkin: newId('ks'),
      ngn: newId('ks'),
    },
    connections: { smsGateway: 'conn_sms_gateway', payments: 'conn_payments' },
  };
}

/** One seeded flow: what the service creates and, for active flows, publishes once (D-102). */
export interface SampleFlow {
  /** The prototype's ID, for fixtures and logs (`f_checkin`). */
  key: string;
  workspace: SampleWorkspace;
  name: string;
  description: string;
  status: 'active' | 'draft';
  /** Change note of the published version (the prototype's latest note). */
  note: string | null;
  definition: FlowDefinition;
}

// ---------------------------------------------------------------------------------------------
// Builders

type NodeOf<T extends FlowNode['type']> = Extract<FlowNode, { type: T }>;
type Cfg<T extends FlowNode['type']> = NodeOf<T>['cfg'];

/** A step at the prototype's position. */
function step<T extends FlowNode['type']>(
  id: string,
  type: T,
  name: string,
  x: number,
  y: number,
  cfg: Cfg<T>,
): FlowNode {
  return { id, type, name, x, y, cfg } as FlowNode;
}

const edge = (from: string, to: string, port: FlowEdge['port'] = 'out'): FlowEdge => ({
  id: edgeIdFor(from, to, port),
  from,
  to,
  port,
});

/** A linear chain n1 -> n2 -> ... -> nk. */
const chain = (...ids: string[]): FlowEdge[] =>
  ids.slice(1).map((to, i) => edge(ids[i] as string, to));

function definition(
  trigger: FlowTrigger,
  settings: FlowSettings,
  nodes: FlowNode[],
  edges: FlowEdge[],
  triggerName = triggerStepName(trigger),
): FlowDefinition {
  return {
    schemaVersion: 1,
    trigger,
    settings,
    nodes: [step('n1', 'trigger', triggerName, 400, 40, { ...trigger }), ...nodes],
    edges,
  };
}

/** `{{ event.data.<key> }}` for each key (D-18 explicit mapping). */
const eventFields = (...keys: string[]): Record<string, string> =>
  Object.fromEntries(keys.map((key) => [key, `{{ event.data.${key} }}`]));

const stepField = (stepName: string, path: string) =>
  `{{ steps[${JSON.stringify(stepName)}].${path} }}`;

const settings = (
  retries: number,
  timeoutMinutes: number,
  concurrency: number,
  idempotency: string,
): FlowSettings => ({ retries, timeoutMinutes, concurrency, idempotency });

// ---------------------------------------------------------------------------------------------
// Code steps (build#22: pure code, no undefined host objects)

const READINESS_SOURCE = `export default async ({ steps }) => {
  const reservation = steps["Look up reservation"] ?? {};
  const ready = reservation.apartmentReady === true;
  return { ready, eta: ready ? "now" : (reservation.readyAt ?? null) };
};
`;

const REFUND_SOURCE = `export default async ({ event }) => {
  const requested = Number(event.data.amount);
  if (!Number.isFinite(requested) || requested <= 0) return { eligible: 0, requested: 0 };
  // Refund policy §2: 50% of unused nights; the agent and Finance review the figure.
  return { eligible: Math.round(requested * 50) / 100, requested };
};
`;

const ENRICH_SOURCE = `export default async ({ event }) => {
  const booking = event.data;
  const firstName = String(booking.guestName ?? "").trim().split(/\\s+/)[0] ?? "";
  return { firstName, nights: booking.nights ?? null, arrival: booking.arrival ?? null };
};
`;

// ---------------------------------------------------------------------------------------------
// Flows (sim-engine §8.9; copy from data.js)

function arvelFlows(refs: SampleFlowRefs): SampleFlow[] {
  const replyBase = eventFields('conversationId', 'reservationId', 'guestName');

  const checkinTrigger: FlowTrigger = {
    kind: 'contract',
    name: 'guest.checkin.early_request',
    contractId: refs.contracts.checkin,
  };
  const checkin = definition(
    checkinTrigger,
    settings(3, 30, 20, '{{ event.data.reservationId }}:{{ event.data.requestedTime }}'),
    [
      step('n2', 'record', 'Look up reservation', 400, 180, {
        connector: 'pms',
        op: 'get',
        object: 'reservation',
        key: '{{ event.data.reservationId }}',
      }),
      step('n3', 'code', 'Check apartment readiness', 400, 320, { source: READINESS_SOURCE }),
      step('n4', 'agent', 'Apply early check-in policy', 400, 460, {
        agentId: refs.agents.ops,
        instruction:
          'Decide the early check-in request using the policy. Return approve_free, approve_with_fee or needs_review with the clause.',
        decisions: ['approve_free', 'approve_with_fee', 'needs_review'],
      }),
      step('n5', 'condition', 'Approved free?', 400, 600, {
        stepNodeId: 'n4',
        field: 'decision',
        op: 'eq',
        value: 'approve_free',
      }),
      step('n6', 'approval', 'Duty manager sign-off', 700, 740, {
        title: 'Early check-in needs sign-off',
        role: 'approver',
        sla: 'PT15M',
      }),
      step('n7', 'record', 'Update arrival time', 400, 880, {
        connector: 'pms',
        op: 'update',
        object: 'reservation',
        key: '{{ event.data.reservationId }}',
        fields: { arrivalTime: '{{ event.data.requestedTime }}' },
      }),
      step('n8', 'emit', 'Hand back to Guest Experience', 400, 1020, {
        event: 'guest.reply.requested',
        topic: 'early_checkin',
        data: {
          ...replyBase,
          unit: stepField('Look up reservation', 'unit'),
          requestedTime: '{{ event.data.requestedTime }}',
          decision: stepField('Apply early check-in policy', 'decision'),
        },
      }),
      step('n9', 'emit', 'Reply with decline', 760, 1020, {
        event: 'guest.reply.requested',
        topic: 'early_checkin_declined',
        data: {
          ...replyBase,
          unit: stepField('Look up reservation', 'unit'),
          requestedTime: '{{ event.data.requestedTime }}',
          decision: stepField('Apply early check-in policy', 'decision'),
        },
      }),
    ],
    [
      ...chain('n1', 'n2', 'n3', 'n4', 'n5'),
      edge('n5', 'n7', 'true'),
      edge('n5', 'n6', 'false'),
      edge('n6', 'n7', 'approved'),
      edge('n6', 'n9', 'rejected'),
      edge('n7', 'n8'),
    ],
  );

  const maint = definition(
    { kind: 'contract', name: 'guest.issue.report', contractId: refs.contracts.issue },
    settings(3, 60, 10, '{{ event.data.reservationId }}:{{ event.data.category }}'),
    [
      step('n2', 'agent', 'Classify severity', 400, 180, {
        agentId: refs.agents.maint,
        instruction: 'Classify the fault as urgent, standard or cosmetic using the SLA.',
        decisions: ['urgent', 'standard', 'cosmetic'],
      }),
      step('n3', 'record', 'Create work order', 400, 320, {
        connector: 'work_orders',
        op: 'create',
        object: 'work_order',
        key: '',
        fields: {
          ...eventFields('reservationId', 'unit', 'category', 'description'),
          severity: stepField('Classify severity', 'decision'),
        },
      }),
      step('n4', 'emit', 'Request contractor dispatch', 400, 460, {
        event: 'maintenance.dispatch.requested',
        data: {
          workOrderId: stepField('Create work order', 'workOrderId'),
          ...eventFields('unit', 'category'),
          severity: stepField('Classify severity', 'decision'),
          ...eventFields('conversationId'),
        },
      }),
      step('n5', 'wait', 'Await dispatch confirmation', 400, 600, {
        event: 'maintenance.dispatch.confirmed',
        match: 'correlationId',
        timeout: 'PT30M',
      }),
      step('n6', 'emit', 'Ask Guest Experience to update guest', 400, 740, {
        event: 'guest.reply.requested',
        topic: 'maintenance',
        data: {
          ...replyBase,
          ...eventFields('unit'),
          contractor: stepField('Await dispatch confirmation', 'data.contractor'),
          eta: stepField('Await dispatch confirmation', 'data.eta'),
          workOrderId: stepField('Await dispatch confirmation', 'data.workOrderId'),
        },
      }),
    ],
    chain('n1', 'n2', 'n3', 'n4', 'n5', 'n6'),
  );

  const dispatch = definition(
    { kind: 'event', name: 'maintenance.dispatch.requested' },
    settings(4, 30, 10, '{{ event.id }}'),
    [
      step('n2', 'knowledge', 'Look up SLA and contractors', 400, 180, {
        sourceIds: [refs.knowledge.sla],
        query: '{{ event.data.category }} {{ event.data.severity }}',
        topK: 3,
      }),
      step('n3', 'agent', 'Choose contractor and slot', 400, 320, {
        agentId: refs.agents.maint,
        instruction: 'Pick the approved contractor and the earliest slot inside the SLA.',
        decisions: ['booked'],
        outputSchema: {
          type: 'object',
          properties: { contractor: { type: 'string' }, eta: { type: 'string' } },
          required: ['contractor', 'eta'],
        },
      }),
      step('n4', 'http', 'Book contractor by SMS', 400, 460, {
        method: 'POST',
        url: 'https://api.sms-gateway.example/v1/messages',
        connectionId: refs.connections.smsGateway,
        headers: { 'Content-Type': 'application/json' },
        body: `{
  "contractor": "${stepField('Choose contractor and slot', 'contractor')}",
  "slot": "${stepField('Choose contractor and slot', 'eta')}",
  "workOrderId": "{{ event.data.workOrderId }}",
  "unit": "{{ event.data.unit }}"
}`,
      }),
      step('n5', 'emit', 'Confirm dispatch', 400, 600, {
        event: 'maintenance.dispatch.confirmed',
        data: {
          ...eventFields('workOrderId'),
          contractor: stepField('Choose contractor and slot', 'contractor'),
          eta: stepField('Choose contractor and slot', 'eta'),
          ...eventFields('conversationId'),
        },
      }),
    ],
    chain('n1', 'n2', 'n3', 'n4', 'n5'),
  );

  const reply = definition(
    { kind: 'event', name: 'guest.reply.requested' },
    settings(3, 10, 50, '{{ event.id }}'),
    [
      step('n2', 'knowledge', 'Retrieve tone and policy', 400, 180, {
        sourceIds: [refs.knowledge.handbook, refs.knowledge.checkin],
        query: '{{ event.data.topic }}',
        topK: 3,
      }),
      step('n3', 'agent', 'Compose reply', 400, 320, {
        agentId: refs.agents.guest,
        instruction:
          'Write the reply to the guest about the outcome in the event. Under 80 words, one next step.',
        decisions: ['composed'],
      }),
      step('n4', 'message', "Send on guest's channel", 400, 460, {
        channel: 'conversation',
        to: '{{ event.data.conversationId }}',
        template: stepField('Compose reply', 'text'),
      }),
    ],
    chain('n1', 'n2', 'n3', 'n4'),
  );

  const refund = definition(
    { kind: 'contract', name: 'billing.refund.request', contractId: refs.contracts.refund },
    settings(2, 1440, 5, '{{ event.data.reservationId }}:{{ event.data.amount }}'),
    [
      step('n2', 'code', 'Calculate eligible refund', 400, 180, { source: REFUND_SOURCE }),
      step('n3', 'agent', 'Assess against refund policy', 400, 320, {
        agentId: refs.agents.rev,
        instruction: 'Recommend full, partial or decline with clause and amount.',
        decisions: ['recommend_full', 'recommend_partial', 'recommend_decline'],
      }),
      step('n4', 'approval', 'Finance approval', 400, 460, {
        title: 'Refund needs Finance approval',
        role: 'approver',
        sla: 'PT4H',
      }),
      step('n5', 'http', 'Issue refund via payment provider', 260, 600, {
        method: 'POST',
        url: 'https://api.payments.example/v1/refunds',
        connectionId: refs.connections.payments,
        headers: { 'Content-Type': 'application/json' },
        body: `{
  "reservationId": "{{ event.data.reservationId }}",
  "amount": ${stepField('Calculate eligible refund', 'eligible')},
  "currency": "{{ event.data.currency }}"
}`,
      }),
      step('n6', 'emit', 'Tell guest refund is approved', 260, 740, {
        event: 'guest.reply.requested',
        topic: 'refund_approved',
        data: {
          ...replyBase,
          amount: stepField('Calculate eligible refund', 'eligible'),
          ...eventFields('currency'),
        },
      }),
      step('n7', 'emit', 'Tell guest refund is declined', 600, 600, {
        event: 'guest.reply.requested',
        topic: 'refund_declined',
        data: { ...replyBase, ...eventFields('amount', 'currency') },
      }),
    ],
    [
      ...chain('n1', 'n2', 'n3', 'n4'),
      edge('n4', 'n5', 'approved'),
      edge('n4', 'n7', 'rejected'),
      edge('n5', 'n6'),
    ],
  );

  const welcome = definition(
    { kind: 'webhook', name: 'pms.booking.created' },
    // D-11: delays count toward the run timeout, so the welcome flow may wait up to 366 days.
    settings(3, 527_040, 50, '{{ event.data.reservationId }}'),
    [
      step('n2', 'code', 'Enrich booking', 400, 180, { source: ENRICH_SOURCE }),
      step('n3', 'delay', 'Wait until 3 days before arrival', 400, 320, {
        duration: `until ${stepField('Enrich booking', 'arrival')} - P3D`,
      }),
      step('n4', 'emit', 'Ask Guest Experience to welcome', 400, 460, {
        event: 'guest.reply.requested',
        topic: 'welcome',
        data: {
          ...eventFields('conversationId', 'reservationId', 'guestName', 'unit'),
          firstName: stepField('Enrich booking', 'firstName'),
          arrival: stepField('Enrich booking', 'arrival'),
        },
      }),
    ],
    chain('n1', 'n2', 'n3', 'n4'),
  );

  const late = definition(
    { kind: 'event', name: 'guest.checkout.late_request' },
    settings(3, 30, 20, '{{ event.data.reservationId }}'),
    [
      step('n2', 'record', 'Look up next arrival', 400, 180, {
        connector: 'pms',
        op: 'get',
        object: 'reservation',
        key: '{{ event.data.unit }}',
      }),
    ],
    chain('n1', 'n2'),
  );

  return [
    {
      key: 'f_checkin',
      workspace: 'arvel',
      name: 'Early check-in request',
      description:
        'Applies the arrival policy, gets sign-off when a fee or review is needed, updates the PMS and hands back to Guest Experience.',
      status: 'active',
      note: 'Sign-off only when not free',
      definition: checkin,
    },
    {
      key: 'f_maint',
      workspace: 'arvel',
      name: 'Maintenance triage',
      description:
        'Classifies a reported fault, raises a work order, asks the dispatch flow for a contractor and waits for the confirmation.',
      status: 'active',
      note: 'Await confirmation instead of polling',
      definition: maint,
    },
    {
      key: 'f_dispatch',
      workspace: 'arvel',
      name: 'Contractor dispatch',
      description:
        'Listens for dispatch requests, picks the approved contractor and slot that meets the SLA, books them and confirms back.',
      status: 'active',
      note: 'Emits confirmation event',
      definition: dispatch,
    },
    {
      key: 'f_reply',
      workspace: 'arvel',
      name: 'Guest reply',
      description:
        "Any flow can ask Guest Experience to write to a guest. The agent composes the reply in house tone and sends it on the guest's channel.",
      status: 'active',
      note: 'Channel follows the conversation',
      definition: reply,
    },
    {
      key: 'f_refund',
      workspace: 'arvel',
      name: 'Refund request',
      description:
        'Calculates the eligible amount, gets a policy recommendation, and only moves money after Finance approves.',
      status: 'active',
      note: 'Finance approval on every refund',
      definition: refund,
    },
    {
      key: 'f_welcome',
      workspace: 'arvel',
      name: 'New booking welcome',
      description:
        'When the PMS creates a booking, enrich it and ask Guest Experience to send a welcome three days before arrival.',
      status: 'active',
      note: 'Welcome goes through Guest Experience',
      definition: welcome,
    },
    {
      key: 'f_late',
      workspace: 'arvel',
      name: 'Late check-out request',
      description: 'Draft: mirror of early check-in for departures. Not published yet.',
      status: 'draft',
      note: null,
      definition: late,
    },
  ];
}

function ndkFlows(refs: SampleFlowRefs): SampleFlow[] {
  const dkIssue = definition(
    { kind: 'contract', name: 'guest.issue.report', contractId: refs.contracts.dkIssue },
    settings(3, 60, 10, '{{ event.id }}'),
    [
      step('n2', 'agent', 'Classify severity', 400, 180, {
        agentId: refs.agents.dk,
        instruction: 'Classify as urgent, standard or cosmetic.',
        decisions: ['urgent', 'standard', 'cosmetic'],
      }),
      step('n3', 'record', 'Create work order', 400, 320, {
        connector: 'work_orders',
        op: 'create',
        object: 'work_order',
        key: '',
        fields: {
          ...eventFields('reservationId', 'unit', 'description'),
          severity: stepField('Classify severity', 'decision'),
        },
      }),
      step('n4', 'message', 'Notify caretaker', 400, 460, {
        channel: 'sms',
        to: 'Caretaker rota',
        template: `New ${stepField('Classify severity', 'decision')} fault in {{ event.data.unit }}`,
      }),
    ],
    chain('n1', 'n2', 'n3', 'n4'),
  );

  const digest = definition(
    { kind: 'schedule', name: 'schedule.daily_digest', cron: '0 7 * * *' },
    settings(2, 15, 1, '{{ event.data.firedAt }}'),
    [
      // build#22: the occupancy query is the PMS connector's `occupancy` object (D-17).
      step('n2', 'record', 'Query occupancy', 400, 180, {
        connector: 'pms',
        op: 'get',
        object: 'occupancy',
        key: '{{ event.data.firedAt }}',
      }),
      step('n3', 'agent', 'Summarise for the team', 400, 320, {
        agentId: refs.agents.report,
        instruction: 'Five bullet digest.',
        decisions: ['written'],
      }),
      step('n4', 'message', 'Email the team', 400, 460, {
        channel: 'email',
        to: 'ops-cph@nqg.example',
        template: stepField('Summarise for the team', 'text'),
      }),
    ],
    chain('n1', 'n2', 'n3', 'n4'),
    'Schedule: 07:00 daily',
  );

  return [
    {
      key: 'f_dk_issue',
      workspace: 'ndk',
      name: 'Maintenance triage (DK)',
      description: 'Copenhagen fault handling.',
      status: 'active',
      note: 'First version',
      definition: dkIssue,
    },
    {
      key: 'f_digest',
      workspace: 'ndk',
      name: 'Daily occupancy digest',
      description: 'Every morning: query occupancy, summarise, email the team.',
      status: 'active',
      note: 'Moved to 07:00',
      definition: digest,
    },
  ];
}

function ngnFlows(refs: SampleFlowRefs): SampleFlow[] {
  const quote = definition(
    { kind: 'contract', name: 'ngn.quote.request', contractId: refs.contracts.quote },
    settings(3, 240, 10, '{{ event.data.clientId }}:{{ event.data.moveIn }}'),
    [
      step('n2', 'knowledge', 'Search supplier directory', 400, 180, {
        sourceIds: [refs.knowledge.ngn],
        query: '{{ event.data.city }} {{ event.data.budget }}',
        topK: 8,
      }),
      step('n3', 'agent', 'Shortlist three suppliers', 400, 320, {
        agentId: refs.agents.source,
        instruction: 'Shortlist three with trade-offs.',
        decisions: ['shortlisted'],
        outputSchema: {
          type: 'object',
          properties: {
            shortlist: { type: 'array', items: { type: 'string' }, minItems: 1, maxItems: 3 },
          },
          required: ['shortlist'],
        },
      }),
      step('n4', 'approval', 'Account manager approval', 400, 460, {
        title: 'Quote ready for review',
        role: 'approver',
        sla: 'PT2H',
      }),
      step('n5', 'emit', 'Publish quote to client portal', 400, 600, {
        event: 'ngn.quote.ready',
        data: {
          ...eventFields('clientId', 'city'),
          options: stepField('Shortlist three suppliers', 'shortlist'),
        },
      }),
    ],
    [...chain('n1', 'n2', 'n3', 'n4'), edge('n4', 'n5', 'approved')],
  );

  return [
    {
      key: 'f_quote',
      workspace: 'ngn',
      name: 'Supplier quote',
      description:
        'Shortlist suppliers for a relocation brief, account manager approves, quote is published to the client portal.',
      status: 'active',
      note: 'First version',
      definition: quote,
    },
  ];
}

/** The flows of one prototype workspace, in the prototype's order. */
export function sampleFlowsFor(workspace: SampleWorkspace, refs: SampleFlowRefs): SampleFlow[] {
  switch (workspace) {
    case 'arvel':
      return arvelFlows(refs);
    case 'ndk':
      return ndkFlows(refs);
    case 'ngn':
      return ngnFlows(refs);
  }
}
