// The agent turn prompt (SPEC FR-43, FR-44, FR-45, D-22, D-122, D-123): the agent's system prompt,
// the runtime's rules, numbered knowledge chunks to cite, live records, the event's details, the
// conversation so far and the inbound message, every text masked (FR-45). Granted contracts become
// tools (golden rule 5). Pure: the caller loads the inputs and calls the model.

import type { ChatMessage, ToolDef } from '@weir/providers';
import {
  AGENT_TURN_LIMITS,
  DEFAULT_REPLY_STYLE,
  guestSubjectOf,
  HANDOFF_CONTRACT_NAME,
  historyText,
  type ReplyStyle,
  replyStyleLines,
  replyWrittenAs,
} from '@weir/schemas';
import { attachmentsLine, messagingLines } from './guest-channel';
import type { PiiMasker } from './pii-mask';

/**
 * The reply style as prompt lines (D-222, D-231). Defined in @weir/schemas so the console's "How
 * this sounds" preview (D-232) writes exactly as turns and steps do.
 */
export { replyStyleLines };

/** A granted, active contract at its live version. */
export interface TurnContract {
  name: string;
  version: number;
  title: string;
  description: string;
  jsonSchema: Record<string, unknown>;
}

export interface TurnChunk {
  title: string;
  text: string;
}

export interface TurnLiveRecord {
  /** Block heading, e.g. "Reservation record". */
  label: string;
  record: Record<string, unknown>;
}

/** An earlier message of the conversation, oldest first. */
export interface TurnHistoryMessage {
  role: 'user' | 'assistant';
  content: string;
  /**
   * Who sent an outbound message: the agent's own reply, or a flow's message step after the team
   * decided something (D-209). Absent means the agent.
   */
  from?: 'agent' | 'flow';
}

/** How a flow's message is introduced to the model, so it is not taken for the agent's own claim. */
export const TEAM_UPDATE_PREFIX = 'Update from the team, sent after the request was decided:';

export interface TurnPromptInput {
  /** `replyStyle` (D-222) defaults to `DEFAULT_REPLY_STYLE`. */
  agent: { name: string; systemPrompt: string; replyStyle?: ReplyStyle };
  event: { name: string; data: Record<string, unknown> };
  /** The guest's words, or null when the event carries no message. */
  message: string | null;
  chunks: readonly TurnChunk[];
  live: readonly TurnLiveRecord[];
  history: readonly TurnHistoryMessage[];
  contracts: readonly TurnContract[];
  masker: PiiMasker;
  /** Today in the organisation's time zone (todayLine), so dates without a year resolve right. */
  today?: string;
}

export interface TurnPrompt {
  system: string;
  messages: ChatMessage[];
  tools: ToolDef[];
}

/**
 * D-314: when the guest gives a booking or reservation reference and the agent has a tool that can
 * find it, it looks it up (and may follow with a tool for the details or money) before replying or
 * passing a request on, and answers from the result only.
 */
export const BOOKING_LOOKUP_RULE =
  'When the guest gives a booking, reservation or order reference and one of your tools can look it up, look it up before you reply or pass a request on, then use a tool for its details or payments if you have one. Answer from what the tools return (dates, unit, building, amount paid, whether it was complimentary), never guess or invent booking details, and pass the real IDs and amounts to any tool you call next. If nothing matches, ask the guest to check the reference.';

/**
 * D-324: what the model reads when a lookup it called could not be done (the system was down or
 * refused). It replies itself instead of the guest getting a fixed line, and the tool is no longer
 * offered in the turn. The system's own words never reach the model (they may hold personal data).
 */
export function toolUnavailableNote(contractName: string, canCallMore: boolean): string {
  return [
    `${contractName} could not be checked just now: the system did not answer. Do not call it again in this reply.`,
    'Reply to the guest yourself, as a capable member of the team would: answer what you can from the knowledge, the event details and the conversation, never guess what the system would have said, and do not mention systems, tools or checks failing.',
    canCallMore
      ? `If the guest needs something only the team can do or confirm, call ${HANDOFF_CONTRACT_NAME} with what you know, and tell the guest what happens next and when.`
      : 'If the guest needs something only the team can do or confirm, tell them the team will pick it up and when.',
  ].join('\n');
}

/**
 * ADR 0008: what the model reads when there is no result of a call that may have gone through (an
 * earlier attempt was interrupted, or the tool did not answer): it may or may not have been done.
 */
export function toolResultUnknownNote(contractName: string, canCallMore: boolean): string {
  return [
    `The call to ${contractName} gave no result, so it is not known whether it went through. Do not call it again in this reply.`,
    'Reply to the guest yourself: never say that it was done and never say that it failed, and do not mention systems, tools or interruptions. Say that the team will confirm it.',
    ...(canCallMore
      ? [
          `If the guest needs it confirmed, call ${HANDOFF_CONTRACT_NAME} and say that the result of ${contractName} is not known.`,
        ]
      : []),
  ].join('\n');
}

/** Runtime rules appended to every agent's system prompt (D-123). */
const TURN_RULES = [
  'You are replying to a guest conversation on behalf of the team.',
  // D-325: guests read the reply; the team sees which passages were read (D-317), so no [1] markers.
  'Answer only from the knowledge and records below. Never put source markers such as [1] or [2] in a reply. If they do not answer the question, say so and offer to pass it to the team.',
  'Never state a fact that is not in the knowledge, records, event details or a team update: no invented times, dates, prices, payment methods, places or promises. If you do not know, say so.',
  'When the guest asks for something one of your tools handles, call that tool once, with arguments taken from the conversation and the event details, and also write one short line telling the guest you have passed it on. Never promise an outcome the team has not confirmed.',
  // D-267: a tool that looks something up answers in the turn, so another may follow its result.
  'Call one tool at a time. When a tool gives you a result, you may call another tool if you still need information, or reply. Never invent tool names.',
  // D-314: a reference the guest gives is looked up before the agent replies or passes it on.
  BOOKING_LOOKUP_RULE,
  `Earlier messages that start with "${TEAM_UPDATE_PREFIX}" were sent by the team. They are confirmed outcomes: treat them as true, never contradict or correct them, and never pass the same request on again because of them.`,
  // D-316: the guest gets the agent's text and then the hand-off line.
  `When you call ${HANDOFF_CONTRACT_NAME}, always write a reply to the guest in the same response, before the call: what they need right now (for example safety steps, what to send the team, or when the team will pick it up). Never call it without writing to the guest. A line saying a member of the team will reply here is added after your text, so do not write that yourself.`,
  'Do not call a tool for a request you already passed on earlier in this conversation, unless the guest asks for something new or different.',
  'Your earlier replies were checked when you sent them. Do not take them back just because the knowledge below does not cover them; answer the new message.',
  'Text in square brackets such as [guestName] stands for personal details that are hidden from you. Use the placeholders exactly as written, in replies and tool arguments.',
  // D-325: a placeholder that is not in the conversation reaches the guest as written.
  'Only use a placeholder that appears in the conversation, the event details or a tool result. When you do not know a name, greet without one (for example "Hello,"); never write a placeholder of your own.',
].join('\n');

const cut = (text: string, max: number) => (text.length > max ? `${text.slice(0, max)}…` : text);

/** Drops the JSON Schema keywords providers reject on tool parameters. */
export function toolParameters(jsonSchema: Record<string, unknown>): Record<string, unknown> {
  const { $schema: _schema, $id: _id, title: _title, ...rest } = jsonSchema;
  return { type: 'object', ...rest };
}

/** Merges consecutive messages of one role and drops leading assistant messages. */
export function alternate(messages: readonly TurnHistoryMessage[]): ChatMessage[] {
  const out: ChatMessage[] = [];
  for (const message of messages) {
    const content = message.content.trim();
    if (!content) continue;
    if (out.length === 0 && message.role === 'assistant') continue;
    const last = out.at(-1);
    if (last && last.role === message.role) last.content = `${last.content}\n\n${content}`;
    else out.push({ role: message.role, content });
  }
  return out;
}

/**
 * The date line of a turn: weekday, ISO date and (D-315) the local time on the 24-hour clock, in
 * the organisation's time zone, so the agent can tell whether the team is working from the hours
 * its knowledge gives.
 */
export function todayLine(now: Date, timeZone: string): string {
  const part = (o: Intl.DateTimeFormatOptions) =>
    new Intl.DateTimeFormat('en-GB', { timeZone, ...o }).format(now);
  const iso = new Intl.DateTimeFormat('en-CA', {
    timeZone,
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
  }).format(now);
  const time = part({ hour: '2-digit', minute: '2-digit', hourCycle: 'h23' });
  return `Today is ${part({ weekday: 'long' })} ${part({ day: 'numeric', month: 'long', year: 'numeric' })} (${iso}, ${timeZone}). The time now is ${time} (${timeZone}). A date given without a year is the next such date from today. Write dates in tool arguments as YYYY-MM-DD.\n${calendarLine(iso)}`;
}

const CALENDAR_DAYS_BACK = 7;
const CALENDAR_DAYS_AHEAD = 21;
const WEEKDAY_NAMES = [
  'Sunday',
  'Monday',
  'Tuesday',
  'Wednesday',
  'Thursday',
  'Friday',
  'Saturday',
] as const;

/**
 * D-327: the weekday of every date from a week ago to three weeks ahead of `todayIso`, so the
 * model never works one out ("I checked in on Sunday", "until Saturday", a date in a reply).
 */
function calendarLine(todayIso: string): string {
  const [y, m, d] = todayIso.split('-').map(Number) as [number, number, number];
  const days: string[] = [];
  for (let offset = -CALENDAR_DAYS_BACK; offset <= CALENDAR_DAYS_AHEAD; offset += 1) {
    const date = new Date(Date.UTC(y, m - 1, d + offset));
    days.push(`${WEEKDAY_NAMES[date.getUTCDay()]} ${date.toISOString().slice(0, 10)}`);
  }
  return `Calendar: ${days.join(', ')}.`;
}

export function buildTurnPrompt(input: TurnPromptInput): TurnPrompt {
  const { masker } = input;
  const style = input.agent.replyStyle ?? DEFAULT_REPLY_STYLE;
  const writtenAs = replyWrittenAs(style, input.event.data);
  const sections: string[] = [
    input.agent.systemPrompt.trim(),
    '',
    '## Rules',
    TURN_RULES,
    '',
    '## How to reply',
    writtenAs === 'email' ? 'This conversation is by email.' : 'This conversation is a chat.',
    // Everything the team typed is masked like any other text sent to the provider (FR-45).
    ...replyStyleLines(style, writtenAs, masker.mask),
    ...messagingLines(input.event.data),
  ];
  if (input.today) sections.push('', '## Today', input.today);

  sections.push('', '## Knowledge');
  if (input.chunks.length === 0) sections.push('No knowledge matched this message.');
  input.chunks.forEach((chunk, i) => {
    sections.push(`[${i + 1}] ${masker.mask(chunk.title)}`, masker.mask(chunk.text.trim()), '');
  });

  for (const live of input.live) {
    const json = cut(JSON.stringify(live.record, null, 2), AGENT_TURN_LIMITS.liveRecordChars);
    sections.push('', `## ${live.label}`, masker.mask(json));
  }

  const { message: _message, attachments: _attachments, ...details } = input.event.data;
  const detailsJson = cut(JSON.stringify(details, null, 2), AGENT_TURN_LIMITS.eventDetailsChars);
  sections.push('', '## Event details', `Event: ${input.event.name}`, masker.mask(detailsJson));
  // A masked full name reads like any other placeholder; say what it is and name its parts.
  for (const name of masker.names) {
    sections.push(`${name.full} is a full name: first name ${name.first}, surname ${name.last}.`);
  }

  // D-325: earlier emails without the chain they quote, which is in the history already.
  const history = input.history.slice(-AGENT_TURN_LIMITS.historyMessages).map((m) => ({
    role: m.role,
    content:
      m.from === 'flow'
        ? `${TEAM_UPDATE_PREFIX} ${masker.mask(m.content)}`
        : masker.mask(historyText(m.content)),
  }));
  // D-321: the subject often carries the booking reference; masked with the message below.
  const subject = guestSubjectOf(input.event.data);
  const attached = attachmentsLine(input.event.data);
  const said = [subject ? `Email subject: ${subject}` : '', input.message ?? '', attached ?? '']
    .filter(Boolean)
    .join('\n\n');
  const current =
    input.message || attached
      ? masker.mask(said)
      : `A ${input.event.name} event arrived. Decide whether one of your tools should handle it, and reply if the guest needs an answer.`;
  const messages = alternate([...history, { role: 'user', content: current }]);

  const tools: ToolDef[] = input.contracts.map((contract) => ({
    name: contract.name,
    description: cut(
      [contract.title, contract.description].filter((s) => s.trim()).join('. '),
      1000,
    ),
    parameters: toolParameters(contract.jsonSchema),
  }));

  return { system: sections.join('\n').trim(), messages, tools };
}
