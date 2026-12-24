// Hand-off to people (D-275 to D-278): settings, points, copy and the bell notice.

import { describe, expect, it } from 'vitest';
import { createContractSchema } from './contract';
import {
  clipHandoffText,
  DEFAULT_HANDOFF_SETTINGS,
  effectiveHandoffPoints,
  HANDOFF_CONTRACT,
  HANDOFF_CONTRACT_NAME,
  HANDOFF_COPY,
  handoffBellRecipients,
  handoffGuestReply,
  readHandoffDeliveries,
  readHandoffSettings,
  saveHandoffSettingsSchema,
} from './handoff';
import {
  isNotificationHref,
  notificationContent,
  notificationIsExternal,
  notificationRecipientRoles,
} from './notification';

const HOF = 'hof_01h455vb4pex5vsknk084sn02q';
const HSC = 'hsc_01h455vb4pex5vsknk084sn02q';

describe('the conversation.handoff contract', () => {
  it('is a valid contract with a required reason and summary', () => {
    const parsed = createContractSchema.parse(HANDOFF_CONTRACT);
    expect(parsed.name).toBe(HANDOFF_CONTRACT_NAME);
    expect(parsed.fields.map((f) => [f.name, f.required])).toEqual([
      ['reason', true],
      ['summary', true],
    ]);
  });
});

describe('hand-off settings', () => {
  it('reads no row, or an unreadable one, as the defaults', () => {
    expect(readHandoffSettings(null)).toEqual(DEFAULT_HANDOFF_SETTINGS);
    expect(readHandoffSettings({ bellRole: 'viewer' })).toEqual(DEFAULT_HANDOFF_SETTINGS);
  });

  it('keeps one assignee per HubSpot account, each a HubSpot user', () => {
    const base = { bellRole: 'admin', teams: false, hubspot: true, hubspotComment: true };
    const assignee = { connectionId: HSC, actorId: 'A-12', name: 'Front desk' };
    expect(
      saveHandoffSettingsSchema.safeParse({ ...base, hubspotAssignees: [assignee] }).success,
    ).toBe(true);
    expect(
      saveHandoffSettingsSchema.safeParse({ ...base, hubspotAssignees: [assignee, assignee] })
        .success,
    ).toBe(false);
    expect(
      saveHandoffSettingsSchema.safeParse({
        ...base,
        hubspotAssignees: [{ ...assignee, actorId: 'team-1' }],
      }).success,
    ).toBe(false);
  });

  it('uses the points the workspace has on, narrowed by a step', () => {
    expect(effectiveHandoffPoints({ teams: true, hubspot: true })).toEqual(['hubspot', 'teams']);
    expect(effectiveHandoffPoints({ teams: true, hubspot: false })).toEqual(['teams']);
    expect(effectiveHandoffPoints({ teams: true, hubspot: true }, ['teams'])).toEqual(['teams']);
    expect(effectiveHandoffPoints({ teams: false, hubspot: true }, ['teams'])).toEqual([]);
  });

  it('rings the bell for the chosen role and those above it', () => {
    expect(handoffBellRecipients('approver')).toEqual(['owner', 'admin', 'approver']);
    expect(handoffBellRecipients('builder')).toEqual(['owner', 'admin', 'builder']);
    expect(handoffBellRecipients('owner')).toEqual(['owner']);
  });
});

describe('hand-off text', () => {
  it("keeps the agent's own reply before the fixed line, so safety steps reach the guest (D-316)", () => {
    expect(handoffGuestReply('Open the windows now. If anyone feels unwell, call 999.')).toBe(
      `Open the windows now. If anyone feels unwell, call 999.\n\n${HANDOFF_COPY.guestLine}`,
    );
    expect(handoffGuestReply(null)).toBe(HANDOFF_COPY.guestLine);
    expect(handoffGuestReply('   ')).toBe(HANDOFF_COPY.guestLine);
  });

  it('collapses whitespace and clips with an ellipsis', () => {
    expect(clipHandoffText('  a \n b  ', 10)).toBe('a b');
    expect(clipHandoffText('abcdefghij', 5)).toBe('abcd…');
    expect(clipHandoffText(42, 5)).toBe('');
  });

  it('builds the HubSpot comment without empty lines', () => {
    expect(
      HANDOFF_COPY.comment({ reason: 'Refund', summary: '', by: 'Concierge', link: null }),
    ).toBe('Weir handed this conversation to the team (Concierge).\nReason: Refund');
  });

  it('writes no em dashes in its copy', () => {
    const strings = JSON.stringify(HANDOFF_COPY);
    expect(strings).not.toContain('—');
    expect(HANDOFF_COPY.guestLine).not.toContain('—');
  });

  it('reads stored deliveries leniently', () => {
    expect(
      readHandoffDeliveries({
        guest: { state: 'sent', at: '2026-12-08T10:00:00.000Z', detail: null },
        hubspot: { state: 'odd' },
      }),
    ).toEqual({ guest: { state: 'sent', at: '2026-12-08T10:00:00.000Z', detail: null } });
    expect(readHandoffDeliveries([])).toEqual({});
  });
});

describe('the handoff_requested notice', () => {
  const notice = {
    kind: 'handoff_requested' as const,
    handoffId: HOF,
    reason: 'The guest asked for a person',
    by: 'Concierge',
    bellRole: 'builder' as const,
    external: false,
    test: false,
  };

  it('links to the hand-off and goes to the chosen role', () => {
    const content = notificationContent(notice);
    expect(content.href).toBe(`handoffs?handoff=${HOF}`);
    expect(isNotificationHref(content.href)).toBe(true);
    expect(content.title).toBe('Hand-off needed');
    expect(notificationRecipientRoles(notice)).toEqual(['owner', 'admin', 'builder']);
  });

  it('stays inside Weir unless the hand-off uses Teams', () => {
    expect(notificationIsExternal(notice)).toBe(false);
    expect(notificationIsExternal({ ...notice, external: true })).toBe(true);
  });
});
