import { describe, expect, it } from 'vitest';
import type { CompletionRequest, ToolDef } from './adapter';
import { modelAdapterFactoryFromEnv } from './adapters';
import {
  guestDeskIntent,
  guestDeskReply,
  guestDeskStepAnswer,
  requestedTime,
} from './fake-guest-desk';

// The guest desk fake (D-124): the prototype's simulated Guest Experience agent for offline runs.

const CHECKIN: ToolDef = {
  name: 'guest.checkin.early_request',
  description: 'Request early check-in',
  parameters: {
    type: 'object',
    properties: {
      reservationId: { type: 'string' },
      guestName: { type: 'string' },
      requestedTime: { type: 'string', format: 'time' },
      reason: { type: 'string' },
      conversationId: { type: 'string' },
    },
    required: ['reservationId', 'guestName', 'requestedTime', 'conversationId'],
    additionalProperties: false,
  },
};

const ISSUE: ToolDef = {
  name: 'guest.issue.report',
  description: 'Report a fault',
  parameters: {
    type: 'object',
    properties: {
      reservationId: { type: 'string' },
      unit: { type: 'string' },
      category: { enum: ['heating', 'plumbing', 'electrical', 'appliance', 'wifi', 'other'] },
      description: { type: 'string' },
      conversationId: { type: 'string' },
    },
    required: ['reservationId', 'unit', 'category', 'description', 'conversationId'],
  },
};

const SYSTEM = [
  'You are the Guest Experience agent.',
  '',
  '## Knowledge',
  '[1] Check-in policy §2.2',
  'Check-in between 08:00 and 12:00 carries a £25 fee.',
  '',
  '[2] Wi-Fi §4',
  'The password is on the card in the kitchen.',
  '',
  '## Event details',
  'Event: guest.message.received',
  JSON.stringify(
    {
      conversationId: 'play-abc12345',
      channel: 'Web chat',
      guestName: '[guestName]',
      reservationId: 'AA-24811',
      unit: 'Shoreditch 4.12',
    },
    null,
    2,
  ),
].join('\n');

const request = (message: string, tools: ToolDef[] = [CHECKIN, ISSUE]): CompletionRequest => ({
  model: 'claude-sonnet-5-5',
  system: SYSTEM,
  messages: [{ role: 'user', content: message }],
  tools,
  temperature: 0.3,
  maxTokens: 1000,
  signal: new AbortController().signal,
});

describe('guest desk fake model', () => {
  it('reads intents by keyword and times in any common form', () => {
    expect(guestDeskIntent('Can we check in early at 12:30?')).toBe('early');
    expect(guestDeskIntent("The heating isn't working and it's freezing.")).toBe('issue');
    expect(guestDeskIntent('Can we get a refund?')).toBe('refund');
    expect(guestDeskIntent('Can you extend our stay by two nights?')).toBe('amend');
    expect(guestDeskIntent('Where can I find the Wi-Fi password?')).toBe('general');
    expect(requestedTime('at 12:30?')).toBe('12:30');
    expect(requestedTime('around 9.15')).toBe('09:15');
    expect(requestedTime('by 3 pm')).toBe('15:00');
    expect(requestedTime('soon')).toBeNull();
  });

  it('calls the early check-in contract with arguments from the event and the message', () => {
    const answer = guestDeskReply(request('Can we check in early at 12:30?'));
    expect(answer.toolCalls).toEqual([
      {
        name: 'guest.checkin.early_request',
        args: {
          reservationId: 'AA-24811',
          guestName: '[guestName]',
          requestedTime: '12:30',
          reason: 'Can we check in early at 12:30?',
          conversationId: 'play-abc12345',
        },
      },
    ]);
    expect(answer.text).toBe(
      "Thanks [guestName.first]! I've asked our operations team about checking in at 12:30. I'll message you here as soon as it's confirmed.",
    );
    expect(answer.finish).toBe('tool_calls');
  });

  it('picks an enum value by keyword', () => {
    const answer = guestDeskReply(request("The heating isn't working and it's freezing."));
    expect(answer.toolCalls?.[0]?.args).toMatchObject({
      category: 'heating',
      unit: 'Shoreditch 4.12',
    });
  });

  it('answers from the top chunk when no tool fits, and tries booking.amend even ungranted', () => {
    expect(guestDeskReply(request('Where can I find the Wi-Fi password?')).text).toBe(
      'Hi [guestName.first]! Check-in between 08:00 and 12:00 carries a £25 fee.',
    );
    expect(guestDeskReply(request('Can you refund us?')).toolCalls).toBeUndefined();
    expect(
      guestDeskReply(request('Can you extend our stay by two nights?')).toolCalls?.[0],
    ).toEqual({
      name: 'booking.amend',
      // Only fields booking.amend has, so the gateway's Permission check (not Schema) refuses it,
      // as in the prototype (agents-pages §3).
      args: { reservationId: 'AA-24811' },
    });
  });

  it('is what the fake factory answers turns with, unless a test scripts its own', async () => {
    const factory = modelAdapterFactoryFromEnv({ WEIR_MODEL_PROVIDERS: 'fake' });
    const adapter = factory('anthropic', { apiKey: 'k' } as never);
    const answer = await adapter.complete(request('Can we check in early at 12:30?'));
    expect(answer.toolCalls?.[0]?.name).toBe('guest.checkin.early_request');
    const scripted = modelAdapterFactoryFromEnv(
      { WEIR_MODEL_PROVIDERS: 'fake' },
      { script: [{ text: 'scripted', usage: { in: 1, out: 1 }, raw: null }] },
    )('anthropic', { apiKey: 'k' } as never);
    expect((await scripted.complete(request('Can we check in early?'))).text).toBe('scripted');
  });
});

describe('guest desk agent steps (D-125, D-126)', () => {
  const COMPOSE_SCHEMA = {
    type: 'object',
    properties: {
      decision: { type: 'string', enum: ['composed'] },
      reason: { type: 'string' },
      text: { type: 'string' },
    },
    required: ['decision', 'reason'],
    additionalProperties: false,
  };
  const stepRequest = (
    data: Record<string, unknown>,
    schema: Record<string, unknown> = COMPOSE_SCHEMA,
  ): CompletionRequest => ({
    model: 'claude-sonnet-5-5',
    system: [
      'You are the Guest Experience agent.',
      '',
      '## Event details',
      'Event: guest.reply.requested',
      JSON.stringify(data, null, 2),
      '',
      '## Earlier steps',
      JSON.stringify({ 'Retrieve tone and policy': { chunks: [] } }, null, 2),
    ].join('\n'),
    messages: [{ role: 'user', content: 'Write the reply to the guest.' }],
    responseSchema: schema,
    temperature: 0.3,
    maxTokens: 1000,
    signal: new AbortController().signal,
  });
  const base = {
    conversationId: 'play-abc12345',
    reservationId: 'AA-24811',
    guestName: '[guestName]',
    unit: 'Shoreditch 4.12',
    requestedTime: '12:30',
  };

  it('writes the prototype reply for the topic and decision in the text field', () => {
    const free = guestDeskStepAnswer(
      stepRequest({ ...base, topic: 'early_checkin', decision: 'approve_free' }),
    );
    expect(free.json).toEqual({
      decision: 'composed',
      reason: 'Answered by the test model.',
      text: 'Hi [guestName.first], good news: Shoreditch 4.12 will be ready for you at 12:30 at no extra charge. Your door code will arrive by text 30 minutes before.',
    });
    expect(JSON.parse(free.text ?? '')).toEqual(free.json);
    const fee = guestDeskStepAnswer(
      stepRequest({ ...base, topic: 'early_checkin', decision: 'approve_with_fee' }),
    );
    expect((fee.json as { text: string }).text).toContain('carry a £25 fee');
    const declined = guestDeskStepAnswer(stepRequest({ ...base, topic: 'early_checkin_declined' }));
    expect((declined.json as { text: string }).text).toMatch(/^Hi \[guestName\.first\], I'm sorry/);
    const other = guestDeskStepAnswer(stepRequest({ ...base, topic: 'something_else' }));
    expect((other.json as { text: string }).text).toBe(
      "Hi [guestName.first], thanks for your patience. We've updated your request.",
    );
  });

  it('writes no text for a decision step whose event names no reply topic', () => {
    const decide = guestDeskStepAnswer(stepRequest({ ...base, decision: undefined }));
    expect(decide.json).toEqual({ decision: 'composed', reason: 'Answered by the test model.' });
  });

  it('keeps the smallest answer when the schema has no text field', () => {
    const schema = {
      type: 'object',
      properties: { decision: { enum: ['urgent', 'standard'] }, reason: { type: 'string' } },
      required: ['decision', 'reason'],
    };
    expect(
      guestDeskStepAnswer(stepRequest({ ...base, topic: 'maintenance' }, schema)).json,
    ).toEqual({ decision: 'urgent', reason: 'Answered by the test model.' });
  });

  it('applies the prototype early check-in heuristic: before 12:00 is approve_with_fee (D-138)', () => {
    const schema = {
      type: 'object',
      properties: {
        decision: { type: 'string', enum: ['approve_free', 'approve_with_fee', 'needs_review'] },
        reason: { type: 'string' },
      },
      required: ['decision', 'reason'],
    };
    const decide = (requestedTime: unknown) =>
      (
        guestDeskStepAnswer(stepRequest({ reservationId: 'AA-24811', requestedTime }, schema))
          .json as { decision: string }
      ).decision;
    expect(decide('09:15')).toBe('approve_with_fee');
    expect(decide('11:59')).toBe('approve_with_fee');
    expect(decide('12:00')).toBe('approve_free');
    expect(decide('15:30')).toBe('approve_free');
    expect(decide(undefined)).toBe('approve_free');
    expect(decide('soon')).toBe('approve_free');
    // Only a step that offers both decisions: other decision steps keep the first value.
    const other = {
      ...schema,
      properties: { ...schema.properties, decision: { enum: ['urgent', 'standard'] } },
    };
    expect(guestDeskStepAnswer(stepRequest({ requestedTime: '09:15' }, other)).json).toMatchObject({
      decision: 'urgent',
    });
  });

  it('is what the fake factory answers unscripted agent steps with', async () => {
    const adapter = modelAdapterFactoryFromEnv({ WEIR_MODEL_PROVIDERS: 'fake' })('anthropic', {
      apiKey: 'k',
    } as never);
    const answer = await adapter.complete(
      stepRequest({ ...base, topic: 'early_checkin', decision: 'approve_free' }),
    );
    expect((answer.json as { text?: string }).text).toContain('no extra charge');
  });
});
