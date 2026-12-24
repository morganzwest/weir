import type { HubspotMessage } from '@weir/integrations';
import { shadowExchanges } from '@weir/schemas';
import { describe, expect, it } from 'vitest';
import { shadowThreadFromHubspot } from './thread';

// D-320: a HubSpot thread as Shadow mode replays it.

let n = 0;
function message(over: Partial<HubspotMessage> = {}): HubspotMessage {
  n += 1;
  return {
    id: `m${n}`,
    type: 'MESSAGE',
    direction: 'INCOMING',
    createdAt: '2026-12-12T23:28:00.000Z',
    createdBy: 'V-1',
    text: 'The wifi is down.',
    richText: null,
    subject: null,
    channelId: '1000',
    channelAccountId: '55',
    senders: [{ actorId: 'V-1', name: 'Sofie L.', deliveryIdentifier: null }],
    archived: false,
    attachments: [],
    truncationStatus: null,
    ...over,
  };
}

const team = (over: Partial<HubspotMessage> = {}) =>
  message({
    direction: 'OUTGOING',
    createdBy: 'A-7',
    senders: [{ actorId: 'A-7', name: 'Priya Shah', deliveryIdentifier: null }],
    ...over,
  });

describe('shadowThreadFromHubspot', () => {
  it('keeps guest and team messages in time order, with who replied', () => {
    const thread = shadowThreadFromHubspot([
      team({ createdAt: '2026-12-13T00:40:00.000Z', text: 'Please restart the router.' }),
      message(),
      message({ type: 'COMMENT', createdAt: '2026-12-13T00:41:00.000Z', text: 'Internal note' }),
      message({ createdAt: '2026-12-13T00:52:00.000Z', archived: true, text: 'Archived' }),
      message({
        createdAt: '2026-12-13T00:53:00.000Z',
        text: null,
        richText: '<p>Still <b>red</b></p>',
      }),
      message({ createdAt: '2026-12-13T00:54:00.000Z', text: '   ' }),
    ]);
    expect(thread.messages).toEqual([
      { from: 'guest', text: 'The wifi is down.', at: '2026-12-12T23:28:00.000Z', author: null },
      {
        from: 'team',
        text: 'Please restart the router.',
        at: '2026-12-13T00:40:00.000Z',
        author: 'Priya Shah',
      },
      { from: 'guest', text: 'Still red', at: '2026-12-13T00:53:00.000Z', author: null },
    ]);
    expect(thread.guestName).toBe('Sofie L.');
    expect(thread.handledBy).toBe('Priya Shah');
    expect(thread.channelId).toBe('1000');
    // And the replay of the second guest message sees the team's first reply, nothing later.
    expect(shadowExchanges(thread.messages)[1]?.history).toHaveLength(2);
  });

  it('cuts long messages and long threads', () => {
    const many = Array.from({ length: 200 }, (_, i) =>
      message({
        createdAt: new Date(Date.UTC(2026, 11, 1, 0, i)).toISOString(),
        text: 'x'.repeat(9_000),
      }),
    );
    const thread = shadowThreadFromHubspot(many);
    expect(thread.messages).toHaveLength(120);
    expect(thread.messages.every((m) => m.text.length <= 8_000)).toBe(true);
    // Whole emails are kept past guestText's 4,000 characters.
    expect(thread.messages[0]?.text.length).toBeGreaterThan(4_000);
  });

  it('heads the first guest message with the subject and drops mail-client banners', () => {
    const thread = shadowThreadFromHubspot(
      [
        message({
          text: "You don't often get email from a@b.example. Learn why this is important<https://aka.ms/x>\nThe code 482913 is not working",
        }),
        message({ createdAt: '2026-12-12T23:40:00.000Z', text: 'Still locked out' }),
      ],
      'Check in details - Booking B7K2M4P9-001',
    );
    expect(thread.messages[0]?.text).toBe(
      'Subject: Check in details - Booking B7K2M4P9-001\n\nThe code 482913 is not working',
    );
    expect(thread.messages[1]?.text).toBe('Still locked out');
  });

  it('has no team when nobody replied', () => {
    const thread = shadowThreadFromHubspot([message({ senders: [] })]);
    expect(thread.handledBy).toBeNull();
    expect(thread.guestName).toBeNull();
  });

  it('removes NUL characters Postgres cannot store (D-325)', () => {
    const thread = shadowThreadFromHubspot(
      [
        message({
          text: 'Heating\u0000 is off',
          senders: [{ actorId: 'V-1', name: 'Sofie\u0000 L.', deliveryIdentifier: null }],
        }),
      ],
      'Heating\u0000 // Flat 2',
    );
    expect(thread.messages[0]?.text).toBe('Subject: Heating // Flat 2\n\nHeating is off');
    expect(thread.guestName).toBe('Sofie L.');
    expect(JSON.stringify(thread)).not.toContain('\\u0000');
  });
});
