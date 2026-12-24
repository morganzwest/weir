import { describe, expect, it } from 'vitest';
import {
  AIRCALL_ACTION_DEFINITIONS,
  AIRCALL_ACTIONS,
  AIRCALL_EVENTS,
  aircallActionContractName,
  aircallActionInputSchema,
  aircallPublicationOf,
  aircallWebhookEnvelopeSchema,
  createAircallConnectionSchema,
  updateAircallConnectionSchema,
} from './aircall';
import { contractFieldsSchema } from './contract';

const ALL = [...AIRCALL_EVENTS];

// Shapes from https://developer.aircall.io/api-references/#call-events (values made up).
const call = (overrides: Record<string, unknown> = {}) => ({
  id: 812,
  direct_link: 'https://api.aircall.io/v1/calls/812',
  direction: 'inbound',
  status: 'done',
  missed_call_reason: null,
  started_at: 1765620000,
  answered_at: 1765620010,
  ended_at: 1765620130,
  duration: 130,
  raw_digits: '+44 20 7946 0000',
  voicemail: null,
  recording: 'https://example.invalid/recording.mp3',
  number: { id: 33, name: 'Reservations', digits: '+44 20 7946 0999', extra: 1 },
  user: { id: 7, name: 'Agent Seven', email: 'agent@example.invalid' },
  contact: null,
  tags: [],
  ...overrides,
});

describe('aircallWebhookEnvelopeSchema', () => {
  it('reads the documented envelope', () => {
    const parsed = aircallWebhookEnvelopeSchema.safeParse({
      resource: 'call',
      event: 'call.ended',
      timestamp: 1585002050,
      token: '45XXYYZZa08',
      data: call(),
    });
    expect(parsed.success).toBe(true);
  });

  it('refuses a payload without a token', () => {
    expect(
      aircallWebhookEnvelopeSchema.safeParse({
        resource: 'call',
        event: 'call.ended',
        timestamp: 1,
        data: {},
      }).success,
    ).toBe(false);
  });
});

describe('aircallPublicationOf', () => {
  it('publishes an answered call as aircall.call.ended without recording links', () => {
    const p = aircallPublicationOf({ event: 'call.ended', data: call() }, ALL);
    expect(p?.name).toBe('aircall.call.ended');
    expect(p?.conversationId).toBe('aircall-call-812');
    expect(p?.clientMessageId).toBe('ended');
    const data = (p?.data as { call: Record<string, unknown> } | undefined)?.call;
    expect(data).toMatchObject({
      callId: '812',
      direction: 'inbound',
      missedReason: null,
      answeredAt: '2025-12-13T10:00:10.000Z',
      durationSeconds: 130,
      line: { id: '33', name: 'Reservations', digits: '+44 20 7946 0999' },
      agent: { id: '7', name: 'Agent Seven' },
      hasRecording: true,
      hasVoicemail: false,
    });
    expect(JSON.stringify(p)).not.toContain('recording.mp3');
    expect(JSON.stringify(p)).not.toContain('agent@example.invalid');
  });

  it('publishes an unanswered inbound call as aircall.call.missed with the reason', () => {
    const p = aircallPublicationOf(
      {
        event: 'call.ended',
        data: call({ answered_at: null, missed_call_reason: 'out_of_opening_hours', user: null }),
      },
      ALL,
    );
    expect(p?.name).toBe('aircall.call.missed');
    expect(p?.clientMessageId).toBe('missed');
    expect((p?.data as { call: { missedReason: string } } | undefined)?.call.missedReason).toBe(
      'out_of_opening_hours',
    );
  });

  it('never calls an unanswered outbound call missed', () => {
    const p = aircallPublicationOf(
      { event: 'call.ended', data: call({ direction: 'outbound', answered_at: null }) },
      ALL,
    );
    expect(p?.name).toBe('aircall.call.ended');
  });

  it('publishes voicemails and tags, keyed so a new tag publishes again', () => {
    const voicemail = aircallPublicationOf(
      { event: 'call.voicemail_left', data: call({ voicemail: 'https://example.invalid/v.mp3' }) },
      ALL,
    );
    expect(voicemail?.name).toBe('aircall.voicemail.left');
    expect(
      (voicemail?.data as { call: { hasVoicemail: boolean } } | undefined)?.call.hasVoicemail,
    ).toBe(true);

    const one = aircallPublicationOf(
      { event: 'call.tagged', data: call({ tags: [{ id: 545, name: 'Complaint' }] }) },
      ALL,
    );
    const again = aircallPublicationOf(
      { event: 'call.tagged', data: call({ tags: [{ id: 545, name: 'Complaint' }] }) },
      ALL,
    );
    const two = aircallPublicationOf(
      {
        event: 'call.tagged',
        data: call({
          tags: [
            { id: 546, name: 'VIP' },
            { id: 545, name: 'Complaint' },
          ],
        }),
      },
      ALL,
    );
    expect(one?.name).toBe('aircall.call.tagged');
    expect(one?.clientMessageId).toBe(again?.clientMessageId);
    expect(two?.clientMessageId).not.toBe(one?.clientMessageId);
    expect(two?.clientMessageId).toBe('tagged-545.546');
  });

  it('keys many tags with a short digest', () => {
    const tags = Array.from({ length: 10 }, (_, i) => ({
      id: 100_000_000_000_000 + i,
      name: null,
    }));
    const p = aircallPublicationOf({ event: 'call.tagged', data: call({ tags }) }, ALL);
    expect(p?.clientMessageId).toMatch(/^tagged-h[0-9a-f]{8}$/);
  });

  it('publishes a new contact', () => {
    const p = aircallPublicationOf(
      {
        event: 'contact.created',
        data: {
          id: 719,
          first_name: 'Gary',
          last_name: 'Jennings',
          company_name: null,
          phone_numbers: [{ id: 1, label: 'Work', value: '+19001112222' }],
          emails: [{ id: 2, label: 'Office', value: 'gary@example.invalid' }],
        },
      },
      ALL,
    );
    expect(p).toEqual({
      name: 'aircall.contact.created',
      conversationId: 'aircall-contact-719',
      clientMessageId: 'created',
      data: {
        contact: {
          contactId: '719',
          firstName: 'Gary',
          lastName: 'Jennings',
          company: null,
          phoneNumbers: ['+19001112222'],
          emails: ['gary@example.invalid'],
        },
      },
    });
  });

  it('skips events the connection turned off, other events and malformed data', () => {
    expect(
      aircallPublicationOf({ event: 'call.ended', data: call() }, ['aircall.call.missed']),
    ).toBeNull();
    expect(aircallPublicationOf({ event: 'call.created', data: call() }, ALL)).toBeNull();
    expect(aircallPublicationOf({ event: 'call.ended', data: { id: 'x' } }, ALL)).toBeNull();
    expect(
      aircallPublicationOf({ event: 'call.ended', data: call({ direction: 'sideways' }) }, ALL),
    ).toBeNull();
  });
});

describe('connection inputs', () => {
  it('defaults every trigger and keeps their order', () => {
    const parsed = createAircallConnectionSchema.parse({
      name: 'Aircall',
      apiId: ' id ',
      apiToken: 'token',
    });
    expect(parsed.triggers).toEqual(ALL);
    expect(parsed.apiId).toBe('id');
    expect(
      createAircallConnectionSchema.parse({
        name: 'Aircall',
        apiId: 'id',
        apiToken: 't',
        triggers: ['aircall.contact.created', 'aircall.call.missed'],
      }).triggers,
    ).toEqual(['aircall.call.missed', 'aircall.contact.created']);
  });

  it('needs both credentials together when replacing them', () => {
    expect(updateAircallConnectionSchema.safeParse({ apiId: 'id' }).success).toBe(false);
    expect(updateAircallConnectionSchema.safeParse({ apiId: 'id', apiToken: 't' }).success).toBe(
      true,
    );
    expect(updateAircallConnectionSchema.safeParse({ triggers: [] }).success).toBe(false);
  });
});

describe('action definitions', () => {
  it.each(AIRCALL_ACTIONS)('%s has valid contract fields and a contract name', (action) => {
    const definition = AIRCALL_ACTION_DEFINITIONS[action];
    expect(contractFieldsSchema.safeParse(definition.fields).success).toBe(true);
    expect(aircallActionContractName('aircall', action)).toBe(`aircall.${action}`);
    const schema = aircallActionInputSchema('aircall', action) as {
      required?: string[];
    };
    expect(schema.required).toEqual(definition.fields.filter((f) => f.required).map((f) => f.name));
  });
});
