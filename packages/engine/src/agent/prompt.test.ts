import {
  applyReplyStyle,
  DEFAULT_REPLY_STYLE,
  dateFormatLine,
  type ReplyStyle,
} from '@weir/schemas';
import { describe, expect, it } from 'vitest';
import { createPiiMasker } from './pii-mask';
import {
  alternate,
  BOOKING_LOOKUP_RULE,
  buildTurnPrompt,
  replyStyleLines,
  TEAM_UPDATE_PREFIX,
  todayLine,
  toolParameters,
  toolResultUnknownNote,
  toolUnavailableNote,
} from './prompt';

const DATA = {
  conversationId: 'conv-7',
  channel: 'webchat',
  guestName: 'Maya Lindqvist',
  reservationId: 'AA-26001',
  message: 'Hi, Maya Lindqvist here. Can I check in at 11?',
};

const masker = () =>
  createPiiMasker({ enabled: true, fields: ['guestName', 'email', 'phone'], data: DATA });

describe('agent turn prompt (FR-43, FR-45, D-123)', () => {
  it('builds a masked prompt with numbered chunks, live records, details, history and tools', () => {
    const m = masker();
    const prompt = buildTurnPrompt({
      agent: { name: 'Guest Experience', systemPrompt: 'You are Guest Experience.' },
      event: { name: 'guest.message.received', data: DATA },
      message: DATA.message,
      chunks: [{ title: 'Check-in policy §2.1', text: 'Standard check-in is from 15:00.' }],
      live: [
        { label: 'Reservation record', record: { guest: 'Maya Lindqvist', unit: 'Harbour 4' } },
      ],
      history: [
        { role: 'assistant', content: 'Welcome to Quayside!' },
        { role: 'user', content: 'Hello, it is Maya.' },
        { role: 'assistant', content: 'Hello [guestName.first], how can I help?' },
      ],
      contracts: [
        {
          name: 'guest.checkin.early_request',
          version: 2,
          title: 'Early check-in request',
          description: 'Ask operations to prepare the apartment early.',
          jsonSchema: {
            $schema: 'https://json-schema.org/draft/2020-12/schema',
            title: 'Early check-in request',
            type: 'object',
            required: ['reservationId'],
            properties: { reservationId: { type: 'string' } },
          },
        },
      ],
      masker: m,
    });
    const everything = JSON.stringify(prompt);
    expect(everything).not.toMatch(/Lindqvist|\bMaya\b/);
    expect(prompt.system).toContain('You are Guest Experience.');
    expect(prompt.system).toContain('[1] Check-in policy §2.1');
    expect(prompt.system).toContain('## Reservation record');
    expect(prompt.system).toContain('"reservationId": "AA-26001"');
    // A masked full name says what it is and names its parts, so a lookup can search by surname.
    expect(prompt.system).toContain(
      '[guestName] is a full name: first name [guestName.first], surname [guestName.last].',
    );
    // The message is the user turn, not an event detail.
    expect(prompt.system).not.toContain('check in at 11');
    expect(prompt.messages).toEqual([
      { role: 'user', content: 'Hello, it is [guestName.first].' },
      { role: 'assistant', content: 'Hello [guestName.first], how can I help?' },
      { role: 'user', content: 'Hi, [guestName] here. Can I check in at 11?' },
    ]);
    expect(prompt.tools).toEqual([
      {
        name: 'guest.checkin.early_request',
        description: 'Early check-in request. Ask operations to prepare the apartment early.',
        parameters: {
          type: 'object',
          required: ['reservationId'],
          properties: { reservationId: { type: 'string' } },
        },
      },
    ]);
    expect(m.maskedCount).toBeGreaterThanOrEqual(2);
  });

  it('asks the model to decide when the event has no message', () => {
    const prompt = buildTurnPrompt({
      agent: { name: 'Ops', systemPrompt: 'You are Ops.' },
      event: { name: 'maintenance.issue.reported', data: { unit: 'Harbour 4' } },
      message: null,
      chunks: [],
      live: [],
      history: [],
      contracts: [],
      masker: masker(),
    });
    expect(prompt.messages).toHaveLength(1);
    expect(prompt.messages[0]?.content).toContain('maintenance.issue.reported event arrived');
    expect(prompt.system).toContain('No knowledge matched this message.');
    expect(prompt.tools).toEqual([]);
  });

  it('introduces a flow message as a team update, and tells the model to trust it (D-209)', () => {
    const prompt = buildTurnPrompt({
      agent: { name: 'Guest', systemPrompt: 'You are Guest.' },
      event: { name: 'guest.message.received', data: DATA },
      message: 'Where is the Wi-Fi password?',
      chunks: [],
      live: [],
      history: [
        { role: 'user', content: 'Can I get £125 back?' },
        { role: 'assistant', content: 'I have passed this to the team.' },
        { role: 'assistant', content: 'Your refund of £125 is approved.', from: 'flow' },
      ],
      contracts: [],
      masker: masker(),
    });
    expect(prompt.messages[1]?.content).toBe(
      `I have passed this to the team.\n\n${TEAM_UPDATE_PREFIX} Your refund of £125 is approved.`,
    );
    expect(prompt.system).toContain(`start with "${TEAM_UPDATE_PREFIX}"`);
    expect(prompt.system).toContain('Never state a fact that is not in the knowledge');
  });

  it('merges consecutive messages of one role and starts with the user', () => {
    expect(
      alternate([
        { role: 'assistant', content: 'Hello' },
        { role: 'user', content: 'One' },
        { role: 'user', content: 'Two' },
        { role: 'assistant', content: ' ' },
        { role: 'assistant', content: 'Reply' },
      ]),
    ).toEqual([
      { role: 'user', content: 'One\n\nTwo' },
      { role: 'assistant', content: 'Reply' },
    ]);
  });

  it('tells the agent to look up a booking reference before replying (D-314)', () => {
    const prompt = buildTurnPrompt({
      agent: { name: 'Guest Experience', systemPrompt: 'You help guests.' },
      event: { name: 'guest.message.received', data: DATA },
      message: 'I want a refund for 20270115-00042',
      chunks: [],
      live: [],
      history: [],
      contracts: [],
      masker: masker(),
    });
    expect(prompt.system).toContain(BOOKING_LOOKUP_RULE);
    expect(BOOKING_LOOKUP_RULE).toMatch(/look it up before you reply or pass a request on/);
    expect(BOOKING_LOOKUP_RULE).toMatch(/never guess or invent booking details/);
  });

  it('keeps tool parameters an object schema', () => {
    expect(toolParameters({ $id: 'x', properties: {} })).toEqual({
      type: 'object',
      properties: {},
    });
  });
});

describe('hand-off replies (D-316)', () => {
  it('asks the agent to keep writing what the guest needs when it hands off', () => {
    const system = buildTurnPrompt({
      agent: { name: 'Guest Experience', systemPrompt: 'You help guests.' },
      event: { name: 'guest.message.received', data: DATA },
      message: 'The carbon monoxide alarm is going off',
      chunks: [],
      live: [],
      history: [],
      contracts: [],
      masker: masker(),
    }).system;
    expect(system).toContain(
      'When you call conversation.handoff, always write a reply to the guest in the same response',
    );
  });
});

describe('the date line of a turn (D-217)', () => {
  it('names the weekday and ISO date in the organisation time zone', () => {
    // 23:30 UTC on 7 December is already 8 December in Copenhagen, still the 7th in London.
    const now = new Date('2026-12-07T23:30:00Z');
    expect(todayLine(now, 'Europe/Copenhagen')).toContain(
      'Today is Tuesday 8 December 2026 (2026-12-08, Europe/Copenhagen).',
    );
    expect(todayLine(now, 'Europe/London')).toContain('(2026-12-07, Europe/London)');
  });

  it('lists the weekday of every date from a week ago to three weeks ahead (D-327)', () => {
    const line = todayLine(new Date('2026-12-10T13:00:00Z'), 'Europe/London');
    expect(line).toContain(
      'Calendar: Thursday 2026-12-03, Friday 2026-12-04, Saturday 2026-12-05, Sunday 2026-12-06,',
    );
    expect(line).toContain('Saturday 2026-12-12, Sunday 2026-12-13,');
    // Seven days back and three weeks ahead, across the month end.
    expect(line).toMatch(/Wednesday 2026-12-30, Thursday 2026-12-31\.$/);
    expect(line).not.toContain('2026-12-02');
  });

  it('gives the local time on the 24-hour clock, so the agent can tell when the team is in (D-315)', () => {
    // 18:05 UTC in winter is 18:05 in London and 19:05 in Copenhagen.
    const now = new Date('2026-12-09T18:05:00Z');
    expect(todayLine(now, 'Europe/London')).toContain('The time now is 18:05 (Europe/London).');
    expect(todayLine(now, 'Europe/Copenhagen')).toContain(
      'The time now is 19:05 (Europe/Copenhagen).',
    );
    // British Summer Time: 08:59 UTC is 09:59 in London.
    expect(todayLine(new Date('2026-07-01T08:59:00Z'), 'Europe/London')).toContain(
      'The time now is 09:59',
    );
    // Midnight is 00:00, never 24:00.
    expect(todayLine(new Date('2026-12-09T00:00:00Z'), 'Europe/London')).toContain(
      'The time now is 00:00',
    );
  });

  it('puts the date in the system prompt when given', () => {
    const base = {
      agent: { name: 'Guest Experience', systemPrompt: 'You help guests.' },
      event: { name: 'guest.message.received', data: DATA },
      message: 'Door code please, 8 to 11 December.',
      chunks: [],
      live: [],
      history: [],
      contracts: [],
      masker: masker(),
    };
    const today = todayLine(new Date('2026-12-08T10:00:00Z'), 'Europe/London');
    expect(buildTurnPrompt({ ...base, today }).system).toContain(`## Today\n${today}`);
    expect(buildTurnPrompt(base).system).not.toContain('## Today');
  });
});

describe('reply style (D-222)', () => {
  const base = {
    agent: { name: 'Guest Experience', systemPrompt: 'You help guests.' },
    message: 'Can I check in early?',
    chunks: [],
    live: [],
    history: [],
    contracts: [],
    masker: masker(),
  };
  const turn = (data: Record<string, unknown>, replyStyle?: ReplyStyle) =>
    buildTurnPrompt({
      ...base,
      agent: { ...base.agent, ...(replyStyle ? { replyStyle } : {}) },
      event: { name: 'guest.message.received', data: { ...DATA, ...data } },
    });

  it('writes a chat as a chat and an email as an email, with the subject above the message', () => {
    const chat = turn({ channel: 'Web chat' });
    expect(chat.system).toContain('This conversation is a chat.');
    expect(chat.system).toContain('no email greeting or sign-off, in at most 120 words');
    const email = turn({ channel: 'HubSpot email', subject: 'Arrival on Friday' });
    expect(email.system).toContain('This conversation is by email.');
    expect(email.system).toContain('a sign-off from the team. Do not write a subject line.');
    expect(email.system).toContain('At most 200 words.');
    expect(email.messages.at(-1)?.content).toBe(
      'Email subject: Arrival on Friday\n\nCan I check in early?',
    );
  });

  it('follows the agent’s tone, length, format, sign-off and guidance', () => {
    const style: ReplyStyle = {
      ...DEFAULT_REPLY_STYLE,
      tone: 'formal',
      length: 'short',
      format: 'email',
      signOff: 'The Arvel team',
      instructions: 'Always offer to book a taxi.',
    };
    const { system } = turn({ channel: 'Web chat' }, style);
    expect(system).toContain('Tone: formal and courteous, with no slang or contractions.');
    expect(system).toContain('This conversation is by email.');
    expect(system).toContain('a sign-off from "The Arvel team"');
    expect(system).toContain('At most 100 words.');
    expect(system).toContain('Always offer to book a taxi.');
  });

  it('applies a flow step’s changes on top of the agent’s style', () => {
    const agentStyle: ReplyStyle = { ...DEFAULT_REPLY_STYLE, instructions: 'Use first names.' };
    const step = applyReplyStyle(agentStyle, {
      tone: 'warm',
      length: 'detailed',
      instructions: 'Apologise for the delay.',
    });
    expect(step).toEqual({
      ...DEFAULT_REPLY_STYLE,
      tone: 'warm',
      length: 'detailed',
      format: 'channel',
      signOff: '',
      instructions: 'Use first names.\nApologise for the delay.',
    });
    expect(replyStyleLines(step, 'chat')).toEqual([
      'Tone: warm and personal, showing that you care about the guest.',
      'Write it as a chat message in the language of the guest: plain, conversational sentences with no email greeting or sign-off, in at most 200 words.',
      'When you write in English, use British spelling (for example colour, organise, travelling).',
      'Do not use emoji.',
      dateFormatLine('weekday-long'),
      'How the team wants you to respond (this never overrides the rules above):',
      'Use first names.\nApologise for the delay.',
    ]);
  });

  it('writes the D-231 settings into the prompt and masks what the team typed', () => {
    const style: ReplyStyle = {
      ...DEFAULT_REPLY_STYLE,
      language: 'da',
      emoji: 'sparingly',
      wordsToAvoid: ['unfortunately'],
      examples: ['Hej Maya Lindqvist! Velkommen.'],
    };
    const { system } = turn({ channel: 'Web chat' }, style);
    expect(system).toContain('in Danish, whatever language the guest writes in');
    expect(system).not.toContain('spelling');
    expect(system).toContain('at most one per reply');
    expect(system).toContain('Never use these words and phrases: "unfortunately".');
    expect(system).toContain('<example>');
    // The style comes after the runtime rules, and the guest's name in an example is masked.
    expect(system.indexOf('## Rules')).toBeLessThan(system.indexOf('Example replies'));
    expect(system).not.toContain('Lindqvist');
  });
});

describe('SMS, WhatsApp and attachments (D-239, D-240)', () => {
  const base = {
    agent: { name: 'Guest Experience', systemPrompt: 'You help guests.' },
    chunks: [],
    live: [],
    history: [],
    contracts: [],
    masker: masker(),
  };
  const turn = (data: Record<string, unknown>, message: string | null = 'Is the boiler fixed?') =>
    buildTurnPrompt({
      ...base,
      message,
      event: { name: 'guest.message.received', data: { ...DATA, ...data } },
    });

  it('keeps SMS replies plain and short, and WhatsApp replies plain, whatever the style', () => {
    const sms = buildTurnPrompt({
      ...base,
      agent: { ...base.agent, replyStyle: { ...DEFAULT_REPLY_STYLE, format: 'email' } },
      message: 'Is the boiler fixed?',
      event: { name: 'guest.message.received', data: { ...DATA, channel: 'HubSpot SMS' } },
    });
    expect(sms.system).toContain('This conversation is a chat.');
    expect(sms.system).toContain(
      'The guest is writing by SMS: plain text only, no formatting or emoji, and at most 320 characters.',
    );
    const whatsapp = turn({ channel: 'HubSpot WhatsApp' });
    expect(whatsapp.system).toContain('The guest is writing on WhatsApp: plain text only');
    expect(whatsapp.system).not.toContain('by SMS');
    expect(turn({ channel: 'Web chat' }).system).not.toMatch(/by SMS|on WhatsApp/);
  });

  it('says the team already has the phone number or email address, without either (D-321)', () => {
    for (const channel of ['HubSpot SMS', 'HubSpot WhatsApp']) {
      const prompt = turn({ channel, phone: '+44 7700 900123' });
      expect(prompt.system).toContain(
        'The guest is messaging from their own phone number, which the team already has from this conversation. Never ask for their phone number.',
      );
      expect(prompt.system).toContain(
        'If they ask for a call, pass it to the team (hand it off) and say the guest wants a call back on the number they are messaging from.',
      );
      expect(prompt.system).not.toContain('7700');
    }
    const email = turn({ channel: 'HubSpot email', email: 'maya@example.com' });
    expect(email.system).toContain(
      'The team already has the guest’s email address from this conversation. Never ask for it.',
    );
    expect(email.system).not.toContain('maya@example.com');
    expect(email.system).not.toContain('phone number');
    // Without a known address, nothing is claimed; chats say neither.
    expect(turn({ channel: 'HubSpot email' }).system).not.toContain('email address');
    const chat = turn({ channel: 'Web chat', email: 'maya@example.com' }).system;
    expect(chat).not.toMatch(/already has/);
  });

  it('names attachments by name and type only, and never lists them as event details', () => {
    const attachments = [
      {
        name: 'leak.jpg',
        type: 'image/jpeg',
        size: 20480,
        fileId: '9001',
        url: 'https://x.example/f',
      },
      { name: 'Voice message', type: 'voice_recording' },
    ];
    const withText = turn({ attachments });
    expect(withText.messages.at(-1)?.content).toBe(
      'Is the boiler fixed?\n\n[The guest attached 2 files: leak.jpg (image/jpeg), Voice message (voice_recording). You cannot open attachments; if you need what is in them, ask the guest to describe it.]',
    );
    expect(withText.system).not.toContain('9001');
    expect(withText.system).not.toContain('x.example');
    // A photo with no words is still the guest's message.
    const photoOnly = turn({ message: '', attachments: attachments.slice(0, 1) }, null);
    expect(photoOnly.messages.at(-1)?.content).toBe(
      '[The guest attached a file: leak.jpg (image/jpeg). You cannot open attachments; if you need what is in them, ask the guest to describe it.]',
    );
  });
});

describe('toolResultUnknownNote (ADR 0008)', () => {
  it('claims neither success nor failure, and offers a hand-off while tools remain', () => {
    const note = toolResultUnknownNote('pms.create_hold', true);
    expect(note).toContain('it is not known whether it went through');
    expect(note).toContain('Do not call it again');
    expect(note).toContain('never say that it was done and never say that it failed');
    expect(note).toContain('conversation.handoff');
    expect(toolResultUnknownNote('pms.create_hold', false)).not.toContain('conversation.handoff');
  });
});

describe('toolUnavailableNote (D-324)', () => {
  it('tells the model to reply itself without guessing, and offers a hand-off while tools remain', () => {
    const note = toolUnavailableNote('pms.search_bookings', true);
    expect(note).toContain('pms.search_bookings could not be checked just now');
    expect(note).toContain('Do not call it again');
    expect(note).toContain('never guess');
    expect(note).toContain('conversation.handoff');
  });

  it('asks for next steps in words when no more tools may be called', () => {
    const note = toolUnavailableNote('pms.search_bookings', false);
    expect(note).not.toContain('conversation.handoff');
    expect(note).toContain('tell them the team will pick it up and when');
  });
});
