// The agent step prompt (SPEC FR-44, FR-45, D-22, D-122, D-123, D-125): the same runtime as a turn
// (the agent's system prompt, numbered knowledge to cite, live records, the event's details, all
// masked), plus what the flow has done so far (earlier step outputs) and the step's task: its
// instruction and the decisions it may take, answered as JSON. No tools: an agent step decides,
// and the flow acts on the decision. Pure: the caller loads the inputs and calls the model.

import type { ChatMessage } from '@weir/providers';
import {
  AGENT_TURN_LIMITS,
  DEFAULT_REPLY_STYLE,
  GUEST_MESSAGE_EVENT,
  guestAttachmentsOf,
  type ReplyStyle,
  replyWrittenAs,
} from '@weir/schemas';
import { messagingLines } from './guest-channel';
import type { PiiMasker } from './pii-mask';
import { replyStyleLines, type TurnChunk, type TurnLiveRecord } from './prompt';

/** Characters of the earlier steps block (outputs as JSON, newest steps kept). */
export const STEP_PROMPT_LIMITS = { stepsChars: 12_000 } as const;

/** Runtime rules appended to the agent's system prompt in a flow step (D-125). */
export const STEP_RULES = [
  'You are one step of an automated workflow. Your answer is read by the workflow, not by a guest.',
  'Decide using only the knowledge, records, event details and earlier step results below. Cite knowledge as [1], [2] and so on in the reason.',
  'Answer with one JSON object and nothing else: "decision" must be exactly one of the allowed decisions, "reason" one or two sentences, and "text" only when the task asks for wording.',
  'Text in square brackets such as [guestName] stands for personal details that are hidden from you. Use the placeholders exactly as written.',
  'When you write text for a person, state only facts found in the knowledge, records, event details and earlier step results below. Never add times, dates, amounts, payment methods, next steps or promises that are not there; leave them out instead.',
].join('\n');

export interface StepPromptInput {
  /** `replyStyle` (D-222, with the step's changes applied) defaults to `DEFAULT_REPLY_STYLE`. */
  agent: { name: string; systemPrompt: string; replyStyle?: ReplyStyle };
  flowName: string;
  step: {
    name: string;
    instruction: string;
    decisions: readonly string[];
    /** Extra output fields from the node's output schema (names only). */
    extraFields: readonly string[];
  };
  event: { name: string; data: Record<string, unknown> };
  /** Outputs of completed steps by step name, in run order. */
  steps: Readonly<Record<string, unknown>>;
  chunks: readonly TurnChunk[];
  live: readonly TurnLiveRecord[];
  masker: PiiMasker;
  /** Today in the organisation's time zone (todayLine), so dates without a year resolve right. */
  today?: string;
}

export interface StepPrompt {
  system: string;
  messages: ChatMessage[];
}

const cut = (text: string, max: number) => (text.length > max ? `${text.slice(0, max)}…` : text);

/** The earlier steps as JSON, dropping the oldest when the block would be too long. */
function earlierSteps(steps: Readonly<Record<string, unknown>>): string | null {
  const entries = Object.entries(steps);
  if (entries.length === 0) return null;
  for (let start = 0; start < entries.length; start++) {
    const json = JSON.stringify(Object.fromEntries(entries.slice(start)), null, 2);
    if (json.length <= STEP_PROMPT_LIMITS.stepsChars) return json;
  }
  const last = entries.at(-1);
  return last
    ? cut(JSON.stringify({ [last[0]]: last[1] }, null, 2), STEP_PROMPT_LIMITS.stepsChars)
    : null;
}

/**
 * The event data the model reads. A guest message's attachments are named by name and type only
 * (D-239): HubSpot's file IDs and links (which may carry an access token) stay out of the prompt.
 */
function promptEventData(event: StepPromptInput['event']): Record<string, unknown> {
  if (event.name !== GUEST_MESSAGE_EVENT || !('attachments' in event.data)) return event.data;
  const { attachments: _attachments, ...rest } = event.data;
  const files = guestAttachmentsOf(event.data);
  return files.length > 0 ? { ...rest, attachments: files } : rest;
}

export function buildStepPrompt(input: StepPromptInput): StepPrompt {
  const { masker } = input;
  const style = input.agent.replyStyle ?? DEFAULT_REPLY_STYLE;
  const sections: string[] = [
    input.agent.systemPrompt.trim(),
    '',
    '## Rules',
    STEP_RULES,
    '',
    '## How to write text',
    'When the task asks you to write text for a guest, write it like this:',
    ...replyStyleLines(style, replyWrittenAs(style, input.event.data), masker.mask),
    // D-240: SMS and WhatsApp conversations get plain, short text.
    ...messagingLines(input.event.data),
  ];
  if (input.today) sections.push('', '## Today', input.today);

  sections.push('', '## Knowledge');
  if (input.chunks.length === 0) sections.push('No knowledge matched this task.');
  input.chunks.forEach((chunk, i) => {
    sections.push(`[${i + 1}] ${masker.mask(chunk.title)}`, masker.mask(chunk.text.trim()), '');
  });

  for (const live of input.live) {
    const json = cut(JSON.stringify(live.record, null, 2), AGENT_TURN_LIMITS.liveRecordChars);
    sections.push('', `## ${live.label}`, masker.mask(json));
  }

  const details = cut(
    JSON.stringify(promptEventData(input.event), null, 2),
    AGENT_TURN_LIMITS.eventDetailsChars,
  );
  sections.push('', '## Event details', `Event: ${input.event.name}`, masker.mask(details));

  const steps = earlierSteps(input.steps);
  sections.push('', '## Earlier steps', steps ? masker.mask(steps) : 'This is the first step.');

  const { step } = input;
  const task = [
    `Workflow: ${input.flowName}`,
    `Step: ${step.name}`,
    '',
    '## Task',
    masker.mask(step.instruction.trim()),
    '',
    `Allowed decisions: ${step.decisions.join(', ')}`,
    step.extraFields.length > 0
      ? `Also include these fields: ${step.extraFields.join(', ')}`
      : null,
    'Answer with the JSON object only.',
  ].filter((line): line is string => line !== null);

  return {
    system: sections.join('\n').trim(),
    messages: [{ role: 'user', content: task.join('\n') }],
  };
}
