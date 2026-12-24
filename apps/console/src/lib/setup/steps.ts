// The setup guide's copy and templates (R4, approved onboarding mockup with the owner's changes,
// D-210). Pure, so the page, the Overview card and the unit tests share it. Progress itself comes
// from @weir/core (deriveSetupProgress over real state).

import type { SetupStepKey, SetupStepState } from '@weir/core';
import type { ContractFormValues, FieldRow } from '../contracts/form';

export interface SetupStepCopy {
  key: SetupStepKey;
  title: string;
  /** The one-line "why" under the step title. */
  why: string;
  /** Where the full page for this step lives, relative to the workspace. */
  path: string;
}

export const SETUP_STEPS: readonly SetupStepCopy[] = [
  {
    key: 'provider',
    title: 'Connect a model',
    why: 'Agents think with a model you choose. Add a key for at least one provider; you can add more later.',
    path: '/settings/providers',
  },
  {
    key: 'knowledge',
    title: 'Add knowledge',
    why: 'Give agents your policies, rate cards and FAQs so answers come from your documents, with sources.',
    path: '/knowledge',
  },
  {
    key: 'systems',
    title: 'Connect your systems',
    why: 'Connect an MCP server, such as your PMS, so agents can look things up and act through its tools.',
    path: '/developers/connections',
  },
  {
    key: 'contract',
    title: 'Create a contract',
    why: 'Contracts are the only actions an agent can take. Each one is typed, checked and can require a person to approve it.',
    path: '/contracts',
  },
  {
    key: 'agent',
    title: 'Create your first agent',
    why: 'An agent has a model, instructions, the knowledge it can read and the contracts it can request.',
    path: '/agents',
  },
  {
    key: 'flow',
    title: 'Turn on a flow',
    why: 'A flow is what happens after a contract is requested: checks, approvals, messages and updates to your systems.',
    path: '/flows',
  },
  {
    key: 'try',
    title: 'Try it',
    why: 'Talk to your agent as a guest would and watch the request travel through the gateway, the flow and the ledger.',
    path: '/agents',
  },
  {
    key: 'team',
    title: 'Invite your team',
    why: 'Builders, approvers and viewers each get the right access. Approvers decide what agents may not do alone.',
    path: '/settings/members',
  },
];

export const SETUP_COPY = {
  welcomeEyebrow: 'Welcome to Weir',
  welcomeTitle: "Let's get your first agent working",
  welcomeBody:
    'Eight short steps, two of them optional, take you from a model key to an agent that answers a guest and starts a flow, with every action checked and recorded. It takes about 10 minutes, and you can stop at any point.',
  welcomeFooter:
    'You can reopen setup at any time from the account menu, or from the guide on Overview.',
  guided: {
    badge: 'Recommended',
    title: 'Guided setup',
    body: 'Connect a model, add knowledge, create a contract, an agent and a flow, then try it.',
  },
  sample: {
    badge: '2 minutes',
    title: 'Start with a sample',
    body: 'Load the hospitality kit: sample agents, contracts, flows and knowledge. You only add a model key.',
  },
  custom: {
    badge: 'Custom',
    title: 'Build my own',
    body: 'Start empty and set up each part yourself, with no templates chosen for you.',
  },
  skip: {
    badge: 'Explore',
    title: 'Skip for now',
    body: 'Go straight to the console. The setup guide stays on Overview until you hide it.',
  },
  railTitle: 'Set up Weir',
  exit: 'Exit setup',
  back: 'Back',
  later: 'Do this later',
  continue: 'Continue',
  finish: 'Finish setup',
  optional: 'Optional',
  readOnly: 'Ask an Owner or Admin to do this step. You can see its state here.',
  cardTitle: 'Finish setting up Weir',
  continueSetup: 'Continue setup',
  hideGuide: 'Hide guide',
  hiddenToast: 'Setup guide hidden. Reopen it from the account menu, Setup guide.',
  undo: 'Undo',
  menuEntry: 'Setup guide',
  sampleLoading: 'Loading the hospitality kit…',
  sampleLoaded: 'Hospitality kit loaded. Add a model key to bring the agents to life.',
  embeddingNote:
    'Knowledge search needs OpenAI, Google or Mistral for embeddings. Anthropic is great for agents but has no embedding model; without one, knowledge is searched by keywords.',
} as const;

export const STEP_STATE_LABEL: Record<SetupStepState | 'current', string> = {
  done: 'Done',
  skipped: 'Skipped for now',
  ready: 'Ready',
  current: 'In progress',
};

export function setupStepCopy(key: SetupStepKey): SetupStepCopy {
  const step = SETUP_STEPS.find((s) => s.key === key);
  if (!step) throw new Error(`Unknown setup step ${key}`);
  return step;
}

export function setupStepIndex(key: SetupStepKey): number {
  return SETUP_STEPS.findIndex((s) => s.key === key);
}

/** The step a `?step=` value names, or null for anything else. */
export function parseSetupStep(value: string | string[] | undefined): SetupStepKey | null {
  const raw = Array.isArray(value) ? value[0] : value;
  return SETUP_STEPS.find((s) => s.key === raw)?.key ?? null;
}

/** "Next: connect a model." for the Overview card. */
export function nextStepSentence(done: number, total: number, next: SetupStepKey | null): string {
  const head = `${done} of ${total} done.`;
  return next ? `${head} Next: ${setupStepCopy(next).title.toLowerCase()}.` : head;
}

type TemplateRow = Omit<FieldRow, 'key' | 'options' | 'format' | 'itemType' | 'children'> &
  Partial<Pick<FieldRow, 'options' | 'format'>>;

export interface ContractTemplate {
  id: string;
  name: string;
  title: string;
  description: string;
  risk: ContractFormValues['risk'];
  approvalPolicy: string;
  rows: TemplateRow[];
}

/** Step 4's templates (mockup): early check-in, maintenance fault and refund. */
export const CONTRACT_TEMPLATES: readonly ContractTemplate[] = [
  {
    id: 'checkin',
    name: 'guest.checkin.early_request',
    title: 'Early check-in request',
    description: 'A guest asks to arrive before check-in time.',
    risk: 'medium',
    approvalPolicy: 'Duty manager approves before anything is charged',
    rows: [
      { name: 'bookingRef', type: 'string', required: true, description: 'Booking reference' },
      {
        name: 'requestedTime',
        type: 'string',
        required: true,
        description: 'Requested arrival time',
        format: 'time',
      },
      { name: 'guestNote', type: 'string', required: false, description: 'Note from the guest' },
    ],
  },
  {
    id: 'fault',
    name: 'maintenance.fault.report',
    title: 'Maintenance fault report',
    description: 'Log a fault with room, type and urgency.',
    risk: 'low',
    approvalPolicy: 'None',
    rows: [
      { name: 'room', type: 'string', required: true, description: 'Room or unit' },
      {
        name: 'faultType',
        type: 'enum',
        required: true,
        description: 'What is wrong',
        options: 'plumbing, heating, electrical, appliance, other',
      },
      {
        name: 'urgency',
        type: 'enum',
        required: true,
        description: 'How soon it needs fixing',
        options: 'low, normal, urgent',
      },
    ],
  },
  {
    id: 'refund',
    name: 'booking.refund.request',
    title: 'Refund request',
    description: 'Ask for a refund with amount and reason.',
    risk: 'high',
    approvalPolicy: 'Finance approves every refund',
    rows: [
      { name: 'bookingRef', type: 'string', required: true, description: 'Booking reference' },
      { name: 'amount', type: 'number', required: true, description: 'Amount in pounds' },
      { name: 'reason', type: 'string', required: true, description: 'Why the guest wants it' },
    ],
  },
];

/** A template as contract form values (the contract dialog's `initial`). */
export function contractTemplateValues(
  template: ContractTemplate,
  makeKey: () => string,
): Partial<ContractFormValues> {
  return {
    name: template.name,
    title: template.title,
    description: template.description,
    risk: template.risk,
    approvalPolicy: template.approvalPolicy,
    rows: template.rows.map((row) => ({
      options: '',
      format: 'none',
      itemType: 'any',
      children: [],
      ...row,
      key: makeKey(),
    })),
  };
}

/** Step 5's agent template: a guest-facing agent that may request every contract. */
export const AGENT_TEMPLATE = {
  name: 'Guest Experience',
  purpose:
    'Answer guests using the house policies. When a guest asks for something a contract covers, request it.',
  listensTo: 'guest.message.received',
  budget: '20',
} as const;
