// Hand-offs (D-275 to D-278): the Hand-offs page's and the settings card's copy, status words and
// the small pure helpers the components and the unit test share.

import {
  HANDOFF_BELL_ROLE_LABELS,
  HANDOFF_COPY,
  HANDOFF_POINT_LABELS,
  HANDOFF_TRIGGER_LABELS,
  type HandoffAssignee,
  type HandoffDelivery,
  type HandoffDeliveryPart,
  type HandoffSettingsView,
  type HandoffStatus,
  type HandoffView,
  type SaveHandoffSettingsInput,
} from '@weir/schemas';

export const HANDOFFS_COPY = {
  page: {
    description:
      'Conversations your agents or flows handed to a person. While a conversation is with your team, agents do not reply to it. Give it back when you are done.',
    tabs: { open: 'With the team', returned: 'Given back', all: 'All' },
    empty: {
      open: {
        title: 'Nothing waiting',
        description: 'No conversation is waiting for a person.',
      },
      returned: {
        title: 'Nothing given back yet',
        description: 'Hand-offs you give back to an agent appear here.',
      },
      all: {
        title: 'No hand-offs yet',
        description:
          'When an agent calls conversation.handoff, something goes wrong or a flow reaches a Hand off step, the conversation appears here.',
      },
    },
    columns: { reason: 'Reason', by: 'Handed off by', channel: 'Channel', status: 'Status' },
    noConversation: 'No conversation',
    readOnly: 'Only approvers, builders, admins and owners can give a conversation back.',
  },
  sheet: {
    title: 'Hand-off',
    reason: 'Reason',
    summary: 'Summary',
    noSummary: 'No summary.',
    by: 'Handed off by',
    trigger: 'Why',
    conversation: 'Conversation',
    channel: 'Channel',
    raised: 'Handed off',
    returned: 'Given back',
    run: 'Run',
    deliveries: 'Delivery',
    delivery: { guest: 'Line to the guest', hubspot: 'HubSpot thread' },
    points: 'Points',
    bellOnly: 'The bell only',
    notFound: 'This hand-off could not be found.',
    loadFailed: 'This hand-off could not be loaded. Try again in a moment.',
  },
  card: {
    title: 'Hand-off to a person',
    description:
      'Where Weir tells your team when an agent or flow hands a conversation to a person. The bell always rings; HubSpot and Teams are optional.',
    bell: 'Ring the bell for',
    bellHint: 'Members with this role or above get a notice in the bell.',
    teams: 'Post to Microsoft Teams',
    teamsHint: (channels: readonly string[]) =>
      channels.length === 0
        ? 'No Teams channel hears hand-offs yet. Choose “Hand-off to a person” on a channel in the Microsoft Teams card.'
        : `Posts to ${channels.join(', ')}.`,
    hubspot: 'Assign the HubSpot thread',
    hubspotHint:
      'For conversations from HubSpot: assigns the thread to the user you choose for each account.',
    comment: 'Add an internal comment with the reason and summary',
    noHubspot: 'No HubSpot account is connected.',
    assignee: (account: string) => `Assign threads of ${account} to`,
    nobody: 'Nobody (leave the thread as it is)',
    loadUsers: 'Choose user',
    usersFailed:
      'Weir could not read the users of this HubSpot account. Check its token in the HubSpot card.',
    teamsNote: 'HubSpot can assign a thread to a user, not to a team.',
    contract: 'conversation.handoff contract',
    contractReady: 'Ready to grant on an agent’s Access tab.',
    contractMissing: 'Add it so agents can hand a conversation to a person.',
    addContract: 'Add contract',
    save: 'Save hand-off settings',
    saved: HANDOFF_COPY.settings.saved,
  },
} as const;

type Badge = { status: string; label: string };

/** Status as StatusBadge reads it: open is waiting on a person, returned is done. */
export function handoffStatusBadge(status: HandoffStatus): Badge {
  return status === 'open'
    ? { status: 'waiting', label: HANDOFFS_COPY.page.tabs.open }
    : { status: 'completed', label: HANDOFFS_COPY.page.tabs.returned };
}

/** How one delivery went, as a StatusBadge. */
export function handoffDeliveryBadge(delivery: HandoffDelivery): Badge {
  switch (delivery.state) {
    case 'sent':
      return { status: 'completed', label: 'Sent' };
    case 'failed':
      return { status: 'failed', label: 'Not sent' };
    case 'skipped':
      return { status: 'skipped', label: 'Skipped' };
    default:
      return { status: 'queued', label: 'Queued' };
  }
}

/** The deliveries a hand-off has, in a fixed order. */
export function handoffDeliveryRows(
  view: Pick<HandoffView, 'deliveries'>,
): { part: HandoffDeliveryPart; label: string; delivery: HandoffDelivery }[] {
  const order: HandoffDeliveryPart[] = ['guest', 'hubspot'];
  return order.flatMap((part) => {
    const delivery = view.deliveries[part];
    return delivery ? [{ part, label: HANDOFFS_COPY.sheet.delivery[part], delivery }] : [];
  });
}

export const handoffTriggerLabel = (view: Pick<HandoffView, 'trigger'>) =>
  HANDOFF_TRIGGER_LABELS[view.trigger];

/** "The bell only", or the bell and the points used. */
export function handoffPointsLabel(view: Pick<HandoffView, 'points'>): string {
  if (view.points.length === 0) return HANDOFFS_COPY.sheet.bellOnly;
  return ['The bell', ...view.points.map((p) => HANDOFF_POINT_LABELS[p])].join(', ');
}

export const channelLabel = (channel: HandoffView['channel']) =>
  channel === 'hubspot' ? 'HubSpot' : channel === 'webchat' ? 'Web chat' : '';

export const bellRoleOptions = () =>
  Object.entries(HANDOFF_BELL_ROLE_LABELS).map(([value, label]) => ({ value, label }));

/** The settings form's state, from the saved view. */
export interface HandoffSettingsForm {
  bellRole: SaveHandoffSettingsInput['bellRole'];
  teams: boolean;
  hubspot: boolean;
  hubspotComment: boolean;
  /** One per HubSpot account; null leaves its threads unassigned. */
  assignees: Record<string, HandoffAssignee | null>;
}

export function handoffSettingsForm(view: HandoffSettingsView): HandoffSettingsForm {
  const assignees: Record<string, HandoffAssignee | null> = {};
  for (const connection of view.hubspotConnections) {
    assignees[connection.id] =
      view.hubspotAssignees.find((a) => a.connectionId === connection.id) ?? null;
  }
  return {
    bellRole: view.bellRole,
    teams: view.teams,
    hubspot: view.hubspot,
    hubspotComment: view.hubspotComment,
    assignees,
  };
}

/** What Save sends: only assignees of accounts that still exist. */
export function handoffSettingsInput(
  form: HandoffSettingsForm,
  view: Pick<HandoffSettingsView, 'hubspotConnections'>,
): SaveHandoffSettingsInput {
  const known = new Set(view.hubspotConnections.map((c) => c.id));
  return {
    bellRole: form.bellRole,
    teams: form.teams,
    hubspot: form.hubspot,
    hubspotComment: form.hubspotComment,
    hubspotAssignees: Object.entries(form.assignees)
      .filter((entry): entry is [string, HandoffAssignee] => entry[1] !== null)
      .filter(([id]) => known.has(id))
      .map(([, a]) => ({ connectionId: a.connectionId, actorId: a.actorId, name: a.name })),
  };
}
