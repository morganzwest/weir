// Hand-off to people (D-275 to D-278): an agent, a failure, a flow step or a failed run hands a
// conversation (or a run) to the team. The conversation is marked handed off (who, when, why), the
// agents stop replying to it until a person gives it back, the guest gets one fixed line, and the
// workspace's hand-off points fire: the bell (always), Microsoft Teams channels that hear hand-offs
// and, for HubSpot conversations, an assignment and an internal comment in HubSpot.
//
// Shared by the gateway router (agents stop replying, the contract's consumer), the engine (raise,
// deliver, the flow step), core (settings, list, give back) and the console, so all agree on
// names, limits, copy and shapes.

import { z } from 'zod';
import type { CreateContractInput } from './contract';
import { typeIdString } from './event';
import { hubspotActorSchema } from './integrations';
import { HANDOFF_BELL_ROLES, type HandoffBellRole } from './notification';

/** The built-in contract agents call to hand a conversation to a person (D-275). */
export const HANDOFF_CONTRACT_NAME = 'conversation.handoff';

/**
 * The hand-off contract as created in a workspace (agents call it like any granted contract, so
 * golden rule 5 holds). Builders may publish later versions; the consumer reads `reason` and
 * `summary` as text when present.
 */
export const HANDOFF_CONTRACT: CreateContractInput = {
  name: HANDOFF_CONTRACT_NAME,
  title: 'Hand off to a person',
  description:
    'Hand this conversation to a person on the team. Use it when the guest asks for a person, ' +
    'when you cannot help with what they need, or when the request needs a human decision. ' +
    'After this call you stop replying in this conversation until the team gives it back.',
  risk: 'low',
  approvalPolicy: 'None',
  fields: [
    {
      name: 'reason',
      type: 'string',
      required: true,
      description: 'Why a person should take over, in one short sentence.',
    },
    {
      name: 'summary',
      type: 'string',
      required: true,
      description:
        'What the guest needs and what has happened so far, in two or three sentences, so the ' +
        'person can carry on without reading the whole conversation.',
    },
  ],
};

/**
 * D-316: what the guest gets when an agent hands off: its own reply first, when it wrote one (such
 * as safety steps or what to send next), then the fixed line. A hand-off without text gets the line.
 */
export function handoffGuestReply(agentText: string | null | undefined): string {
  const own = agentText?.trim();
  return own ? `${own}\n\n${HANDOFF_COPY.guestLine}` : HANDOFF_COPY.guestLine;
}

/** What raised a hand-off. */
export const HANDOFF_TRIGGERS = ['contract', 'failure', 'flow_step', 'run_failed'] as const;
export type HandoffTrigger = (typeof HANDOFF_TRIGGERS)[number];

export const HANDOFF_TRIGGER_LABELS: Readonly<Record<HandoffTrigger, string>> = {
  contract: 'Asked for a person',
  failure: 'Something went wrong',
  flow_step: 'Hand off step',
  run_failed: 'Run failed',
};

/** Hand-off points that can be switched off (the bell always fires). */
export const HANDOFF_POINTS = ['hubspot', 'teams'] as const;
export type HandoffPoint = (typeof HANDOFF_POINTS)[number];

export const HANDOFF_POINT_LABELS: Readonly<Record<HandoffPoint, string>> = {
  hubspot: 'HubSpot',
  teams: 'Microsoft Teams',
};

export const HANDOFF_STATUSES = ['open', 'returned'] as const;
export type HandoffStatus = (typeof HANDOFF_STATUSES)[number];

// Who hears a hand-off in the bell lives with the notices (notification.ts), which this module's
// imports reach; re-exported here with the rest of the hand-off vocabulary.
export { HANDOFF_BELL_ROLES, type HandoffBellRole, handoffBellRecipients } from './notification';

export const HANDOFF_BELL_ROLE_LABELS: Readonly<Record<HandoffBellRole, string>> = {
  approver: 'Approvers, admins and owners',
  builder: 'Builders, admins and owners',
  admin: 'Admins and owners',
  owner: 'Owners',
};

export const HANDOFF_LIMITS = {
  reasonMax: 500,
  summaryMax: 2000,
  /** Characters of the internal comment posted into HubSpot. */
  commentMax: 3000,
  /** HubSpot accounts with an assignee. */
  assigneesMax: 20,
  /** A hand-off list page. */
  pageSize: 50,
} as const;

/** Fixed copy (British English, sentence case, no em dashes). */
export const HANDOFF_COPY = {
  /** The one line the guest gets when the conversation is handed off. */
  guestLine:
    "I've passed this conversation to a member of our team. They'll reply here as soon as they can.",
  /** A hand-off with no reason (a caller that left it out). */
  noReason: 'No reason given.',
  failureReasons: {
    failed: 'The agent could not reply: the model could not be reached or refused.',
    blocked: 'The agent tried to do something the gateway blocked.',
    overBudget: 'The agent reached its daily budget.',
    toolFailed: 'A tool the agent called failed.',
  },
  runFailed: (flowName: string, error: string) => `${flowName} failed: ${error}`,
  /** Who raised an automatic hand-off when no agent or flow did. */
  weir: 'Weir',
  formerMember: 'A former member',
  notFound: 'Hand-off not found.',
  alreadyReturned: 'This conversation was already given back to the agent.',
  forbidden:
    'Your role does not allow this action. Ask an owner or admin of your organisation for access.',
  /** HubSpot's internal comment. */
  comment: (input: { reason: string; summary: string; by: string; link: string | null }) =>
    [
      `Weir handed this conversation to the team (${input.by}).`,
      `Reason: ${input.reason}`,
      ...(input.summary ? [`Summary: ${input.summary}`] : []),
      ...(input.link ? [`Open in Weir: ${input.link}`] : []),
    ].join('\n'),
  /** Ledger summaries (D-95: names of agents and flows only, never a person or the reason). */
  ledger: {
    raised: (by: string, conversation: boolean) =>
      conversation ? `${by} handed a conversation to the team` : `${by} handed a run to the team`,
    returned: 'A conversation was given back to the agent',
    returnedRun: 'A hand-off was closed',
    settings: 'Hand-off settings changed',
  },
  delivery: {
    noConnection:
      'The HubSpot account of this conversation is no longer connected, so nothing was posted.',
    paused: 'The HubSpot connection is paused, so nothing was posted.',
    nothingToDo: 'No assignee or comment is set for this HubSpot account.',
    tokenRefused: 'HubSpot refused the token. Paste a new one in Settings > Integrations.',
    tokenUnreadable:
      "The HubSpot token can't be opened. Paste it again in Settings > Integrations.",
    scopeMissing: (scope: string) =>
      `The private app is missing the ${scope} scope, so the thread was not assigned or commented on.`,
    refused: 'HubSpot refused the request.',
    threadGone: 'The HubSpot thread no longer exists.',
    unavailable: 'HubSpot did not answer. Weir will try again.',
    gaveUp: 'HubSpot did not answer after several tries.',
    guestByAgent: "The agent's reply told the guest.",
    guestFailed: 'The line to the guest could not be sent.',
    guestPaused: 'The line to the guest was not sent.',
    /** ADR 0006 section 6: it was still to be sent in a backup that was restored. */
    restored: 'Cancelled after a restore, so nothing more was sent.',
  },
  settings: {
    saved: 'Hand-off settings saved',
    contractCreated:
      'The conversation.handoff contract was added. Grant it on an agent’s Access tab.',
    contractExists: 'The conversation.handoff contract already exists in this workspace.',
    assigneeUnknown: 'Choose a HubSpot user of a connected account.',
  },
  giveBack: {
    action: 'Give back to agent',
    closeAction: 'Close hand-off',
    confirmTitle: 'Give this conversation back to the agent?',
    confirmBody:
      'Agents will answer the guest’s next message again. Do this once the team has finished with it.',
    closeTitle: 'Close this hand-off?',
    closeBody: 'It moves to Given back. Nothing else changes.',
    done: 'Conversation given back to the agent',
    closed: 'Hand-off closed',
  },
} as const;

/** Workspace hand-off settings as saved from the console (Owner and Admin). */
export const handoffAssigneeSchema = z.strictObject({
  connectionId: typeIdString('hsc'),
  actorId: hubspotActorSchema,
  name: z.string().trim().min(1).max(200),
});
export type HandoffAssignee = z.infer<typeof handoffAssigneeSchema>;

export const saveHandoffSettingsSchema = z.strictObject({
  bellRole: z.enum(HANDOFF_BELL_ROLES),
  teams: z.boolean(),
  hubspot: z.boolean(),
  hubspotComment: z.boolean(),
  hubspotAssignees: z
    .array(handoffAssigneeSchema)
    .max(HANDOFF_LIMITS.assigneesMax)
    .refine(
      (list) => new Set(list.map((a) => a.connectionId)).size === list.length,
      'Choose one assignee per HubSpot account.',
    ),
});
export type SaveHandoffSettingsInput = z.input<typeof saveHandoffSettingsSchema>;
export type HandoffSettings = z.output<typeof saveHandoffSettingsSchema>;

export const DEFAULT_HANDOFF_SETTINGS: Readonly<HandoffSettings> = Object.freeze({
  bellRole: 'approver',
  teams: true,
  hubspot: true,
  hubspotComment: true,
  hubspotAssignees: [],
});

/** Stored settings read leniently: anything unreadable reads as the default (never fails a run). */
export function readHandoffSettings(
  row: Record<string, unknown> | null | undefined,
): HandoffSettings {
  if (!row) return { ...DEFAULT_HANDOFF_SETTINGS, hubspotAssignees: [] };
  const parsed = saveHandoffSettingsSchema.safeParse({
    bellRole: row.bellRole,
    teams: row.teams,
    hubspot: row.hubspot,
    hubspotComment: row.hubspotComment,
    hubspotAssignees: row.hubspotAssignees,
  });
  return parsed.success ? parsed.data : { ...DEFAULT_HANDOFF_SETTINGS, hubspotAssignees: [] };
}

/** The points a hand-off uses: the workspace's, narrowed by a flow step's choice. */
export function effectiveHandoffPoints(
  settings: Pick<HandoffSettings, 'teams' | 'hubspot'>,
  requested?: readonly HandoffPoint[],
): HandoffPoint[] {
  return HANDOFF_POINTS.filter(
    (point) => settings[point] && (requested === undefined || requested.includes(point)),
  );
}

/** Clips text to `max` characters with an ellipsis, whitespace collapsed. */
export function clipHandoffText(value: unknown, max: number): string {
  const text = typeof value === 'string' ? value.replace(/\s+/g, ' ').trim() : '';
  if (text.length <= max) return text;
  return `${text.slice(0, max - 1).trimEnd()}…`;
}

/** The query parameter that opens one hand-off on the Hand-offs page. */
export const HANDOFF_SHEET_PARAM = 'handoff';

// ---------------------------------------------------------------------------------------------
// Jobs

/** What one `handoff.deliver` job does: the guest's line or the HubSpot assignment and comment. */
export const HANDOFF_DELIVERY_PARTS = ['guest', 'hubspot'] as const;
export type HandoffDeliveryPart = (typeof HANDOFF_DELIVERY_PARTS)[number];

/** `handoff.deliver` (D-276): enqueued in the transaction that raised the hand-off. */
export const handoffDeliverJobSchema = z.strictObject({
  orgId: typeIdString('org'),
  workspaceId: typeIdString('ws'),
  handoffId: typeIdString('hof'),
  part: z.enum(HANDOFF_DELIVERY_PARTS),
});
export type HandoffDeliverJob = z.infer<typeof handoffDeliverJobSchema>;

// ---------------------------------------------------------------------------------------------
// Views

export const HANDOFF_DELIVERY_STATES = ['pending', 'sent', 'skipped', 'failed'] as const;
export type HandoffDeliveryState = (typeof HANDOFF_DELIVERY_STATES)[number];

/** How one delivery went, as stored on the hand-off (fixed copy only, never a third party's words). */
export interface HandoffDelivery {
  state: HandoffDeliveryState;
  at: string | null;
  detail: string | null;
  /** HubSpot: the steps already done (`assigned`, `commented`), so a retry does not repeat them. */
  done?: string[];
}

export const handoffDeliverySchema = z.object({
  state: z.enum(HANDOFF_DELIVERY_STATES),
  at: z.string().nullable(),
  detail: z.string().max(300).nullable(),
  done: z.array(z.string().max(20)).max(5).optional(),
});

/** The stored delivery record read leniently: anything unreadable is left out. */
export function readHandoffDeliveries(
  value: unknown,
): Partial<Record<HandoffDeliveryPart, HandoffDelivery>> {
  const out: Partial<Record<HandoffDeliveryPart, HandoffDelivery>> = {};
  if (!value || typeof value !== 'object' || Array.isArray(value)) return out;
  for (const part of HANDOFF_DELIVERY_PARTS) {
    const parsed = handoffDeliverySchema.safeParse((value as Record<string, unknown>)[part]);
    if (parsed.success) {
      const { done, ...rest } = parsed.data;
      out[part] = done ? { ...rest, done } : rest;
    }
  }
  return out;
}

export interface HandoffActorView {
  kind: string;
  id: string;
  label: string;
}

export interface HandoffView {
  id: string;
  status: HandoffStatus;
  trigger: HandoffTrigger;
  /** Who handed it off: the agent, the flow or Weir. */
  by: HandoffActorView;
  reason: string;
  summary: string;
  conversationId: string | null;
  channel: 'webchat' | 'hubspot' | null;
  correlationId: string | null;
  eventId: string | null;
  runId: string | null;
  agentId: string | null;
  points: HandoffPoint[];
  deliveries: Partial<Record<HandoffDeliveryPart, HandoffDelivery>>;
  createdAt: string;
  returnedAt: string | null;
  /** The member's name who gave it back, or null. */
  returnedBy: string | null;
}

export interface HandoffSettingsView extends HandoffSettings {
  /** True once the conversation.handoff contract exists in the workspace. */
  contractId: string | null;
  /** Teams channels that hear hand-offs (names), for the Teams point's summary. */
  teamsChannels: string[];
  /** HubSpot accounts of the workspace, for the assignee choice. */
  hubspotConnections: { id: string; name: string; portalId: string }[];
}

export const giveBackHandoffSchema = z.strictObject({
  id: typeIdString('hof'),
});

export const listHandoffsSchema = z.strictObject({
  status: z.enum(HANDOFF_STATUSES).optional(),
});
export type ListHandoffsInput = z.input<typeof listHandoffsSchema>;
