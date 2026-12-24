import { flowDefinitionSchema, validateFlow } from '@weir/schemas';
import { describe, expect, it } from 'vitest';
import { WeirSdkError } from './errors';
import { contract, cron, event, flow, webhook } from './flow';

const AGENT = 'ag_01kbqz3t5ee8j9w0r5w1y2z3a4';
const CONTRACT = 'ctr_01kbqz3t5ee8j9w0r5w1y2z3a4';
const SOURCE = 'ks_01kbqz3t5ee8j9w0r5w1y2z3a4';

const valid = (def: unknown) => {
  const parsed = flowDefinitionSchema.safeParse(def);
  return parsed.success ? [] : parsed.error.issues.map((i) => `${i.path.join('.')}: ${i.message}`);
};

describe('flow()', () => {
  it('builds a linear flow with references as templates, numbered steps and the builder layout', () => {
    const def = flow(
      {
        name: 'Guest reply',
        trigger: event('guest.reply.requested'),
        idempotencyKey: (e) => e.id,
      },
      ({ event: e, step }) => {
        const tone = step.retrieve('Retrieve tone and policy', {
          sourceIds: [SOURCE],
          query: e.data.topic,
          topK: 3,
        });
        const reply = step.agent('Compose reply', {
          agentId: AGENT,
          instruction: `Write the reply. Context: ${tone.chunks}`,
          decisions: ['composed'],
        });
        step.message("Send on guest's channel", {
          channel: 'conversation',
          to: e.data.conversationId,
          template: `Hi ${e.data.guest.names[0]}, ${reply.text}`,
        });
      },
    ).toDefinition();

    expect(valid(def)).toEqual([]);
    expect(validateFlow(def).errors).toEqual([]);
    expect(def.settings).toEqual({
      retries: 3,
      timeoutMinutes: 30,
      concurrency: 20,
      idempotency: '{{ event.id }}',
    });
    expect(def.nodes.map((n) => [n.id, n.type, n.name, n.x, n.y])).toEqual([
      ['n1', 'trigger', 'Event: guest.reply.requested', 400, 40],
      ['n2', 'knowledge', 'Retrieve tone and policy', 400, 180],
      ['n3', 'agent', 'Compose reply', 400, 320],
      ['n4', 'message', "Send on guest's channel", 400, 460],
    ]);
    expect(def.nodes[1]?.cfg).toEqual({
      sourceIds: [SOURCE],
      query: '{{ event.data.topic }}',
      topK: 3,
    });
    expect(def.nodes[2]?.cfg.instruction).toBe(
      'Write the reply. Context: {{ steps["Retrieve tone and policy"].chunks }}',
    );
    expect(def.nodes[3]?.cfg.template).toBe(
      'Hi {{ event.data.guest.names[0] }}, {{ steps["Compose reply"].text }}',
    );
    expect(def.edges.map((e) => e.id)).toEqual(['n1-n2-out', 'n2-n3-out', 'n3-n4-out']);
  });

  it('writes condition and approval branches, and a shared step reached twice by its id', () => {
    const def = flow(
      {
        name: 'Refund',
        trigger: contract('billing.refund.request', { contractId: CONTRACT }),
        retries: 2,
        timeout: '1d',
        concurrency: 5,
      },
      ({ event: e, step, steps }) => {
        const assess = step.agent('Assess', {
          agentId: AGENT,
          instruction: 'Recommend.',
          decisions: ['full', 'decline'],
        });
        const done = () =>
          step.emit('Tell guest', {
            id: 'tell',
            event: 'guest.reply.requested',
            data: { decision: steps.Assess?.decision, amount: e.data.amount },
          });
        step.condition(
          'Full?',
          { step: assess, field: 'decision', op: 'eq', value: 'full' },
          {
            true: done,
            false: () => {
              step.approval(
                'Finance approval',
                { title: 'Refund needs approval', role: 'approver', sla: '4h' },
                { approved: done },
              );
            },
          },
        );
      },
    ).toDefinition();

    expect(valid(def)).toEqual([]);
    expect(def.settings).toMatchObject({ retries: 2, timeoutMinutes: 1440, concurrency: 5 });
    expect(def.trigger).toEqual({
      kind: 'contract',
      name: 'billing.refund.request',
      contractId: CONTRACT,
    });
    const condition = def.nodes.find((n) => n.type === 'condition');
    expect(condition?.cfg).toEqual({
      stepNodeId: 'n2',
      field: 'decision',
      op: 'eq',
      value: 'full',
    });
    expect(def.nodes.filter((n) => n.id === 'tell')).toHaveLength(1);
    expect(def.edges.map((e) => e.id).sort()).toEqual(
      ['n1-n2-out', 'n2-n3-out', 'n3-tell-true', 'n3-n4-false', 'n4-tell-approved'].sort(),
    );
    // The false branch sits to the right of its condition.
    expect(def.nodes.find((n) => n.id === 'n4')).toMatchObject({ x: 720, y: 460 });
  });

  it('supports every trigger kind and trigger step overrides', () => {
    const build = (trigger: ReturnType<typeof event>) =>
      flow({ name: 'T', trigger }, ({ step }) => {
        step.sleep('Pause', '15m');
      }).toDefinition();
    expect(build(webhook('pms.booking.created', { filter: 'data.vip == true' })).trigger).toEqual({
      kind: 'webhook',
      name: 'pms.booking.created',
      filter: 'data.vip == true',
    });
    const scheduled = build(
      cron('0 7 * * *', { name: 'schedule.daily_digest', stepName: 'Schedule: 07:00 daily' }),
    );
    expect(scheduled.trigger).toEqual({
      kind: 'schedule',
      name: 'schedule.daily_digest',
      cron: '0 7 * * *',
    });
    expect(scheduled.nodes[0]).toMatchObject({ id: 'n1', name: 'Schedule: 07:00 daily' });
    expect(valid(scheduled)).toEqual([]);
  });

  it('refuses steps after a branch, conflicting shared steps and async flow functions', () => {
    const after = flow({ name: 'x', trigger: event('a.b') }, ({ step }) => {
      step.approval('Sign-off', { title: 't', role: 'approver', sla: '1h' }, {});
      step.sleep('Late', '1m');
    });
    expect(() => after.toDefinition()).toThrow(/inside its branches/);

    const conflict = flow({ name: 'x', trigger: event('a.b') }, ({ step }) => {
      step.condition(
        'C',
        { step: 'n9', field: 'x', op: 'eq', value: 'y' },
        {
          true: () => step.sleep('Same', '1m', { id: 's' }),
          false: () => step.sleep('Same', '2m', { id: 's' }),
        },
      );
    });
    expect(() => conflict.toDefinition()).toThrow(WeirSdkError);

    const asyncFlow = flow({ name: 'x', trigger: event('a.b') }, (async () => {}) as () => void);
    expect(() => asyncFlow.toDefinition()).toThrow(/cannot be async/);
  });
});
