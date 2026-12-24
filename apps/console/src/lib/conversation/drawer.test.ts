import type { PlaygroundItem, PlaygroundTurnDetail } from '@weir/core';
import { describe, expect, it } from 'vitest';
import { CONVERSATION_COPY, conversationHref, conversationSummary } from './drawer';

const detail = (patch: Partial<PlaygroundTurnDetail> = {}): PlaygroundTurnDetail => ({
  turnId: 'turn_1',
  agentId: 'ag_1',
  agentName: 'Guest Experience',
  agentVersion: 4,
  action: 'answered',
  provider: 'anthropic',
  model: 'claude-sonnet-5-5',
  tokensIn: 100,
  tokensOut: 20,
  costMicroPence: 2_000_000,
  piiMasked: 0,
  startedAt: null,
  endedAt: null,
  handedOff: false,
  passages: [],
  live: [],
  ...patch,
});

const items: PlaygroundItem[] = [
  { kind: 'user', id: 'evt_1', ts: '2026-12-12T23:28:00Z', text: 'Wifi is down', guestName: null },
  {
    kind: 'user',
    id: 'evt_2',
    ts: '2026-12-12T23:41:00Z',
    text: 'Still red',
    guestName: 'Sofie L.',
  },
];

describe('conversation drawer (D-317)', () => {
  it('opens and closes on the current page, keeping other parameters', () => {
    expect(conversationHref('/nqg/main/agents/ag_1', '?tab=activity', 'hubspot-1-2')).toBe(
      '/nqg/main/agents/ag_1?tab=activity&conversation=hubspot-1-2',
    );
    expect(
      conversationHref('/nqg/main/agents/ag_1', '?tab=activity&conversation=hubspot-1-2', null),
    ).toBe('/nqg/main/agents/ag_1?tab=activity');
    expect(conversationHref('/nqg/main/handoffs', '', null)).toBe('/nqg/main/handoffs');
  });

  it('sums the replies, their cost and whether it was handed off', () => {
    expect(
      conversationSummary({
        items,
        turns: [detail(), detail({ turnId: 'turn_2', handedOff: true, costMicroPence: 1 })],
      }),
    ).toEqual({
      guestName: 'Sofie L.',
      startedAt: '2026-12-12T23:28:00Z',
      replies: 2,
      costMicroPence: 2_000_001,
      handedOff: true,
    });
    expect(conversationSummary({ items: [], turns: [] })).toEqual({
      guestName: null,
      startedAt: null,
      replies: 0,
      costMicroPence: 0,
      handedOff: false,
    });
  });

  it('words the copy in British English without em dashes', () => {
    expect(CONVERSATION_COPY.title('Sofie L.')).toBe('Conversation with Sofie L.');
    expect(CONVERSATION_COPY.read(1)).toBe('Read from knowledge (1 passage)');
    expect(CONVERSATION_COPY.masked(2)).toBe(
      '2 personal details were masked before the model saw them.',
    );
    for (const text of [CONVERSATION_COPY.textNow, CONVERSATION_COPY.textGone]) {
      expect(text).not.toContain('—');
    }
  });
});
