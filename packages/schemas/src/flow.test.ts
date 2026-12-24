import { describe, expect, it } from 'vitest';
import type { z } from 'zod';
import {
  agentConfigSchema,
  approvalConfigSchema,
  attachmentLinkProblem,
  codeConfigSchema,
  conditionConfigSchema,
  DEFAULT_FLOW_SETTINGS,
  delayConfigSchema,
  edgeIdFor,
  emitConfigSchema,
  evaluateCondition,
  FLOW_COPY,
  type FlowDefinition,
  type FlowNode,
  flowDefinitionSchema,
  flowDraftSchema,
  flowSettingsSchema,
  flowTriggerSchema,
  httpConfigSchema,
  httpUrlProblem,
  knowledgeConfigSchema,
  MESSAGE_ATTACHMENT_COPY,
  messageConfigSchema,
  NODE_CONFIG_SCHEMAS,
  normaliseFlowDefinition,
  parseNodeConfig,
  recordConfigSchema,
  waitConfigSchema,
} from './flow';
import { NODE_TYPES, nextNode } from './flow-graph';

const tid = (prefix: string, n = 0) =>
  `${prefix}_01jf8z3k5m6n7p8q9r0s1t2v${String(n).padStart(2, '0')}`;

const AGENT = tid('ag');
const CONTRACT = tid('ctr');
const SOURCE = tid('ks');

/** Messages of a failed parse, keyed by dotted path. */
function issues(schema: z.ZodType, value: unknown): Record<string, string[]> {
  const result = schema.safeParse(value);
  const out: Record<string, string[]> = {};
  for (const issue of result.error?.issues ?? []) {
    const key = issue.path.join('.');
    out[key] = [...(out[key] ?? []), issue.message];
  }
  return out;
}

const messages = (schema: z.ZodType, value: unknown) => Object.values(issues(schema, value)).flat();

const at = (x: number, y: number) => ({ x, y });

/** Seeded f_checkin (build-pages §5, translated per Appendix A build#7). */
function checkinFlow(): FlowDefinition {
  const trigger = {
    kind: 'contract' as const,
    name: 'guest.checkin.early_request',
    contractId: CONTRACT,
  };
  return {
    schemaVersion: 1,
    trigger,
    settings: {
      retries: 3,
      timeoutMinutes: 30,
      concurrency: 20,
      idempotency: '{{ event.data.reservationId }}:{{ event.data.requestedTime }}',
    },
    nodes: [
      {
        id: 'n1',
        type: 'trigger',
        name: 'Contract: guest.checkin.early_request',
        ...at(400, 40),
        cfg: trigger,
      },
      {
        id: 'n2',
        type: 'record',
        name: 'Look up reservation',
        ...at(400, 180),
        cfg: {
          connector: 'pms',
          op: 'get',
          object: 'reservation',
          key: '{{ event.data.reservationId }}',
        },
      },
      {
        id: 'n3',
        type: 'code',
        name: 'Check apartment readiness',
        ...at(400, 320),
        cfg: { source: 'export default async ({ steps }) => ({ ready: true });' },
      },
      {
        id: 'n4',
        type: 'agent',
        name: 'Apply early check-in policy',
        ...at(400, 460),
        cfg: {
          agentId: AGENT,
          instruction: 'Decide the early check-in request using the policy.',
          decisions: ['approve_free', 'approve_with_fee', 'needs_review'],
        },
      },
      {
        id: 'n5',
        type: 'condition',
        name: 'Approved free?',
        ...at(400, 600),
        cfg: { stepNodeId: 'n4', field: 'decision', op: 'eq', value: 'approve_free' },
      },
      {
        id: 'n6',
        type: 'approval',
        name: 'Duty manager sign-off',
        ...at(700, 740),
        cfg: { title: 'Early check-in needs sign-off', role: 'approver', sla: 'PT15M' },
      },
      {
        id: 'n7',
        type: 'record',
        name: 'Update arrival time',
        ...at(400, 880),
        cfg: {
          connector: 'pms',
          op: 'update',
          object: 'reservation',
          key: '{{ event.data.reservationId }}',
          fields: { arrivalTime: '{{ event.data.requestedTime }}' },
        },
      },
      {
        id: 'n8',
        type: 'emit',
        name: 'Hand back to Guest Experience',
        ...at(400, 1020),
        cfg: {
          event: 'guest.reply.requested',
          topic: 'early_checkin',
          data: {
            conversationId: '{{ event.data.conversationId }}',
            decision: '{{ steps["Apply early check-in policy"].decision }}',
          },
        },
      },
      {
        id: 'n9',
        type: 'emit',
        name: 'Reply with decline',
        ...at(760, 1020),
        cfg: { event: 'guest.reply.requested', topic: 'early_checkin_declined' },
      },
    ],
    edges: [
      { id: 'n1-n2-out', from: 'n1', to: 'n2', port: 'out' },
      { id: 'n2-n3-out', from: 'n2', to: 'n3', port: 'out' },
      { id: 'n3-n4-out', from: 'n3', to: 'n4', port: 'out' },
      { id: 'n4-n5-out', from: 'n4', to: 'n5', port: 'out' },
      { id: 'n5-n7-true', from: 'n5', to: 'n7', port: 'true' },
      { id: 'n5-n6-false', from: 'n5', to: 'n6', port: 'false' },
      { id: 'n6-n7-approved', from: 'n6', to: 'n7', port: 'approved' },
      { id: 'n6-n9-rejected', from: 'n6', to: 'n9', port: 'rejected' },
      { id: 'n7-n8-out', from: 'n7', to: 'n8', port: 'out' },
    ],
  };
}

/** A flow with a trigger and one extra node. */
function oneStep(
  node: Omit<FlowNode, 'id' | 'x' | 'y' | 'name'> & { name?: string },
): FlowDefinition {
  const trigger = { kind: 'event' as const, name: 'guest.checkout.late_request' };
  return {
    schemaVersion: 1,
    trigger,
    settings: { ...DEFAULT_FLOW_SETTINGS },
    nodes: [
      {
        id: 'n1',
        type: 'trigger',
        name: 'Event: guest.checkout.late_request',
        ...at(0, 0),
        cfg: trigger,
      },
      { id: 'n2', name: 'Step', ...at(0, 140), ...node } as FlowNode,
    ],
    edges: [{ id: 'n1-n2-out', from: 'n1', to: 'n2', port: 'out' }],
  };
}

describe('flowDefinitionSchema', () => {
  it('accepts the seeded early check-in flow', () => {
    expect(issues(flowDefinitionSchema, checkinFlow())).toEqual({});
  });

  it('accepts the other seeded flow shapes', () => {
    const welcome = oneStep({
      type: 'delay',
      cfg: { duration: 'until {{ steps["Enrich booking"].arrival }} - 3d' },
    });
    const wait = oneStep({
      type: 'wait',
      cfg: { event: 'maintenance.dispatch.confirmed', match: 'correlationId', timeout: 'PT30M' },
    });
    const knowledge = oneStep({
      type: 'knowledge',
      cfg: {
        sourceIds: [SOURCE],
        query: '{{ event.data.category }} {{ event.data.severity }}',
        topK: 3,
      },
    });
    const http = oneStep({
      type: 'http',
      cfg: {
        method: 'POST',
        url: 'https://api.sms-gateway.example/v1/messages',
        connectionId: 'SMS gateway',
        body: '{"to": "{{ steps["Choose contractor and slot"].phone }}"}',
      },
    });
    const message = oneStep({
      type: 'message',
      cfg: {
        channel: 'conversation',
        to: '{{ event.data.conversationId }}',
        template: '{{ steps["Compose reply"].text }}',
      },
    });
    for (const def of [welcome, wait, knowledge, http, message]) {
      expect(issues(flowDefinitionSchema, def)).toEqual({});
    }
  });

  it('accepts a schedule trigger with a cron', () => {
    const trigger = { kind: 'schedule' as const, name: 'schedule.daily_digest', cron: '0 7 * * *' };
    const def = oneStep({ type: 'code', cfg: { source: 'export default async () => ({})' } });
    def.trigger = trigger;
    def.nodes[0] = { ...(def.nodes[0] as FlowNode), type: 'trigger', cfg: trigger } as FlowNode;
    expect(issues(flowDefinitionSchema, def)).toEqual({});
  });

  it('refuses unknown properties and versions', () => {
    expect(flowDefinitionSchema.safeParse({ ...checkinFlow(), extra: 1 }).success).toBe(false);
    expect(flowDefinitionSchema.safeParse({ ...checkinFlow(), schemaVersion: 2 }).success).toBe(
      false,
    );
  });

  it('needs exactly one trigger', () => {
    const def = checkinFlow();
    const none = { ...def, nodes: def.nodes.slice(1), edges: def.edges.slice(1) };
    expect(issues(flowDefinitionSchema, none).nodes).toEqual([FLOW_COPY.triggerCount]);
    const second = { ...(def.nodes[0] as FlowNode), id: 'n0' };
    expect(issues(flowDefinitionSchema, { ...def, nodes: [...def.nodes, second] }).nodes).toEqual([
      FLOW_COPY.triggerCount,
    ]);
  });

  it('needs the trigger connected', () => {
    const def = checkinFlow();
    expect(issues(flowDefinitionSchema, { ...def, edges: def.edges.slice(1) })['nodes.0']).toEqual([
      FLOW_COPY.triggerUnconnected,
    ]);
  });

  it('needs the trigger step to mirror the flow trigger', () => {
    const def = checkinFlow();
    def.trigger = { ...def.trigger, filter: 'event.data.channel == "WhatsApp"' };
    expect(issues(flowDefinitionSchema, def)['nodes.0.cfg']).toEqual([FLOW_COPY.triggerMismatch]);
  });

  it('checks connections', () => {
    const def = checkinFlow();
    const bad = {
      ...def,
      edges: [
        ...def.edges,
        { id: 'x1', from: 'n8', to: 'n99', port: 'out' },
        { id: 'x2', from: 'n9', to: 'n1', port: 'out' },
        { id: 'x3', from: 'n2', to: 'n4', port: 'out' },
        { id: 'x4', from: 'n3', to: 'n9', port: 'true' },
        { id: 'n1-n2-out', from: 'n4', to: 'n9', port: 'out' },
      ],
    };
    const found = issues(flowDefinitionSchema, bad);
    expect(found['edges.9']).toEqual([FLOW_COPY.missingStep]);
    expect(found['edges.10']).toEqual([FLOW_COPY.triggerInput]);
    expect(found['edges.11']).toEqual([FLOW_COPY.onePerPort]);
    expect(found['edges.12.port']).toEqual(['A code step has no true output. Use out.']);
    expect(found['edges.13.id']).toEqual([FLOW_COPY.duplicateEdgeId]);
    expect(found['edges.13']).toEqual([FLOW_COPY.onePerPort]);
  });

  it('refuses a self-connection', () => {
    const def = checkinFlow();
    const found = issues(flowDefinitionSchema, {
      ...def,
      edges: [...def.edges, { id: 'self', from: 'n8', to: 'n8', port: 'out' }],
    });
    expect(found['edges.9']).toContain(FLOW_COPY.selfConnection);
  });

  it('refuses duplicate step IDs', () => {
    const def = checkinFlow();
    const copy = { ...(def.nodes[8] as FlowNode), name: 'Copy' };
    expect(
      issues(flowDefinitionSchema, { ...def, nodes: [...def.nodes, copy] })['nodes.9.id'],
    ).toEqual([FLOW_COPY.duplicateNodeId]);
  });

  it('refuses cycles with the D-10 copy on the closing connection', () => {
    const def = checkinFlow();
    const looped = {
      ...def,
      edges: [...def.edges, { id: 'back', from: 'n8', to: 'n3', port: 'out' }],
    };
    expect(issues(flowDefinitionSchema, looped)).toEqual({
      'edges.9': ['This flow loops back to an earlier step. Remove that connection to publish.'],
    });
  });

  it('needs a condition to read an upstream step', () => {
    const def = checkinFlow();
    const readAt = (stepNodeId: string) => {
      const copy = checkinFlow();
      copy.nodes[4] = {
        ...(def.nodes[4] as FlowNode & { type: 'condition' }),
        cfg: { stepNodeId, field: 'decision', op: 'eq', value: 'x' },
      };
      return issues(flowDefinitionSchema, copy)['nodes.4.cfg.stepNodeId'];
    };
    expect(readAt('n4')).toBeUndefined();
    expect(readAt('n2')).toBeUndefined();
    expect(readAt('n7')).toEqual([FLOW_COPY.conditionUpstream]);
    expect(readAt('n1')).toEqual([FLOW_COPY.conditionUpstream]);
    expect(readAt('n42')).toEqual([FLOW_COPY.conditionUpstream]);
    expect(readAt('n5')).toEqual([FLOW_COPY.conditionUpstream]);
    expect(readAt('')).toEqual([FLOW_COPY.conditionSource]);
  });

  it('needs an approved branch from an approval', () => {
    const def = checkinFlow();
    const noApproved = { ...def, edges: def.edges.filter((e) => e.port !== 'approved') };
    expect(issues(flowDefinitionSchema, noApproved)['nodes.5']).toEqual([FLOW_COPY.approvedBranch]);
    const noRejected = {
      ...def,
      nodes: def.nodes.slice(0, 8),
      edges: def.edges.filter((e) => e.port !== 'rejected'),
    };
    expect(issues(flowDefinitionSchema, noRejected)).toEqual({});
  });

  it('refuses an emit of the flow trigger event', () => {
    const def = checkinFlow();
    const node = def.nodes[8] as FlowNode & { type: 'emit' };
    def.nodes[8] = { ...node, cfg: { event: 'guest.checkin.early_request' } };
    expect(issues(flowDefinitionSchema, def)['nodes.8.cfg.event']).toEqual([FLOW_COPY.emitLoop]);
  });

  it('limits the number of steps and connections', () => {
    const def = checkinFlow();
    const many = Array.from({ length: 200 }, (_, i) => ({
      ...(def.nodes[8] as FlowNode),
      id: `m${i}`,
    }));
    expect(messages(flowDefinitionSchema, { ...def, nodes: [...def.nodes, ...many] })).toContain(
      'A flow can have at most 200 steps',
    );
  });

  it('works with nextNode on a parsed definition', () => {
    const def = flowDefinitionSchema.parse(checkinFlow());
    const next = nextNode(def, 'n5', 'false');
    expect(next.kind === 'node' && next.node.name).toBe('Duty manager sign-off');
  });
});

describe('flowTriggerSchema', () => {
  it('accepts each kind', () => {
    expect(flowTriggerSchema.safeParse({ kind: 'event', name: 'a.b' }).success).toBe(true);
    expect(
      flowTriggerSchema.safeParse({ kind: 'webhook', name: 'pms.booking.created' }).success,
    ).toBe(true);
    expect(
      flowTriggerSchema.safeParse({ kind: 'contract', name: 'a.b', contractId: CONTRACT }).success,
    ).toBe(true);
    expect(
      flowTriggerSchema.safeParse({ kind: 'schedule', name: 'schedule.daily', cron: '0 7 * * *' })
        .success,
    ).toBe(true);
  });

  it('needs a name', () => {
    expect(issues(flowTriggerSchema, { kind: 'event', name: '' })).toEqual({
      name: [FLOW_COPY.triggerName],
    });
    expect(issues(flowTriggerSchema, { kind: 'event', name: 'Guest Message' }).name?.[0]).toContain(
      'Event name must be lower case',
    );
  });

  it('needs a contract only for contract triggers', () => {
    expect(issues(flowTriggerSchema, { kind: 'contract', name: 'a.b' })).toEqual({
      contractId: [FLOW_COPY.triggerContract],
    });
    expect(
      issues(flowTriggerSchema, { kind: 'contract', name: 'a.b', contractId: 'c_checkin' }),
    ).toEqual({
      contractId: ['Expected an ID starting with ctr_'],
    });
    expect(issues(flowTriggerSchema, { kind: 'event', name: 'a.b', contractId: CONTRACT })).toEqual(
      {
        contractId: [FLOW_COPY.triggerContractOnly],
      },
    );
  });

  it('needs a valid cron only for schedule triggers', () => {
    expect(issues(flowTriggerSchema, { kind: 'schedule', name: 'schedule.x' })).toEqual({
      cron: ['The cron expression needs 5 fields.'],
    });
    expect(
      issues(flowTriggerSchema, { kind: 'schedule', name: 'schedule.x', cron: '0 25 * * *' }),
    ).toEqual({
      cron: ['The hour must be 0 to 23.'],
    });
    expect(issues(flowTriggerSchema, { kind: 'event', name: 'a.b', cron: '0 7 * * *' })).toEqual({
      cron: [FLOW_COPY.triggerCronOnly],
    });
  });

  it('checks the filter with the D-14 copy', () => {
    expect(
      flowTriggerSchema.safeParse({
        kind: 'event',
        name: 'a.b',
        filter: 'event.data.channel == "WhatsApp"',
      }).success,
    ).toBe(true);
    expect(flowTriggerSchema.safeParse({ kind: 'event', name: 'a.b', filter: '' }).success).toBe(
      true,
    );
    expect(
      issues(flowTriggerSchema, { kind: 'event', name: 'a.b', filter: 'channel = "x"' }),
    ).toEqual({
      filter: ['Filter can\'t be read: paths start with event, not "channel"'],
    });
  });

  it('is the trigger node config', () => {
    expect(NODE_CONFIG_SCHEMAS.trigger).toBe(flowTriggerSchema);
  });
});

describe('flowSettingsSchema', () => {
  it('accepts the defaults and the seeded welcome timeout', () => {
    expect(flowSettingsSchema.safeParse(DEFAULT_FLOW_SETTINGS).success).toBe(true);
    expect(
      flowSettingsSchema.safeParse({ ...DEFAULT_FLOW_SETTINGS, timeoutMinutes: 527_040 }).success,
    ).toBe(true);
  });

  it.each([
    [{ retries: 11 }, 'retries', 'Retries must be 0 to 10'],
    [{ retries: 1.5 }, 'retries', 'Retries must be a whole number'],
    [{ timeoutMinutes: 0 }, 'timeoutMinutes', 'Run timeout must be 1 to 527040'],
    [{ concurrency: 0 }, 'concurrency', 'Concurrency must be 1 to 1000'],
    [{ idempotency: 'event.data.a + event.data.b' }, 'idempotency', undefined],
    [
      { idempotency: '{{ event.data.a + event.data.b }}' },
      'idempotency',
      "Idempotency key can't be read",
    ],
  ])('checks %o', (patch, key, message) => {
    const found = issues(flowSettingsSchema, { ...DEFAULT_FLOW_SETTINGS, ...patch });
    if (message === undefined) expect(found).toEqual({});
    else expect(found[key]?.[0]).toContain(message);
  });
});

describe('node configs (SPEC §6.3)', () => {
  it('has a schema for every node type', () => {
    expect(Object.keys(NODE_CONFIG_SCHEMAS).sort()).toEqual([...NODE_TYPES].sort());
  });

  describe('record', () => {
    const ok = {
      connector: 'pms',
      op: 'get',
      object: 'reservation',
      key: '{{ event.data.reservationId }}',
    };
    it('accepts get, create with fields, and retries', () => {
      expect(recordConfigSchema.safeParse(ok).success).toBe(true);
      expect(
        recordConfigSchema.safeParse({
          connector: 'work_orders',
          op: 'create',
          object: 'work_order',
          key: '',
          fields: { unit: '{{ event.data.unit }}' },
          retries: 0,
        }).success,
      ).toBe(true);
    });
    it('refuses bad values', () => {
      expect(issues(recordConfigSchema, { ...ok, op: 'Get' }).op).toBeDefined();
      expect(issues(recordConfigSchema, { ...ok, connector: 'PMS' }).connector).toEqual([
        'Choose a system for this step.',
      ]);
      expect(issues(recordConfigSchema, { ...ok, key: '' }).key).toEqual(['Set the record key.']);
      expect(issues(recordConfigSchema, { ...ok, key: '{{ reservationId }}' }).key?.[0]).toContain(
        "Record key can't be read",
      );
      expect(issues(recordConfigSchema, { ...ok, retries: 11 }).retries).toEqual([
        'Retries must be 0 to 10',
      ]);
      expect(
        issues(recordConfigSchema, { ...ok, fields: { 'bad key': 'x' } })['fields.bad key'],
      ).toBeDefined();
      expect(
        recordConfigSchema.safeParse({ ...ok, fields: JSON.parse('{"__proto__": "x"}') }).success,
      ).toBe(false);
      expect(recordConfigSchema.safeParse({ ...ok, system: 'PMS' }).success).toBe(false);
    });
  });

  describe('http', () => {
    const ok = {
      method: 'POST',
      url: 'https://api.payments.example/v1/refunds/{{ event.data.reservationId }}',
    };
    it('accepts an https URL with templated path, headers and body', () => {
      expect(
        httpConfigSchema.safeParse({
          ...ok,
          headers: { 'X-Request-Id': '{{ run.id }}' },
          body: '{}',
          retries: 2,
        }).success,
      ).toBe(true);
    });
    it.each([
      ['http://api.example.com/', FLOW_COPY.httpsUrl],
      ['', FLOW_COPY.httpsUrl],
      ['https://{{ event.data.host }}/x', FLOW_COPY.urlHost],
      ['https://api.{{ event.data.region }}.example.com/', FLOW_COPY.urlHost],
      ['https://user:pass@api.example.com/', FLOW_COPY.urlCredentials],
      ['https:///path', FLOW_COPY.httpsUrl],
      ['https://localhost/x', FLOW_COPY.httpsUrl],
    ])('refuses %s', (url, message) => {
      expect(issues(httpConfigSchema, { ...ok, url }).url).toEqual([message]);
    });
    it('checks URLs without a path', () => {
      expect(httpUrlProblem('https://api.example.com')).toBeNull();
      expect(httpUrlProblem('https://api.example.com?x={{ event.id }}')).toBeNull();
    });
    it('refuses credential headers and bad methods', () => {
      expect(
        issues(httpConfigSchema, { ...ok, headers: { Authorization: 'Bearer x' } })[
          'headers.Authorization'
        ],
      ).toEqual([FLOW_COPY.credentialHeader('Authorization')]);
      expect(
        issues(httpConfigSchema, { ...ok, headers: { cookie: 'a' } })['headers.cookie'],
      ).toBeDefined();
      expect(issues(httpConfigSchema, { ...ok, method: 'get' }).method).toBeDefined();
      expect(issues(httpConfigSchema, { ...ok, body: '{{ nope }}' }).body?.[0]).toContain(
        "Body can't be read",
      );
    });
  });

  describe('message', () => {
    const ok = {
      channel: 'whatsapp',
      to: '{{ event.data.phone }}',
      template: 'Hi {{ event.data.guestName }}',
    };
    it('accepts every channel', () => {
      for (const channel of ['conversation', 'whatsapp', 'sms', 'email', 'webchat']) {
        expect(messageConfigSchema.safeParse({ ...ok, channel }).success).toBe(true);
      }
    });
    it('refuses missing parts', () => {
      expect(
        issues(messageConfigSchema, { ...ok, channel: 'Same as conversation' }).channel,
      ).toBeDefined();
      expect(issues(messageConfigSchema, { ...ok, to: '' }).to).toEqual([
        'Set who receives the message.',
      ]);
      expect(issues(messageConfigSchema, { ...ok, template: ' ' }).template).toEqual([
        'Write the message.',
      ]);
      expect(
        issues(messageConfigSchema, { ...ok, template: 'New {{severity}} fault' }).template?.[0],
      ).toContain("Message can't be read");
    });
    it('attaches up to 5 https links to HubSpot files, typed or filled in (D-241)', () => {
      const link = 'https://123.fs1.hubspotusercontent-eu1.net/hubfs/123/guide.pdf';
      expect(
        messageConfigSchema.safeParse({
          ...ok,
          attachments: [link, '{{ steps["Find file"].url }}'],
        }).success,
      ).toBe(true);
      expect(issues(messageConfigSchema, { ...ok, attachments: ['http://x.example/a'] })).toEqual({
        'attachments.0': [MESSAGE_ATTACHMENT_COPY.link],
      });
      expect(issues(messageConfigSchema, { ...ok, attachments: [link, ' '] })).toEqual({
        'attachments.1': [MESSAGE_ATTACHMENT_COPY.required],
      });
      expect(
        issues(messageConfigSchema, { ...ok, attachments: Array.from({ length: 6 }, () => link) }),
      ).toEqual({ attachments: [MESSAGE_ATTACHMENT_COPY.tooMany] });
      expect(attachmentLinkProblem('https://user:pw@x.example/a')).toBe(
        MESSAGE_ATTACHMENT_COPY.link,
      );
      expect(attachmentLinkProblem('https://localhost/a')).toBe(MESSAGE_ATTACHMENT_COPY.link);
      expect(attachmentLinkProblem(link)).toBeNull();
    });
  });

  describe('code', () => {
    it('accepts source with a time limit up to 10 s', () => {
      expect(codeConfigSchema.safeParse({ source: 'return 1', timeoutMs: 10_000 }).success).toBe(
        true,
      );
    });
    it('refuses empty source and long limits', () => {
      expect(issues(codeConfigSchema, { source: ' ' }).source).toEqual([
        'Write the code for this step.',
      ]);
      expect(issues(codeConfigSchema, { source: 'x', timeoutMs: 10_001 }).timeoutMs).toEqual([
        'Time limit must be 1 to 10000',
      ]);
      expect(issues(codeConfigSchema, { source: 'x'.repeat(100_001) }).source).toBeDefined();
    });
    it('accepts up to 50 distinct connections for weir.fetch (D-105)', () => {
      expect(
        codeConfigSchema.safeParse({ source: 'x', connectionIds: ['con_pms', 'con_pay'] }).success,
      ).toBe(true);
      expect(
        issues(codeConfigSchema, { source: 'x', connectionIds: ['con_pms', 'con_pms'] })
          .connectionIds,
      ).toEqual(['Choose each connection once.']);
      expect(
        issues(codeConfigSchema, {
          source: 'x',
          connectionIds: Array.from({ length: 51 }, (_, i) => `con_${i}`),
        }).connectionIds,
      ).toEqual(['At most 50 connections']);
      expect(
        issues(codeConfigSchema, { source: 'x', connectionIds: [''] })['connectionIds.0'],
      ).toHaveLength(1);
    });
  });

  describe('agent', () => {
    const ok = { agentId: AGENT, instruction: 'Decide.', decisions: ['yes', 'no'] };
    it('accepts decisions and an output schema', () => {
      expect(
        agentConfigSchema.safeParse({ ...ok, outputSchema: { type: 'object' }, retries: 1 })
          .success,
      ).toBe(true);
    });
    it('refuses a missing agent and decisions', () => {
      expect(issues(agentConfigSchema, { ...ok, agentId: '' }).agentId).toEqual([
        FLOW_COPY.agentMissing,
      ]);
      expect(issues(agentConfigSchema, { ...ok, agentId: 'ag_ops' }).agentId).toEqual([
        'Expected an ID starting with ag_',
      ]);
      expect(issues(agentConfigSchema, { ...ok, decisions: [] }).decisions).toEqual([
        FLOW_COPY.decisionsMissing,
      ]);
      expect(issues(agentConfigSchema, { ...ok, decisions: ['yes', 'yes'] }).decisions).toEqual([
        'Each decision can be listed once',
      ]);
      expect(
        issues(agentConfigSchema, { ...ok, decisions: ['Approve free'] })['decisions.0'],
      ).toBeDefined();
      expect(issues(agentConfigSchema, { ...ok, instruction: '' }).instruction).toEqual([
        'Write the instruction for this step.',
      ]);
    });
  });

  describe('knowledge', () => {
    const ok = { sourceIds: [SOURCE], query: '{{ event.data.topic }}', topK: 3 };
    it('accepts sources, and none (a warning, not an error)', () => {
      expect(knowledgeConfigSchema.safeParse(ok).success).toBe(true);
      expect(knowledgeConfigSchema.safeParse({ ...ok, sourceIds: [] }).success).toBe(true);
    });
    it('checks topK, IDs and the query', () => {
      expect(issues(knowledgeConfigSchema, { ...ok, topK: 0 }).topK).toEqual([
        'Chunks to return must be 1 to 20',
      ]);
      expect(issues(knowledgeConfigSchema, { ...ok, topK: 21 }).topK).toEqual([
        'Chunks to return must be 1 to 20',
      ]);
      expect(
        issues(knowledgeConfigSchema, { ...ok, sourceIds: ['ks_handbook'] })['sourceIds.0'],
      ).toBeDefined();
      expect(
        issues(knowledgeConfigSchema, { ...ok, sourceIds: [SOURCE, SOURCE] }).sourceIds,
      ).toBeDefined();
      expect(issues(knowledgeConfigSchema, { ...ok, query: '' }).query).toEqual([
        'Set the search query.',
      ]);
    });
  });

  describe('condition', () => {
    const ok = { stepNodeId: 'n4', field: 'decision', op: 'eq', value: 'approve_free' };
    it('accepts eq, neq and in', () => {
      expect(conditionConfigSchema.safeParse(ok).success).toBe(true);
      expect(conditionConfigSchema.safeParse({ ...ok, op: 'neq' }).success).toBe(true);
      expect(conditionConfigSchema.safeParse({ ...ok, op: 'in', value: ['a', 'b'] }).success).toBe(
        true,
      );
      expect(
        conditionConfigSchema.safeParse({ ...ok, field: 'result.items[0]["first name"]' }).success,
      ).toBe(true);
    });
    it('checks the source, field and value', () => {
      expect(issues(conditionConfigSchema, { ...ok, stepNodeId: '' }).stepNodeId).toEqual([
        FLOW_COPY.conditionSource,
      ]);
      expect(issues(conditionConfigSchema, { ...ok, value: '' }).value).toEqual([
        FLOW_COPY.conditionValue,
      ]);
      expect(issues(conditionConfigSchema, { ...ok, op: 'in', value: [] }).value).toEqual([
        FLOW_COPY.conditionValue,
      ]);
      expect(issues(conditionConfigSchema, { ...ok, op: 'in', value: 'a' }).value).toEqual([
        'List the values to compare with.',
      ]);
      expect(issues(conditionConfigSchema, { ...ok, value: ['a'] }).value).toEqual([
        'Compare with one value.',
      ]);
      expect(issues(conditionConfigSchema, { ...ok, field: '' }).field).toEqual([
        'Choose the field to compare.',
      ]);
      expect(issues(conditionConfigSchema, { ...ok, field: 'a..b' }).field?.[0]).toContain(
        "Field can't be read",
      );
      expect(issues(conditionConfigSchema, { ...ok, op: 'gt' }).op).toBeDefined();
    });
  });

  describe('delay', () => {
    it.each(['15m', 'PT15M', 'P1DT2H', 'until {{ event.data.arrival }} - 3d'])(
      'accepts %s',
      (duration) => {
        expect(delayConfigSchema.safeParse({ duration }).success).toBe(true);
      },
    );
    it('explains an unreadable delay', () => {
      expect(issues(delayConfigSchema, { duration: '' }).duration).toEqual([
        'Set how long to wait.',
      ]);
      expect(issues(delayConfigSchema, { duration: 'until arrival - 3d' }).duration?.[0]).toBe(
        "Delay can't be read: put the date path in {{ }}, for example until {{ event.data.arrival }} - 3d",
      );
    });
  });

  describe('wait', () => {
    const ok = { event: 'maintenance.dispatch.confirmed', match: 'correlationId', timeout: '30m' };
    it('accepts correlation and data-path matches', () => {
      expect(waitConfigSchema.safeParse(ok).success).toBe(true);
      expect(waitConfigSchema.safeParse({ ...ok, match: 'data.workOrderId' }).success).toBe(true);
    });
    it('checks event, match and timeout', () => {
      expect(issues(waitConfigSchema, { ...ok, event: '' }).event).toEqual([FLOW_COPY.waitEvent]);
      expect(issues(waitConfigSchema, { ...ok, match: 'workOrderId' }).match).toEqual([
        FLOW_COPY.waitMatch,
      ]);
      expect(issues(waitConfigSchema, { ...ok, match: 'data' }).match).toEqual([
        FLOW_COPY.waitMatch,
      ]);
      expect(issues(waitConfigSchema, { ...ok, timeout: '30 min' }).timeout?.[0]).toContain(
        "Time out can't be read",
      );
      expect(issues(waitConfigSchema, { ...ok, timeout: '' }).timeout).toEqual([
        'Set how long to wait before timing out.',
      ]);
    });
  });

  describe('approval', () => {
    const ok = { title: 'Refund needs Finance approval', role: 'approver', sla: 'PT4H' };
    it('accepts the roles that may decide', () => {
      for (const role of ['approver', 'admin', 'owner']) {
        expect(approvalConfigSchema.safeParse({ ...ok, role }).success).toBe(true);
      }
      expect(approvalConfigSchema.safeParse({ ...ok, approverGroupId: 'finance' }).success).toBe(
        true,
      );
    });
    it('refuses other roles and unreadable SLAs', () => {
      expect(issues(approvalConfigSchema, { ...ok, role: 'viewer' }).role).toBeDefined();
      expect(issues(approvalConfigSchema, { ...ok, role: 'builder' }).role).toBeDefined();
      expect(issues(approvalConfigSchema, { ...ok, sla: '4 hours' }).sla?.[0]).toContain(
        "SLA can't be read",
      );
      expect(issues(approvalConfigSchema, { ...ok, title: '' }).title).toEqual([
        'Set the title shown in the inbox.',
      ]);
    });
    it('takes details and editable fields (D-314)', () => {
      const withFields = {
        ...ok,
        details: 'Booking {{ event.data.reservationId }}',
        fields: [
          {
            key: 'amount',
            label: 'Amount',
            type: 'number',
            value: '{{ steps["Assess"].amount }}',
            required: true,
            min: 0,
          },
          { key: 'guestEmail', label: 'Email to the guest', type: 'longtext', value: 'Hello' },
        ],
      };
      expect(approvalConfigSchema.safeParse(withFields).success).toBe(true);
    });
    it('refuses bad, repeated and out of range fields (D-314)', () => {
      const field = { key: 'amount', label: 'Amount', type: 'number' };
      expect(
        issues(approvalConfigSchema, { ...ok, fields: [field, { ...field, label: 'Again' }] })[
          'fields.1.key'
        ],
      ).toEqual(['Each field needs its own name.']);
      expect(
        issues(approvalConfigSchema, { ...ok, fields: [{ ...field, key: 'Amount' }] })[
          'fields.0.key'
        ]?.[0],
      ).toContain('Field names start with a lower case letter');
      expect(
        issues(approvalConfigSchema, { ...ok, fields: [{ ...field, min: 5, max: 1 }] })[
          'fields.0.max'
        ],
      ).toEqual(['The smallest value must not be more than the largest.']);
      expect(
        issues(approvalConfigSchema, { ...ok, fields: [{ ...field, type: 'text', min: 1 }] })[
          'fields.0.min'
        ],
      ).toEqual(['Only number fields have a smallest and largest value.']);
      expect(
        issues(approvalConfigSchema, { ...ok, fields: [{ ...field, label: ' ' }] })[
          'fields.0.label'
        ],
      ).toEqual(['Give the field a label.']);
      expect(
        issues(approvalConfigSchema, { ...ok, details: '{{ event.data.' }).details?.[0],
      ).toContain("Details can't be read");
      const many = Array.from({ length: 11 }, (_, i) => ({ ...field, key: `f${i}` }));
      expect(issues(approvalConfigSchema, { ...ok, fields: many }).fields).toEqual([
        'An approval has at most 10 fields.',
      ]);
    });
  });

  describe('emit', () => {
    it('accepts an event with or without data and topic (D-18)', () => {
      expect(emitConfigSchema.safeParse({ event: 'guest.reply.requested' }).success).toBe(true);
      expect(
        emitConfigSchema.safeParse({
          event: 'guest.reply.requested',
          topic: 'welcome',
          data: { arrival: '{{ steps["Enrich booking"].arrival }}' },
        }).success,
      ).toBe(true);
    });
    it('refuses bad names, topics and a data topic that clashes', () => {
      expect(issues(emitConfigSchema, { event: '' }).event).toEqual([FLOW_COPY.emitEvent]);
      expect(issues(emitConfigSchema, { event: 'Guest Reply' }).event).toEqual([
        FLOW_COPY.emitEvent,
      ]);
      expect(issues(emitConfigSchema, { event: 'a.b', topic: '' }).topic).toBeDefined();
      expect(
        issues(emitConfigSchema, { event: 'a.b', topic: 'x', data: { topic: 'y' } })['data.topic'],
      ).toEqual([FLOW_COPY.emitTopicTwice]);
      expect(emitConfigSchema.safeParse({ event: 'a.b', data: { topic: 'y' } }).success).toBe(true);
    });
  });

  it('parses a config by type', () => {
    expect(parseNodeConfig('delay', { duration: '15m' }).success).toBe(true);
    expect(parseNodeConfig('delay', { duration: 'soon' }).success).toBe(false);
    const parsed = parseNodeConfig('emit', { event: 'a.b' });
    expect(parsed.success && parsed.data.event).toBe('a.b');
  });
});

describe('flowDraftSchema (FR-65)', () => {
  it('keeps half-filled steps', () => {
    const draft = {
      schemaVersion: 1,
      trigger: { kind: 'event', name: '' },
      settings: { ...DEFAULT_FLOW_SETTINGS, idempotency: 'event.data.a + event.data.b' },
      nodes: [
        {
          id: 'n1',
          type: 'trigger',
          name: 'Trigger',
          x: 0,
          y: 0,
          cfg: { kind: 'event', name: '' },
        },
        {
          id: 'n2',
          type: 'condition',
          name: 'Condition',
          x: 0,
          y: 140,
          cfg: { src: '', field: 'decision', equals: '' },
        },
        { id: 'n3', type: 'emit', name: '', x: 0, y: 280, cfg: { event: '', topic: '' } },
      ],
      edges: [{ id: edgeIdFor('n1', 'n2', 'out'), from: 'n1', to: 'n2', port: 'out' }],
    };
    expect(issues(flowDraftSchema, draft)).toEqual({});
    expect(flowDefinitionSchema.safeParse(draft).success).toBe(false);
  });

  it('still refuses broken structure', () => {
    const draft = {
      schemaVersion: 1,
      trigger: { kind: 'event', name: 'a.b' },
      settings: DEFAULT_FLOW_SETTINGS,
      nodes: [
        { id: 'n1', type: 'trigger', name: 'T', x: 0, y: 0, cfg: {} },
        { id: 'n1', type: 'code', name: 'C', x: 0, y: 0, cfg: {} },
      ],
      edges: [
        { id: 'e1', from: 'n1', to: 'n9', port: 'out' },
        { id: 'e2', from: 'n1', to: 'n1', port: 'true' },
      ],
    };
    const found = issues(flowDraftSchema, draft);
    expect(found['nodes.1.id']).toEqual([FLOW_COPY.duplicateNodeId]);
    expect(found['edges.0']).toEqual([FLOW_COPY.missingStep]);
    expect(
      issues(flowDraftSchema, {
        ...draft,
        nodes: [{ id: 'n1', type: 'task', name: '', x: 0, y: 0, cfg: {} }],
      })['nodes.0.type'],
    ).toBeDefined();
  });
});

describe('normaliseFlowDefinition (D-11)', () => {
  it('stores shorthand durations as ISO and drops a blank filter', () => {
    const def = checkinFlow();
    def.trigger = { ...def.trigger, filter: ' ' };
    def.nodes[0] = { ...(def.nodes[0] as FlowNode & { type: 'trigger' }), cfg: def.trigger };
    def.nodes[5] = {
      ...(def.nodes[5] as FlowNode & { type: 'approval' }),
      cfg: { title: 'T', role: 'approver', sla: '15m' },
    };
    def.nodes.push(
      {
        id: 'd1',
        type: 'delay',
        name: 'Delay',
        x: 0,
        y: 0,
        cfg: { duration: 'until {{event.data.arrival}} -3d' },
      },
      {
        id: 'w1',
        type: 'wait',
        name: 'Wait',
        x: 0,
        y: 0,
        cfg: { event: 'a.b', match: 'correlationId', timeout: '2h' },
      },
    );
    const out = normaliseFlowDefinition(def);
    expect(out.trigger).toEqual({
      kind: 'contract',
      name: 'guest.checkin.early_request',
      contractId: CONTRACT,
    });
    expect(out.nodes[0]?.cfg).toEqual(out.trigger);
    expect(out.nodes[5]?.cfg).toMatchObject({ sla: 'PT15M' });
    expect(out.nodes[9]?.cfg).toEqual({ duration: 'until {{ event.data.arrival }} - P3D' });
    expect(out.nodes[10]?.cfg).toMatchObject({ timeout: 'PT2H' });
    expect(def.nodes[5]?.cfg).toMatchObject({ sla: '15m' });
  });
});

describe('evaluateCondition', () => {
  const cfg = (patch: Partial<z.infer<typeof conditionConfigSchema>> = {}) =>
    conditionConfigSchema.parse({
      stepNodeId: 'n4',
      field: 'decision',
      op: 'eq',
      value: 'approve_free',
      ...patch,
    });

  it('compares a string field', () => {
    expect(evaluateCondition(cfg(), { decision: 'approve_free' })).toEqual({
      result: true,
      value: 'approve_free',
      warnings: [],
    });
    expect(evaluateCondition(cfg(), { decision: 'needs_review' }).result).toBe(false);
    expect(evaluateCondition(cfg({ op: 'neq' }), { decision: 'needs_review' }).result).toBe(true);
  });

  it('compares numbers and booleans by their text', () => {
    expect(evaluateCondition(cfg({ field: 'ready', value: 'true' }), { ready: true }).result).toBe(
      true,
    );
    expect(evaluateCondition(cfg({ field: 'n', value: '3' }), { n: 3 }).result).toBe(true);
  });

  it('checks list membership', () => {
    const inList = cfg({ op: 'in', value: ['approve_free', 'approve_with_fee'] });
    expect(evaluateCondition(inList, { decision: 'approve_with_fee' }).result).toBe(true);
    expect(evaluateCondition(inList, { decision: 'needs_review' }).result).toBe(false);
  });

  it('reads nested fields', () => {
    expect(
      evaluateCondition(cfg({ field: 'res.status' }), { res: { status: 'approve_free' } }).result,
    ).toBe(true);
  });

  it('treats a missing field as null with a warning', () => {
    const outcome = evaluateCondition(cfg(), { other: 1 });
    expect(outcome).toEqual({
      result: false,
      value: null,
      warnings: [
        {
          code: 'missing_path',
          path: 'decision',
          message: 'decision was not found; used null instead.',
        },
      ],
    });
    expect(evaluateCondition(cfg({ op: 'neq' }), null).result).toBe(true);
  });

  it('never matches objects, arrays or null', () => {
    expect(evaluateCondition(cfg({ value: '[object Object]' }), { decision: {} }).result).toBe(
      false,
    );
    expect(evaluateCondition(cfg({ value: 'a' }), { decision: ['a'] }).result).toBe(false);
    expect(evaluateCondition(cfg({ value: 'null' }), { decision: null }).result).toBe(false);
  });
});
