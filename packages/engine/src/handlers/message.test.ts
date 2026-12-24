import { describe, expect, it } from 'vitest';
import { type ChannelAdapter, ChannelError, type ChannelMessage } from '../channels';
import { NOW, STEP_IDS, stepContext, stepDeps, stepNode } from '../test/step-fixtures';
import { createMessageHandler, MESSAGE_COPY } from './message';

function fakeChannel(
  channel: ChannelAdapter['channel'] = 'webchat',
  answer: (
    message: ChannelMessage,
  ) => Promise<{ messageId: string; duplicate: boolean }> = async () => ({
    messageId: 'msg_1',
    duplicate: false,
  }),
) {
  const sent: ChannelMessage[] = [];
  const adapter: ChannelAdapter = {
    channel,
    async send(message) {
      sent.push(message);
      return answer(message);
    },
  };
  return { adapter, sent };
}

const reply = (
  channel: 'conversation' | 'webchat' | 'sms' | 'email' | 'whatsapp' = 'conversation',
) =>
  stepNode(
    'message',
    {
      channel,
      to: '{{ event.data.conversationId }}',
      template: '{{ steps["Compose reply"].text }}',
    },
    "Send on guest's channel",
    'n4',
  );

describe('message step handler (SPEC §6.3 message, D-106)', () => {
  it('delivers a conversation reply on web chat with the side-effect key', async () => {
    const { adapter, sent } = fakeChannel();
    const outcome = await createMessageHandler({ webchat: adapter }).run(
      reply(),
      stepContext({
        data: { conversationId: ' conv_42 ' },
        steps: { 'Compose reply': { text: 'Your room is ready from 12:00.' } },
        test: true,
      }),
      stepDeps(2, 'n4'),
    );
    expect(sent).toEqual([
      {
        tenant: { orgId: STEP_IDS.org, workspaceId: STEP_IDS.ws },
        to: 'conv_42',
        text: 'Your room is ready from 12:00.',
        idempotencyKey: `${STEP_IDS.run}:n4:2`,
        runId: STEP_IDS.run,
        nodeId: 'n4',
        test: true,
        now: NOW,
        signal: expect.any(AbortSignal),
      },
    ]);
    expect(outcome).toEqual({
      kind: 'completed',
      output: { delivered: true, channel: 'webchat', messageId: 'msg_1' },
      input: {
        channel: 'conversation',
        deliveredOn: 'webchat',
        to: 'conv_42',
        text: 'Your room is ready from 12:00.',
      },
      logs: [{ level: 'info', msg: MESSAGE_COPY.sent('web chat') }],
    });
  });

  it('replies to a HubSpot conversation through HubSpot (D-218)', async () => {
    const web = fakeChannel('webchat');
    const hub = fakeChannel('hubspot');
    const outcome = await createMessageHandler({ webchat: web.adapter, hubspot: hub.adapter }).run(
      reply(),
      stepContext({
        data: { conversationId: 'hubspot-20000002-8812' },
        steps: { 'Compose reply': { text: 'See you at 12:00.' } },
      }),
      stepDeps(1, 'n4'),
    );
    expect(web.sent).toEqual([]);
    expect(hub.sent.map((m) => m.to)).toEqual(['hubspot-20000002-8812']);
    expect(outcome).toMatchObject({
      kind: 'completed',
      output: { channel: 'hubspot' },
      input: { channel: 'conversation', deliveredOn: 'hubspot' },
      logs: [{ level: 'info', msg: MESSAGE_COPY.sent('HubSpot') }],
    });
  });

  it('says so when an interrupted attempt had already sent the message', async () => {
    const { adapter } = fakeChannel('webchat', async () => ({
      messageId: 'msg_1',
      duplicate: true,
    }));
    const outcome = await createMessageHandler({ webchat: adapter }).run(
      reply('webchat'),
      stepContext({ data: { conversationId: 'c' }, steps: { 'Compose reply': { text: 'Hi' } } }),
      stepDeps(),
    );
    expect(outcome).toMatchObject({
      kind: 'completed',
      logs: [{ level: 'info', msg: MESSAGE_COPY.duplicate }],
    });
  });

  it.each([
    ['sms', 'SMS'],
    ['email', 'email'],
    ['whatsapp', 'WhatsApp'],
  ] as const)('fails clearly on %s, which has no provider in v1', async (channel, label) => {
    const { adapter, sent } = fakeChannel();
    const outcome = await createMessageHandler({ webchat: adapter }).run(
      reply(channel),
      stepContext({ data: { conversationId: 'c' }, steps: { 'Compose reply': { text: 'Hi' } } }),
      stepDeps(),
    );
    expect(outcome).toMatchObject({
      kind: 'failed',
      error: MESSAGE_COPY.noProvider(label),
      retryable: false,
    });
    expect(sent).toHaveLength(0);
  });

  it('uses a provider adapter when one is registered for the channel', async () => {
    const sms = fakeChannel('sms');
    const outcome = await createMessageHandler({ sms: sms.adapter }).run(
      reply('sms'),
      stepContext({
        data: { conversationId: '+447700900123' },
        steps: { 'Compose reply': { text: 'Hi' } },
      }),
      stepDeps(),
    );
    expect(outcome).toMatchObject({ kind: 'completed', output: { channel: 'sms' } });
    expect(sms.sent[0]?.to).toBe('+447700900123');
  });

  it('passes the chosen HubSpot connection, account and file links on email steps (D-237, D-241)', async () => {
    const email = fakeChannel('email');
    const node = stepNode(
      'message',
      {
        channel: 'email',
        to: '{{ event.data.email }}',
        template: 'Your invoice is attached.',
        hubspotConnectionId: 'hsc_01jq3m5v8k2x7r9t4w6y0z1a2b',
        channelAccountId: '56',
        attachments: ['https://files.example/hubfs/1/{{ event.data.file }}'],
      },
      'Email the invoice',
      'n5',
    );
    const outcome = await createMessageHandler({ email: email.adapter }).run(
      node,
      stepContext({ data: { email: 'guest@example.com', file: 'invoice.pdf' } }),
      stepDeps(),
    );
    expect(outcome).toMatchObject({ kind: 'completed', input: { attachments: 1 } });
    expect(email.sent[0]).toMatchObject({
      via: { connectionId: 'hsc_01jq3m5v8k2x7r9t4w6y0z1a2b', channelAccountId: '56' },
      attachments: ['https://files.example/hubfs/1/invoice.pdf'],
    });
    // The links themselves are not kept on the step's input.
    expect(JSON.stringify(outcome)).not.toContain('invoice.pdf');

    const bad = await createMessageHandler({ email: email.adapter }).run(
      { ...node, cfg: { ...node.cfg, attachments: ['{{ event.data.file }}'] } },
      stepContext({ data: { email: 'guest@example.com', file: 'invoice.pdf' } }),
      stepDeps(),
    );
    expect(bad).toMatchObject({
      kind: 'failed',
      error: MESSAGE_COPY.attachment(1),
      retryable: false,
    });
    expect(email.sent).toHaveLength(1);
  });

  it('refuses empty recipients, empty and over-long messages without sending', async () => {
    const { adapter, sent } = fakeChannel();
    const handler = createMessageHandler({ webchat: adapter });
    const run = (data: Record<string, unknown>, text: unknown) =>
      handler.run(reply(), stepContext({ data, steps: { 'Compose reply': { text } } }), stepDeps());
    expect(await run({}, 'Hi')).toMatchObject({
      error: MESSAGE_COPY.noRecipient,
      retryable: false,
      logs: [{ level: 'warn', msg: 'event.data.conversationId was not found; used null instead.' }],
    });
    expect(await run({ conversationId: 'c' }, '  ')).toMatchObject({ error: MESSAGE_COPY.empty });
    expect(await run({ conversationId: 'c' }, 'x'.repeat(4001))).toMatchObject({
      error: MESSAGE_COPY.tooLong,
      retryable: false,
    });
    expect(sent).toHaveLength(0);
  });

  it('maps adapter errors to failed attempts; unexpected errors retry without detail', async () => {
    const refusing = fakeChannel('webchat', async () => {
      throw new ChannelError('The conversation ID is longer than 200 characters.', {
        retryable: false,
      });
    });
    const data = { data: { conversationId: 'c' }, steps: { 'Compose reply': { text: 'Hi' } } };
    expect(
      await createMessageHandler({ webchat: refusing.adapter }).run(
        reply(),
        stepContext(data),
        stepDeps(),
      ),
    ).toMatchObject({ kind: 'failed', retryable: false });
    const broken = fakeChannel('webchat', async () => {
      throw new Error('connection terminated');
    });
    expect(
      await createMessageHandler({ webchat: broken.adapter }).run(
        reply(),
        stepContext(data),
        stepDeps(),
      ),
    ).toMatchObject({
      kind: 'failed',
      error: MESSAGE_COPY.unavailable('web chat'),
      retryable: true,
    });
  });
});
