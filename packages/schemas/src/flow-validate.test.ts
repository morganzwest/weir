// validateFlow (FR-64, FR-34): one case per rule, plus the issue shape the builder relies on.

import { describe, expect, it } from 'vitest';
import type { FlowDraft } from './flow';
import { blankFlowDraft } from './flow-storage';
import {
  agentOutputSchemaProblem,
  FLOW_VALIDATION_COPY,
  type FlowValidationContext,
  type FlowValidationContract,
  type FlowValidationHubspot,
  flowErrorsAsFieldIssues,
  hubspotMessageProblem,
  sideEffectsBeforeApproval,
  validateFlow,
} from './flow-validate';

const tid = (prefix: string, n = 0) =>
  `${prefix}_01jf8z3k5m6n7p8q9r0s1t2v${String(n).padStart(2, '0')}`;

const AGENT = tid('ag');
const CONTRACT = tid('ctr');
const SOURCE = tid('ks');

type Node = FlowDraft['nodes'][number];
type Edge = FlowDraft['edges'][number];

const node = (
  id: string,
  type: Node['type'],
  name: string,
  cfg: Record<string, unknown>,
): Node => ({
  id,
  type,
  name,
  x: 0,
  y: 0,
  cfg,
});
const edge = (from: string, to: string, port: Edge['port'] = 'out'): Edge => ({
  id: `${from}-${to}-${port}`,
  from,
  to,
  port,
});

const EMIT = { event: 'guest.reply.requested', data: { id: '{{ event.data.id }}' } };
const AGENT_CFG = { agentId: AGENT, instruction: 'Decide.', decisions: ['yes', 'no'] };
const APPROVAL = { title: 'Sign off', role: 'approver', sla: 'PT15M' };
const CONDITION = { stepNodeId: 'a', field: 'decision', op: 'eq', value: 'yes' };

/** A trigger followed by the given steps chained with `out` (override edges to branch). */
function flow(
  steps: Node[],
  edges?: Edge[],
  trigger: FlowDraft['trigger'] = { kind: 'event', name: 'guest.checkout.late_request' },
): FlowDraft {
  const blank = blankFlowDraft(trigger);
  const ids = ['n1', ...steps.map((s) => s.id)];
  return {
    ...blank,
    nodes: [...blank.nodes, ...steps],
    edges: edges ?? ids.slice(1).map((id, i) => edge(ids[i] as string, id)),
  };
}

const contract = (over: Partial<FlowValidationContract> = {}): FlowValidationContract => ({
  name: 'billing.refund.request',
  risk: 'high',
  status: 'active',
  requiredFields: ['reservationId'],
  ...over,
});

function context(over: Partial<FlowValidationContext> = {}): FlowValidationContext {
  return {
    approvalTier: 'high',
    agents: new Map([
      [
        AGENT,
        { name: 'Ops', status: 'active', providerLabel: 'Anthropic', providerConnected: true },
      ],
    ]),
    contractsById: new Map([[CONTRACT, contract()]]),
    contractsByName: new Map([['billing.refund.request', contract()]]),
    knowledgeSourceIds: new Set([SOURCE]),
    webhookEvents: new Set(['pms.booking.created']),
    ...over,
  };
}

const CONTRACT_TRIGGER = {
  kind: 'contract',
  name: 'billing.refund.request',
  contractId: CONTRACT,
} as const;

const codes = (draft: unknown, ctx?: FlowValidationContext) =>
  validateFlow(draft, ctx).issues.map((i) => `${i.severity}:${i.code}`);

describe('validateFlow', () => {
  it('passes a sound flow with no issues and returns the parsed definition', () => {
    const result = validateFlow(flow([node('e', 'emit', 'Reply', EMIT)]), context());
    expect(result.ok).toBe(true);
    expect(result.issues).toEqual([]);
    expect(result.definition?.nodes).toHaveLength(2);
  });

  it('refuses something that is not a draft at all', () => {
    const result = validateFlow({ schemaVersion: 2 });
    expect(result.ok).toBe(false);
    expect(result.errors.map((i) => i.code)).toContain('invalid_draft');
  });

  describe('trigger', () => {
    it('needs exactly one trigger', () => {
      const draft = flow([node('e', 'emit', 'Reply', EMIT)], []);
      expect(codes({ ...draft, nodes: draft.nodes.slice(1) })).toContain('error:trigger_count');
    });

    it('needs a configured trigger', () => {
      const draft = flow([node('e', 'emit', 'Reply', EMIT)], undefined, {
        kind: 'event',
        name: '',
      });
      const found = validateFlow(draft).errors.find((i) => i.code === 'trigger_missing');
      expect(found).toMatchObject({
        nodeId: 'n1',
        message: 'The trigger has no event or contract.',
      });
    });

    it('needs a valid cron on a schedule trigger', () => {
      const draft = flow([node('e', 'emit', 'Reply', EMIT)], undefined, {
        kind: 'schedule',
        name: 'schedule.daily',
        cron: '0 7 *',
      });
      expect(codes(draft)).toContain('error:trigger_cron');
    });

    it('needs the trigger connected', () => {
      const result = validateFlow(flow([node('e', 'emit', 'Reply', EMIT)], []));
      expect(result.errors).toContainEqual({
        severity: 'error',
        code: 'trigger_unconnected',
        message: 'Connect the trigger to the first step.',
        nodeId: 'n1',
        path: 'nodes.0',
      });
    });
  });

  it('refuses a connection that loops back (D-10) and names the edge', () => {
    const draft = flow(
      [
        node('a', 'code', 'One', { source: 'return 1' }),
        node('b', 'code', 'Two', { source: 'return 2' }),
      ],
      [edge('n1', 'a'), edge('a', 'b'), edge('b', 'a')],
    );
    const cycle = validateFlow(draft).errors.find((i) => i.code === 'cycle');
    expect(cycle).toMatchObject({ edgeId: 'b-a-out', path: 'edges.2' });
  });

  it('warns about steps the trigger cannot reach', () => {
    const draft = flow(
      [node('e', 'emit', 'Reply', EMIT), node('x', 'code', 'Orphan', { source: 'return 1' })],
      [edge('n1', 'e')],
    );
    const result = validateFlow(draft);
    expect(result.ok).toBe(true);
    expect(result.warnings).toEqual([
      {
        severity: 'warning',
        code: 'unreachable',
        message: FLOW_VALIDATION_COPY.unreachable('Orphan'),
        nodeId: 'x',
        path: 'nodes.2',
      },
    ]);
  });

  describe('agent step', () => {
    const agentFlow = (cfg: Record<string, unknown> = AGENT_CFG) =>
      flow([node('a', 'agent', 'Decide', cfg)]);

    it('needs an agent', () => {
      expect(codes(agentFlow({ ...AGENT_CFG, agentId: '' }), context())).toEqual([
        'error:agent_missing',
      ]);
    });

    it('refuses an agent that no longer exists (D-12)', () => {
      expect(codes(agentFlow(), context({ agents: new Map() }))).toEqual(['error:agent_not_found']);
    });

    it('refuses an agent whose provider is not connected', () => {
      const agents = new Map([
        [
          AGENT,
          { name: 'Ops', status: 'paused', providerLabel: 'OpenAI', providerConnected: false },
        ],
      ] as const);
      const result = validateFlow(agentFlow(), context({ agents }));
      expect(result.errors).toEqual([
        expect.objectContaining({
          code: 'agent_provider_disconnected',
          message: 'Ops uses OpenAI, which is not connected.',
          nodeId: 'a',
          path: 'nodes.1.cfg.agentId',
        }),
      ]);
    });

    it('refuses a Jev, which cannot decide a flow step in v1 (D-256)', () => {
      const agents = new Map([
        [
          AGENT,
          {
            name: 'Triage',
            kind: 'jev',
            status: 'active',
            providerLabel: '',
            providerConnected: false,
          },
        ],
      ] as const);
      expect(validateFlow(agentFlow(), context({ agents })).errors).toEqual([
        expect.objectContaining({
          code: 'agent_rules_based',
          message: FLOW_VALIDATION_COPY.agentRulesBased('Triage'),
          path: 'nodes.1.cfg.agentId',
        }),
      ]);
    });

    it('warns when the agent is paused', () => {
      const agents = new Map([
        [
          AGENT,
          { name: 'Ops', status: 'paused', providerLabel: 'OpenAI', providerConnected: true },
        ],
      ] as const);
      const result = validateFlow(agentFlow(), context({ agents }));
      expect(result.ok).toBe(true);
      expect(codes(agentFlow(), context({ agents }))).toEqual(['warning:agent_paused']);
    });

    it('needs at least one decision', () => {
      expect(codes(agentFlow({ ...AGENT_CFG, decisions: [] }))).toContain(
        'error:decisions_missing',
      );
    });

    it('refuses an output schema the agent step could not answer (D-125)', () => {
      const cfg = { ...AGENT_CFG, outputSchema: { type: 'object', properties: { reason: {} } } };
      expect(validateFlow(agentFlow(cfg), context()).errors).toEqual([
        expect.objectContaining({
          code: 'agent_output_schema',
          message: FLOW_VALIDATION_COPY.outputSchemaReserved,
        }),
      ]);
    });
  });

  describe('condition step', () => {
    const cond = (cfg: Record<string, unknown>, edges?: Edge[]) =>
      flow(
        [
          node('a', 'code', 'Score', { source: 'return 1' }),
          node('c', 'condition', 'High?', cfg),
          node('t', 'emit', 'Yes', EMIT),
          node('f', 'emit', 'No', EMIT),
        ],
        edges ?? [edge('n1', 'a'), edge('a', 'c'), edge('c', 't', 'true'), edge('c', 'f', 'false')],
      );

    it('needs a source step', () => {
      expect(codes(cond({ ...CONDITION, stepNodeId: '' }))).toContain('error:condition_source');
    });

    it('reads an upstream step', () => {
      expect(codes(cond({ ...CONDITION, stepNodeId: 't' }))).toContain('error:condition_upstream');
    });

    it('needs a comparison value', () => {
      expect(codes(cond({ ...CONDITION, value: '' }))).toContain('error:condition_value');
    });

    it('warns once per unconnected branch', () => {
      const result = validateFlow(
        cond(CONDITION, [edge('n1', 'a'), edge('a', 'c'), edge('c', 't', 'true'), edge('t', 'f')]),
      );
      expect(result.ok).toBe(true);
      expect(result.warnings).toEqual([
        expect.objectContaining({
          code: 'condition_branch_unconnected',
          message: 'The false branch is not connected; the run will end there.',
          nodeId: 'c',
        }),
      ]);
    });
  });

  it('needs an approved branch on an approval step', () => {
    const draft = flow(
      [node('ap', 'approval', 'Sign off', APPROVAL), node('e', 'emit', 'Reply', EMIT)],
      [edge('n1', 'ap'), edge('ap', 'e', 'rejected')],
    );
    expect(validateFlow(draft).errors).toEqual([
      expect.objectContaining({ code: 'approved_branch', nodeId: 'ap' }),
    ]);
  });

  describe('emit step', () => {
    it('needs a valid event name', () => {
      expect(codes(flow([node('e', 'emit', 'Reply', { event: 'Nope' })]))).toContain(
        'error:emit_event',
      );
    });

    it("does not emit the flow's own trigger", () => {
      const cfg = { event: 'guest.checkout.late_request' };
      expect(codes(flow([node('e', 'emit', 'Again', cfg)]))).toContain('error:emit_loop');
    });

    it('warns when it sends no data to a contract with required fields (D-18)', () => {
      const cfg = { event: 'billing.refund.request' };
      const result = validateFlow(flow([node('e', 'emit', 'Raise', cfg)]), context());
      expect(result.ok).toBe(true);
      expect(result.warnings).toEqual([
        expect.objectContaining({
          code: 'emit_no_data',
          message: 'This step sends no data, but billing.refund.request requires reservationId.',
          path: 'nodes.1.cfg.data',
        }),
      ]);
    });
  });

  it('needs a valid event on a wait step', () => {
    const cfg = { event: '', match: 'correlationId', timeout: 'PT30M' };
    expect(codes(flow([node('w', 'wait', 'Wait', cfg)]))).toContain('error:wait_event');
  });

  it('needs an https URL on an http step', () => {
    const cfg = { method: 'POST', url: 'http://api.example.com/x' };
    const found = validateFlow(flow([node('h', 'http', 'Call', cfg)])).errors[0];
    expect(found).toMatchObject({ code: 'http_url', message: 'Use an https URL.', nodeId: 'h' });
  });

  describe('knowledge step', () => {
    const kn = (sourceIds: string[]) =>
      flow([node('k', 'knowledge', 'Search', { sourceIds, query: 'refunds', topK: 3 })]);

    it('warns when no sources are selected', () => {
      const result = validateFlow(kn([]));
      expect(result.ok).toBe(true);
      expect(codes(kn([]))).toEqual(['warning:knowledge_no_sources']);
    });

    it('warns when a selected source no longer exists (D-12)', () => {
      expect(codes(kn([SOURCE]), context({ knowledgeSourceIds: new Set() }))).toEqual([
        'warning:knowledge_source_missing',
      ]);
    });
  });

  it('warns about duplicate step names (checkpoint keys)', () => {
    const draft = flow([node('a', 'emit', 'Reply', EMIT), node('b', 'emit', 'reply', EMIT)]);
    expect(validateFlow(draft).warnings).toEqual([
      expect.objectContaining({
        code: 'duplicate_step_name',
        message: FLOW_VALIDATION_COPY.duplicateName('reply'),
        nodeId: 'b',
      }),
    ]);
  });

  describe('contract trigger', () => {
    it('refuses a contract that no longer exists', () => {
      const draft = flow([node('e', 'emit', 'Reply', EMIT)], undefined, CONTRACT_TRIGGER);
      expect(codes(draft, context({ contractsById: new Map() }))).toEqual([
        'error:contract_not_found',
      ]);
    });

    it('refuses a trigger name that is not the contract name', () => {
      const draft = flow([node('e', 'emit', 'Reply', EMIT)], undefined, {
        ...CONTRACT_TRIGGER,
        name: 'billing.refund.other',
      });
      const ctx = context({ contractsById: new Map([[CONTRACT, contract({ risk: 'low' })]]) });
      expect(codes(draft, ctx)).toEqual(['error:contract_mismatch']);
    });

    it('warns when the contract is deprecated', () => {
      const draft = flow([node('e', 'emit', 'Reply', EMIT)], undefined, CONTRACT_TRIGGER);
      const ctx = context({
        contractsById: new Map([[CONTRACT, contract({ risk: 'low', status: 'deprecated' })]]),
      });
      expect(codes(draft, ctx)).toEqual(['warning:contract_deprecated']);
    });
  });

  describe('FR-34 approval rule', () => {
    const steps = [
      node('r', 'record', 'Look up booking', {
        connector: 'pms',
        op: 'get',
        object: 'reservation',
        key: '{{ event.data.id }}',
      }),
      node('ap', 'approval', 'Sign off', APPROVAL),
      node('e', 'emit', 'Reply', EMIT),
    ];
    const chained = [edge('n1', 'r'), edge('r', 'ap'), edge('ap', 'e', 'approved')];

    it('refuses a side effect a run can reach before any approval', () => {
      const draft = flow(steps, chained, CONTRACT_TRIGGER);
      const result = validateFlow(draft, context());
      expect(result.errors).toEqual([
        {
          severity: 'error',
          code: 'approval_required',
          message: 'billing.refund.request is high risk: add an approval before Look up booking.',
          nodeId: 'r',
          path: 'nodes.1',
        },
      ]);
    });

    it('accepts side effects that follow an approval, on either branch', () => {
      const draft = flow(
        [...steps, node('d', 'emit', 'Decline', EMIT)],
        [
          edge('n1', 'ap'),
          edge('ap', 'r', 'approved'),
          edge('r', 'e'),
          edge('ap', 'd', 'rejected'),
        ],
        CONTRACT_TRIGGER,
      );
      expect(validateFlow(draft, context()).errors).toEqual([]);
    });

    it('applies only at or above the workspace approval tier', () => {
      const draft = flow(steps, chained, CONTRACT_TRIGGER);
      const medium = new Map([[CONTRACT, contract({ risk: 'medium' })]]);
      expect(validateFlow(draft, context({ contractsById: medium })).ok).toBe(true);
      expect(
        validateFlow(draft, context({ contractsById: medium, approvalTier: 'medium' })).ok,
      ).toBe(false);
    });
  });

  it('warns when no active webhook sends the trigger event (D-13, D-145)', () => {
    const draft = flow([node('e', 'emit', 'Reply', EMIT)], undefined, {
      kind: 'webhook',
      name: 'pms.booking.updated',
    });
    expect(codes(draft, context())).toEqual(['warning:webhook_missing']);
  });

  it('lists errors before warnings and maps errors to field issues for ValidationFailed', () => {
    const draft = flow(
      [node('e', 'emit', 'Reply', { event: 'Nope' }), node('x', 'code', 'Orphan', { source: '1' })],
      [edge('n1', 'e')],
    );
    const result = validateFlow(draft);
    expect(result.issues.map((i) => i.severity)).toEqual(['error', 'warning']);
    expect(flowErrorsAsFieldIssues(result)).toEqual([
      {
        path: 'nodes.1.cfg.event',
        message: 'Emit needs a valid event name, e.g. guest.reply.requested',
      },
    ]);
  });
});

describe('template references (D-153)', () => {
  const REFUND = contract({
    fields: [
      { name: 'reservationId', type: 'string' },
      { name: 'amount', type: 'number' },
    ],
  });
  const ctx = () =>
    context({
      contractsById: new Map([[CONTRACT, REFUND]]),
      contractsByName: new Map([['billing.refund.request', REFUND]]),
    });
  const agent = node('a', 'agent', 'Refund agent', {
    ...AGENT_CFG,
    outputSchema: { type: 'object', properties: { amount: { type: 'number' } } },
  });
  const emit = (data: Record<string, string>, id = 'e') =>
    node(id, 'emit', `Pay ${id}`, { event: 'billing.refund.request', data });
  const referenceErrors = (draft: FlowDraft, c?: FlowValidationContext) =>
    validateFlow(draft, c).errors.filter((i) => i.code.startsWith('template_'));

  it('refuses a reference to a step that no longer exists', () => {
    const draft = flow([emit({ amount: '{{ steps["Refund agent"].amount }}' })], undefined);
    const [found] = referenceErrors(draft);
    expect(found).toMatchObject({
      severity: 'error',
      code: 'template_step_missing',
      nodeId: 'e',
      path: 'nodes.1.cfg.data.amount',
    });
    expect(found?.message).toContain('no step named “Refund agent”');
  });

  it('refuses a reference to a step that does not run before the reader', () => {
    // The emit runs first, the agent after it.
    const draft = flow([emit({ amount: '{{ steps["Refund agent"].amount }}' }), agent]);
    expect(referenceErrors(draft).map((i) => i.code)).toEqual(['template_step_not_upstream']);
  });

  it('refuses a field the source does not have (contract field removed, output renamed)', () => {
    const draft = flow(
      [agent, emit({ amount: '{{ steps["Refund agent"].total }}', id: '{{ event.data.gone }}' })],
      undefined,
      CONTRACT_TRIGGER,
    );
    expect(referenceErrors(draft, ctx()).map((i) => `${i.code}:${i.path}`)).toEqual([
      'template_field_missing:nodes.2.cfg.data.amount',
      'template_field_missing:nodes.2.cfg.data.id',
    ]);
    // Without the contract's fields the event data is undeclared, so only the step field counts.
    expect(referenceErrors(draft).map((i) => i.code)).toEqual(['template_field_missing']);
  });

  it('refuses a value whose type does not fit the setting', () => {
    const draft = flow(
      [agent, emit({ amount: '{{ event.data.reservationId }}' })],
      undefined,
      CONTRACT_TRIGGER,
    );
    const [found] = referenceErrors(draft, ctx());
    expect(found).toMatchObject({ code: 'template_type_mismatch', nodeId: 'e' });
    expect(found?.message).toBe(
      'Data amount needs a number, but event.data.reservationId is text.',
    );
  });

  it('never blocks references into undeclared output (code steps, HTTP bodies)', () => {
    const draft = flow(
      [
        node('c', 'code', 'Compute', { source: 'return 1' }),
        emit({ amount: '{{ steps["Compute"].eligible }}' }),
      ],
      undefined,
      CONTRACT_TRIGGER,
    );
    expect(referenceErrors(draft, ctx())).toEqual([]);
  });
});

describe('sideEffectsBeforeApproval', () => {
  it('stops at approval steps and ignores steps without side effects', () => {
    const draft = flow([
      node('c', 'code', 'Compute', { source: 'return 1' }),
      node('m', 'message', 'Text', {}),
      node('ap', 'approval', 'Sign off', APPROVAL),
      node('h', 'http', 'Call', {}),
    ]);
    expect(sideEffectsBeforeApproval(draft).map((n) => n.id)).toEqual(['m']);
  });

  it('counts a code step with connections as a side effect (D-155)', () => {
    const draft = flow([
      node('c', 'code', 'Compute', { source: 'return 1', connectionIds: [] }),
      node('k', 'code', 'Call PMS', { source: 'return 1', connectionIds: ['con_pms'] }),
    ]);
    expect(sideEffectsBeforeApproval(draft).map((n) => n.id)).toEqual(['k']);
  });

  it('lets read-only connector lookups run before the approval (D-314)', () => {
    const draft = flow([
      node('f', 'mcp', 'Find the booking', { contract: 'pms.search_bookings' }),
      node('n', 'mcp', 'Add a note', { contract: 'hubspot.add_note' }),
    ]);
    expect(sideEffectsBeforeApproval(draft).map((n) => n.id)).toEqual(['f', 'n']);
    expect(
      sideEffectsBeforeApproval(draft, new Set(['pms.search_bookings'])).map((n) => n.id),
    ).toEqual(['n']);
  });
});

describe('agentOutputSchemaProblem', () => {
  it('accepts no schema and an object schema; refuses the rest', () => {
    expect(agentOutputSchemaProblem(undefined)).toBeNull();
    expect(agentOutputSchemaProblem({ properties: { amount: { type: 'number' } } })).toBeNull();
    expect(agentOutputSchemaProblem({ type: 'string' })).toBe(
      FLOW_VALIDATION_COPY.outputSchemaNotObject,
    );
    expect(agentOutputSchemaProblem({ properties: {}, required: ['missing'] })).toBe(
      FLOW_VALIDATION_COPY.outputSchemaInvalid,
    );
    const refuse = () => {
      throw new Error('strict mode');
    };
    expect(agentOutputSchemaProblem({ properties: { a: { type: 'nope' } } }, refuse)).toBe(
      FLOW_VALIDATION_COPY.outputSchemaInvalid,
    );
  });
});

describe('WhatsApp, SMS and email message steps (D-237)', () => {
  const HSC = tid('hsc', 1);
  const OTHER = tid('hsc', 2);
  const hub = (over: Partial<FlowValidationHubspot> = {}): FlowValidationHubspot => ({
    name: 'Guest help desk',
    status: 'active',
    channels: new Set(['email', 'sms']),
    accounts: new Map([
      ['56', 'email'],
      ['57', 'sms'],
    ]),
    ...over,
  });
  const connections = new Map([
    [HSC, hub()],
    [OTHER, hub({ name: 'Old desk', status: 'paused' })],
  ]);
  const message = (cfg: Record<string, unknown>) => ({
    to: '{{ event.data.phone }}',
    template: 'Your room is ready.',
    ...cfg,
  });

  it('needs an active connection with the channel, the chosen one or any', () => {
    expect(hubspotMessageProblem(message({ channel: 'sms' }), connections)).toBeNull();
    expect(
      hubspotMessageProblem(message({ channel: 'email', hubspotConnectionId: HSC }), connections),
    ).toBeNull();
    expect(hubspotMessageProblem(message({ channel: 'whatsapp' }), connections)).toEqual({
      code: 'hubspot_channel_unavailable',
      message: FLOW_VALIDATION_COPY.hubspotNone('WhatsApp messages'),
      field: 'channel',
    });
    expect(hubspotMessageProblem(message({ channel: 'sms' }), new Map())).toMatchObject({
      code: 'hubspot_channel_unavailable',
      field: 'channel',
    });
    // Web chat and conversation replies never need HubSpot.
    expect(hubspotMessageProblem(message({ channel: 'webchat' }), new Map())).toBeNull();
    expect(hubspotMessageProblem(message({ channel: 'conversation' }), new Map())).toBeNull();
  });

  it('names a chosen connection that is gone, paused or without the channel or account', () => {
    expect(
      hubspotMessageProblem(
        message({ channel: 'sms', hubspotConnectionId: tid('hsc', 9) }),
        connections,
      ),
    ).toEqual({
      code: 'hubspot_connection_missing',
      message: FLOW_VALIDATION_COPY.hubspotNotFound,
      field: 'hubspotConnectionId',
    });
    expect(
      hubspotMessageProblem(message({ channel: 'sms', hubspotConnectionId: OTHER }), connections),
    ).toMatchObject({ message: FLOW_VALIDATION_COPY.hubspotInactive('Old desk') });
    expect(
      hubspotMessageProblem(
        message({ channel: 'whatsapp', hubspotConnectionId: HSC }),
        connections,
      ),
    ).toMatchObject({
      message: FLOW_VALIDATION_COPY.hubspotNoChannel('Guest help desk', 'WhatsApp messages'),
      field: 'hubspotConnectionId',
    });
    expect(
      hubspotMessageProblem(
        message({ channel: 'sms', hubspotConnectionId: HSC, channelAccountId: '56' }),
        connections,
      ),
    ).toMatchObject({
      message: FLOW_VALIDATION_COPY.hubspotAccountMissing('Guest help desk'),
      field: 'channelAccountId',
    });
  });

  it('reports it as an error on the step, only when the workspace was read', () => {
    const draft = flow([node('m', 'message', 'Text the guest', message({ channel: 'sms' }))]);
    expect(codes(draft, context({ hubspotConnections: new Map() }))).toContain(
      'error:hubspot_channel_unavailable',
    );
    expect(codes(draft, context({ hubspotConnections: connections }))).not.toContain(
      'error:hubspot_channel_unavailable',
    );
    expect(codes(draft, context())).not.toContain('error:hubspot_channel_unavailable');
  });

  it('warns that HubSpot does not send WhatsApp messages through its API, without blocking', () => {
    const withWhatsapp = new Map([
      [HSC, hub({ channels: new Set(['whatsapp']), accounts: new Map([['58', 'whatsapp']]) })],
    ]);
    const draft = flow([
      node('m', 'message', 'Message the guest', message({ channel: 'whatsapp' })),
    ]);
    const found = codes(draft, context({ hubspotConnections: withWhatsapp }));
    expect(found).toContain('warning:hubspot_whatsapp_api');
    expect(found.filter((c) => c.startsWith('error:'))).toEqual([]);
  });
});
