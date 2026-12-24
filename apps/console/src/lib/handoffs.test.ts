import type { HandoffSettingsView } from '@weir/schemas';
import { describe, expect, it } from 'vitest';
import {
  HANDOFFS_COPY,
  handoffDeliveryBadge,
  handoffDeliveryRows,
  handoffPointsLabel,
  handoffSettingsForm,
  handoffSettingsInput,
  handoffStatusBadge,
} from './handoffs';

const HSC_A = 'hsc_01jzzzzzzzzzzzzzzzzzzzzzzz';
const HSC_B = 'hsc_01jyyyyyyyyyyyyyyyyyyyyyyy';

const view: HandoffSettingsView = {
  bellRole: 'builder',
  teams: true,
  hubspot: true,
  hubspotComment: false,
  hubspotAssignees: [
    { connectionId: HSC_A, actorId: 'A-1', name: 'Front desk' },
    // An account removed since: dropped on save.
    { connectionId: 'hsc_01jxxxxxxxxxxxxxxxxxxxxxxx', actorId: 'A-9', name: 'Gone' },
  ],
  contractId: null,
  teamsChannels: [],
  hubspotConnections: [
    { id: HSC_A, name: 'Guest help desk', portalId: '1' },
    { id: HSC_B, name: 'Owners', portalId: '2' },
  ],
};

describe('hand-off status words', () => {
  it('shows open as waiting on the team and returned as done, with words', () => {
    expect(handoffStatusBadge('open')).toEqual({ status: 'waiting', label: 'With the team' });
    expect(handoffStatusBadge('returned')).toEqual({ status: 'completed', label: 'Given back' });
  });

  it('names each delivery state', () => {
    const at = '2026-12-08T10:00:00.000Z';
    expect(handoffDeliveryBadge({ state: 'sent', at, detail: null }).label).toBe('Sent');
    expect(handoffDeliveryBadge({ state: 'failed', at, detail: 'x' }).status).toBe('failed');
    expect(handoffDeliveryBadge({ state: 'skipped', at, detail: null }).label).toBe('Skipped');
    expect(handoffDeliveryBadge({ state: 'pending', at, detail: null }).label).toBe('Queued');
  });

  it('lists deliveries guest first and only those the hand-off has', () => {
    const at = '2026-12-08T10:00:00.000Z';
    expect(
      handoffDeliveryRows({
        deliveries: {
          hubspot: { state: 'sent', at, detail: null },
          guest: { state: 'pending', at, detail: null },
        },
      }).map((row) => row.label),
    ).toEqual([HANDOFFS_COPY.sheet.delivery.guest, HANDOFFS_COPY.sheet.delivery.hubspot]);
    expect(handoffDeliveryRows({ deliveries: {} })).toEqual([]);
  });

  it('says which points a hand-off used besides the bell', () => {
    expect(handoffPointsLabel({ points: [] })).toBe('The bell only');
    expect(handoffPointsLabel({ points: ['hubspot', 'teams'] })).toBe(
      'The bell, HubSpot, Microsoft Teams',
    );
  });
});

describe('hand-off settings form', () => {
  it('keeps one assignee per connected account and none for the others', () => {
    const form = handoffSettingsForm(view);
    expect(form.assignees).toEqual({
      [HSC_A]: { connectionId: HSC_A, actorId: 'A-1', name: 'Front desk' },
      [HSC_B]: null,
    });
    expect(form.hubspotComment).toBe(false);
  });

  it('sends only assignees of accounts that still exist', () => {
    const form = handoffSettingsForm(view);
    form.assignees[HSC_B] = { connectionId: HSC_B, actorId: 'A-2', name: 'Owner team lead' };
    expect(handoffSettingsInput(form, view)).toEqual({
      bellRole: 'builder',
      teams: true,
      hubspot: true,
      hubspotComment: false,
      hubspotAssignees: [
        { connectionId: HSC_A, actorId: 'A-1', name: 'Front desk' },
        { connectionId: HSC_B, actorId: 'A-2', name: 'Owner team lead' },
      ],
    });
  });

  it('writes no em dashes in its copy', () => {
    expect(JSON.stringify(HANDOFFS_COPY)).not.toContain('—');
  });
});
