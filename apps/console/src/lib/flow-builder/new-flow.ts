// The "New flow" dialog's form, starting drafts and preview (prototype build-pages §2.1, FR-60,
// D-152, D-154): what starts it (contract call, event, webhook, schedule or another flow, D-245), then Blank, "Agent
// decides, then acts", "Human in the loop", "Request and wait" or "Notify someone". Pure, so the
// dialog and the unit tests share it; the service validates the draft again.

import {
  blankFlowDraft,
  edgeIdFor,
  FLOW_STORAGE_COPY,
  FLOW_STORAGE_LIMITS,
  type FlowDraft,
  type FlowDraftNode,
  type TriggerKind,
} from '@weir/schemas';
import { type BuilderContext, nodeTypes } from './registry';
import {
  DEFAULT_SCHEDULE,
  type ScheduleForm,
  type SchedulePreset,
  scheduleCron,
  scheduleError,
  scheduleWording,
} from './schedule';

export const NEW_FLOW_TEMPLATES = ['blank', 'agent', 'human', 'request', 'notify'] as const;
export type NewFlowTemplate = (typeof NEW_FLOW_TEMPLATES)[number];

/** Trigger cards in display order. */
export const NEW_FLOW_TRIGGERS: readonly TriggerKind[] = [
  'contract',
  'event',
  'webhook',
  'schedule',
  'flow',
];

/** The step types each template adds after the trigger, in order (the card's colour strip). */
export const TEMPLATE_STEPS: Readonly<Record<NewFlowTemplate, readonly string[]>> = {
  blank: [],
  agent: ['agent', 'condition', 'http', 'emit'],
  human: ['agent', 'approval', 'http', 'message'],
  request: ['http', 'wait', 'message'],
  notify: ['message'],
};

export const NEW_FLOW_COPY = {
  title: 'New flow',
  description:
    'Choose what starts it and a starting shape. You can change everything on the canvas afterwards.',
  triggerHeading: 'What starts it?',
  templateHeading: 'Start from',
  triggers: {
    contract: {
      title: 'Contract call',
      body: 'An agent or the API asks for something by name',
    },
    event: { title: 'Event', body: 'Something happened in a connected system' },
    webhook: { title: 'Webhook', body: 'An outside system posts to your endpoint' },
    schedule: { title: 'Schedule', body: 'On a timetable, in your time zone' },
    flow: { title: 'Another flow', body: 'A Run flow or For each step of another flow' },
  } satisfies Record<TriggerKind, { title: string; body: string }>,
  templates: {
    blank: { title: 'Blank', body: 'Just the trigger' },
    agent: { title: 'Agent decides, then acts', body: 'Agent, branch, action' },
    human: { title: 'Human in the loop', body: 'Agent recommends, a person approves' },
    request: { title: 'Request and wait', body: 'Ask another system, wait for its reply' },
    notify: { title: 'Notify someone', body: 'Send a message when it happens' },
  } satisfies Record<NewFlowTemplate, { title: string; body: string }>,
  nameHint: '· suggested from the trigger',
  descriptionHint: 'What this flow is for, shown in the flows list',
  eventPlaceholder: 'guest.checkout.late_request',
  recentEvents: 'Seen in this workspace in the last 7 days',
  noRecentEvents: 'No events in this workspace in the last 7 days.',
  contractSearch: 'Search contracts',
  noContracts: 'No contracts yet.',
  noContractsLink: 'Create one in Contracts first.',
  noContractMatch: 'No contracts match your search.',
  hasFlow: 'Already has a flow',
  noFlow: 'No flow yet',
  duplicateWarning: 'This contract already starts a flow. Both will run on every call.',
  openExisting: 'Open the existing flow',
  noWebhooks: 'No webhook endpoints yet.',
  createWebhook: 'Create a webhook endpoint in Developers',
  hmac: 'HMAC verified',
  calledNote:
    'Only Run flow and For each steps of other flows start it. Add the inputs it takes on its trigger step.',
  draftNote: 'Starts as a draft. Nothing runs until you publish.',
  submit: 'Create and open',
  nameShort: FLOW_STORAGE_COPY.nameShort,
  noContract: 'Choose a contract.',
  noWebhook: 'Choose a webhook endpoint.',
  badEvent: 'Event names are lower case and dot separated, e.g. guest.checkout.late_request',
  created: 'Draft created',
  createdBody: 'Add steps from the palette, then publish.',
} as const;

const EVENT_NAME = /^[a-z0-9_]+(\.[a-z0-9_]+)+$/;

export interface NewFlowContractOption {
  id: string;
  name: string;
  title: string;
  description: string;
  version: number;
  risk: 'low' | 'medium' | 'high';
  /** The active flow it already starts, if any. */
  flowId: string | null;
}

interface NewFlowWebhookOption {
  id: string;
  name: string;
  eventName: string;
  receivedToday: number;
}

export interface NewFlowForm {
  name: string;
  /** True once the person typed a name: it stops following the trigger. */
  nameEdited: boolean;
  description: string;
  kind: TriggerKind;
  eventName: string;
  contract: NewFlowContractOption | null;
  webhook: NewFlowWebhookOption | null;
  schedule: ScheduleForm;
  template: NewFlowTemplate;
}

export type NewFlowErrors = Partial<
  Record<'name' | 'description' | 'eventName' | 'contract' | 'webhook' | 'cron', string>
>;

export function emptyNewFlowForm(hasContracts: boolean): NewFlowForm {
  return {
    name: '',
    nameEdited: false,
    description: '',
    kind: hasContracts ? 'contract' : 'event',
    eventName: '',
    contract: null,
    webhook: null,
    schedule: { ...DEFAULT_SCHEDULE },
    template: 'blank',
  };
}

/** `guest.checkin.early_request` as "Guest checkin early request". */
function humaniseName(name: string): string {
  const words = name
    .replace(/[._-]+/g, ' ')
    .replace(/([a-z])([A-Z])/g, '$1 $2')
    .trim()
    .toLowerCase();
  return words ? `${words[0]?.toUpperCase()}${words.slice(1)}` : '';
}

const SCHEDULE_NAMES: Readonly<Record<SchedulePreset, string>> = {
  hourly: 'Hourly digest',
  daily: 'Daily digest',
  weekdays: 'Weekday digest',
  weekly: 'Weekly digest',
  custom: 'Scheduled digest',
};

/** The name the dialog suggests for the chosen trigger ('' when there is nothing to go on). */
export function suggestFlowName(
  form: Pick<NewFlowForm, 'kind' | 'eventName' | 'contract' | 'webhook' | 'schedule'>,
): string {
  const clip = (s: string) => s.slice(0, FLOW_STORAGE_LIMITS.nameMax);
  switch (form.kind) {
    case 'contract':
      return form.contract
        ? clip(form.contract.title.trim() || humaniseName(form.contract.name))
        : '';
    case 'event':
      return EVENT_NAME.test(form.eventName.trim())
        ? clip(humaniseName(form.eventName.trim()))
        : '';
    case 'webhook':
      return form.webhook ? clip(humaniseName(form.webhook.eventName)) : '';
    case 'schedule':
      return SCHEDULE_NAMES[form.schedule.preset];
    case 'flow':
      return '';
  }
}

/** Applies a patch and keeps the suggested name in step until the person edits it. */
export function withSuggestedName(form: NewFlowForm): NewFlowForm {
  if (form.nameEdited) return form;
  return { ...form, name: suggestFlowName(form) };
}

/** Field errors of the form, empty when it can be created. */
export function newFlowErrors(form: NewFlowForm): NewFlowErrors {
  const errors: NewFlowErrors = {};
  if (form.name.trim().length < FLOW_STORAGE_LIMITS.nameMin) errors.name = NEW_FLOW_COPY.nameShort;
  if (form.description.trim().length > FLOW_STORAGE_LIMITS.descriptionMax)
    errors.description = FLOW_STORAGE_COPY.descriptionLong;
  if (form.kind === 'event' && !EVENT_NAME.test(form.eventName.trim()))
    errors.eventName = NEW_FLOW_COPY.badEvent;
  if (form.kind === 'contract' && !form.contract) errors.contract = NEW_FLOW_COPY.noContract;
  if (form.kind === 'webhook' && !form.webhook) errors.webhook = NEW_FLOW_COPY.noWebhook;
  if (form.kind === 'schedule') {
    const problem = scheduleError(form.schedule);
    if (problem) errors.cron = problem;
  }
  return errors;
}

/** `schedule.` plus the name as a slug with underscores (build-pages §2.1). */
export function scheduleEventName(name: string): string {
  const slug = name
    .toLowerCase()
    .normalize('NFKD')
    .replace(/[^a-z0-9]+/g, '_')
    .replace(/^_+|_+$/g, '');
  return `schedule.${slug || 'flow'}`.slice(0, 200);
}

/** `flow.` plus the name as a slug: the name of a "Called by a flow" trigger's call events (D-245). */
function calledEventName(name: string): string {
  return scheduleEventName(name).replace(/^schedule\./, 'flow.');
}

/** The flow trigger the form describes. */
function newFlowTrigger(form: NewFlowForm): FlowDraft['trigger'] {
  switch (form.kind) {
    case 'contract':
      return {
        kind: 'contract',
        name: form.contract?.name ?? '',
        contractId: form.contract?.id ?? '',
      };
    case 'schedule':
      return {
        kind: 'schedule',
        name: scheduleEventName(form.name),
        cron: scheduleCron(form.schedule),
      };
    case 'webhook':
      return { kind: 'webhook', name: form.webhook?.eventName ?? '' };
    case 'event':
      return { kind: 'event', name: form.eventName.trim() };
    case 'flow':
      return { kind: 'flow', name: calledEventName(form.name) };
  }
}

/** A sibling event name of the trigger (`guest.checkin.early_request` → `guest.checkin.{leaf}`). */
function siblingEvent(triggerName: string, leaf: string): string {
  const parts = triggerName.split('.').filter(Boolean);
  const prefix = parts.length > 1 ? parts.slice(0, -1).join('.') : parts[0] || 'flow';
  const name = `${prefix}.${leaf}`;
  return name === triggerName ? `${prefix}.${leaf}_done` : name;
}

const ROW = 140;

/** The starting draft for a valid form. `agentId` is the workspace's first agent, if any. */
export function newFlowDraft(form: NewFlowForm, agentId: string | null): FlowDraft {
  const trigger = newFlowTrigger(form);
  const draft = blankFlowDraft(trigger);
  const types = TEMPLATE_STEPS[form.template];
  if (types.length === 0) return draft;

  const nodes: FlowDraftNode[] = [...draft.nodes];
  const edges: FlowDraft['edges'] = [...draft.edges];
  const context = (): BuilderContext => ({
    draft: { ...draft, nodes },
    agents: agentId ? [{ id: agentId, name: '' }] : [],
  });
  const defaults = (type: string) => nodeTypes.resolve(type).defaultCfg(context());

  /** Overrides of the registry defaults, per step type, for this template. */
  const overrides: Record<string, { name: string; cfg: Record<string, unknown> }> = {
    agent: {
      name: form.template === 'human' ? 'Recommend what to do' : 'Decide what to do',
      cfg: {
        instruction:
          form.template === 'human'
            ? 'Read the request and recommend: proceed or decline.'
            : 'Read the request and decide: proceed or escalate.',
        decisions: form.template === 'human' ? ['proceed', 'decline'] : ['proceed', 'escalate'],
      },
    },
    condition: { name: 'Proceed?', cfg: { value: 'proceed' } },
    approval: {
      name: 'Manager approval',
      cfg: { title: 'Review the agent’s recommendation' },
    },
    http: {
      name: form.template === 'request' ? 'Send the request' : 'Carry it out',
      cfg: {},
    },
    wait: {
      name: 'Wait for the reply',
      cfg: { event: siblingEvent(trigger.name, 'replied'), match: 'correlationId', timeout: '30m' },
    },
    emit: { name: 'Tell other flows', cfg: { event: siblingEvent(trigger.name, 'handled') } },
    message: { name: 'Send a message', cfg: {} },
  };

  let previous = 'n1';
  types.forEach((type, i) => {
    const id = `n${i + 2}`;
    const override = overrides[type] ?? { name: nodeTypes.resolve(type).label, cfg: {} };
    nodes.push({
      id,
      type: type as FlowDraftNode['type'],
      name: override.name,
      x: 400,
      y: 40 + ROW * (i + 1),
      cfg: { ...defaults(type), ...override.cfg },
    });
    const fromType = nodes.find((n) => n.id === previous)?.type;
    const port = fromType === 'condition' ? 'true' : fromType === 'approval' ? 'approved' : 'out';
    edges.push({ id: edgeIdFor(previous, id, port), from: previous, to: id, port: port as never });
    previous = id;
  });
  return { ...draft, nodes, edges };
}

/** The trigger's label in the preview: what actually starts it. */
function triggerPreviewLabel(form: NewFlowForm): string {
  switch (form.kind) {
    case 'contract':
      return form.contract?.name ?? 'Choose a contract';
    case 'event':
      return form.eventName.trim() || 'Type an event name';
    case 'webhook':
      return form.webhook ? `${form.webhook.name} · ${form.webhook.eventName}` : 'Choose a webhook';
    case 'schedule': {
      const wording = scheduleWording(form.schedule);
      return `${wording[0]?.toUpperCase()}${wording.slice(1)}`;
    }
    case 'flow':
      return 'Called by a flow';
  }
}

export interface PreviewStep {
  type: string;
  label: string;
}

/** The steps the dialog will create, trigger first. */
export function previewSteps(form: NewFlowForm): PreviewStep[] {
  return [
    { type: 'trigger', label: triggerPreviewLabel(form) },
    ...TEMPLATE_STEPS[form.template].map((type) => ({
      type,
      label: nodeTypes.resolve(type).label,
    })),
  ];
}

/** The plain sentence under the preview ('' until the trigger is chosen). */
export function previewSummary(form: NewFlowForm, timeZone: string): string {
  switch (form.kind) {
    case 'contract':
      return form.contract ? `Runs when an agent or the API calls ${form.contract.name}.` : '';
    case 'event':
      return EVENT_NAME.test(form.eventName.trim())
        ? `Runs each time ${form.eventName.trim()} is accepted by the gateway.`
        : '';
    case 'webhook':
      return form.webhook
        ? `Runs when ${form.webhook.name} posts a signed ${form.webhook.eventName} event.`
        : '';
    case 'schedule':
      if (scheduleError(form.schedule)) return '';
      return form.schedule.preset === 'hourly' || form.schedule.preset === 'custom'
        ? `Runs ${scheduleWording(form.schedule)}, ${timeZone} time.`
        : `Runs ${scheduleWording(form.schedule)} ${timeZone}.`;
    case 'flow':
      return 'Runs when a Run flow or For each step of another flow starts it.';
  }
}
