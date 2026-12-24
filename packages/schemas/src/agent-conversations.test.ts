import { describe, expect, it } from 'vitest';
import {
  answersInbox,
  firstInTurn,
  hubspotInboxKey,
  setAgentConversationsSchema,
} from './agent-conversations';
import { eventMetaSchema } from './event';

describe('agent conversations (D-355)', () => {
  it('builds inbox keys from the HubSpot account and inbox', () => {
    expect(hubspotInboxKey('123', '456')).toBe('hubspot:123:456');
  });

  it('lets an agent with no inboxes, and an event with no inbox, through', () => {
    expect(answersInbox([], 'hubspot:1:10')).toBe(true);
    expect(answersInbox(['hubspot:1:10'], undefined)).toBe(true);
    expect(answersInbox(['hubspot:1:10'], 'hubspot:1:10')).toBe(true);
    expect(answersInbox(['hubspot:1:10'], 'hubspot:1:20')).toBe(false);
    // The same inbox number in another HubSpot account is another inbox.
    expect(answersInbox(['hubspot:1:10'], 'hubspot:2:10')).toBe(false);
  });

  it('gives a free conversation to the lowest priority number, then the oldest agent', () => {
    const agents = [
      { id: 'ag_02', turnPriority: 20 },
      { id: 'ag_03', turnPriority: 10 },
      { id: 'ag_01', turnPriority: 20 },
    ];
    expect(firstInTurn(agents)?.id).toBe('ag_03');
    expect(firstInTurn(agents.filter((a) => a.id !== 'ag_03'))?.id).toBe('ag_01');
    expect(firstInTurn([])).toBeUndefined();
  });

  it('parses the settings, sorting and de-duplicating inboxes', () => {
    const parsed = setAgentConversationsSchema.parse({
      expectedUpdatedAt: '2026-12-14T09:00:00.000Z',
      inboxKeys: ['hubspot:1:20', 'hubspot:1:10', 'hubspot:1:20'],
      takesTurns: true,
      turnPriority: 5,
    });
    expect(parsed.inboxKeys).toEqual(['hubspot:1:10', 'hubspot:1:20']);
    const bad = setAgentConversationsSchema.safeParse({
      expectedUpdatedAt: 'x',
      inboxKeys: ['web chat'],
      takesTurns: true,
      turnPriority: 0,
    });
    expect(bad.success).toBe(false);
    expect(bad.error?.issues.map((i) => i.path.join('.')).sort()).toEqual([
      'inboxKeys.0',
      'turnPriority',
    ]);
  });

  it('accepts an inbox key on an event, and refuses anything else there', () => {
    expect(eventMetaSchema.safeParse({ inboxKey: 'hubspot:1:10' }).success).toBe(true);
    expect(eventMetaSchema.safeParse({ inboxKey: 'sales' }).success).toBe(false);
  });
});
