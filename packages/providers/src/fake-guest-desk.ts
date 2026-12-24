// The guest desk fake model (D-124): what the fake adapters answer, with WEIR_MODEL_PROVIDERS=fake
// (never in production), when a test gives them no script. It plays the prototype's simulated
// Guest Experience agent (prototype-notes agents-pages §3, sim-engine) so the Playground journeys
// run end to end offline: it reads the intent from the guest's words by keyword, calls the matching
// offered contract with arguments taken from the contract's schema, the event details and the
// message, and writes the prototype's canned reply. General questions are answered from the top
// knowledge chunk. It sees only what a real model sees (the masked prompt), so names come back as
// placeholders that the runtime unmasks. Deterministic and pure.

import type { CompletionRequest, CompletionResult, ToolDef } from './adapter';
import { fakeStructuredAnswer } from './fake';

type Intent = 'early' | 'issue' | 'refund' | 'amend' | 'general';

/** The prototype's contract for each intent (agents-pages §3). */
const CONTRACT_FOR: Readonly<Record<Exclude<Intent, 'general'>, string>> = {
  early: 'guest.checkin.early_request',
  issue: 'guest.issue.report',
  refund: 'billing.refund.request',
  amend: 'booking.amend',
};

/** The prototype's replies when the call goes out; `{first}` is the guest's first name. */
const REPLY_FOR: Readonly<Record<Exclude<Intent, 'general'>, string>> = {
  early:
    "Thanks {first}! I've asked our operations team about checking in at {time}. I'll message you here as soon as it's confirmed.",
  issue:
    "I'm sorry about that, {first}. I've reported it to maintenance and will update you with a time shortly.",
  refund:
    "I'm sorry to hear that, {first}. I've passed your refund request to our Finance team, who review every refund. I'll let you know their decision here.",
  amend: "I've asked our reservations team to change your booking, {first}.",
};

const GENERAL_FALLBACK = 'Let me check that with the team.';

/** Keywords per intent, checked in this order (a refund mentioning a check-in is a refund). */
const INTENT_PATTERNS: readonly (readonly [Intent, RegExp])[] = [
  ['refund', /\brefund|money back|reimburs/i],
  ['amend', /\bextend|extra nights?|another night|change (?:my|our) (?:booking|dates)|amend/i],
  [
    'issue',
    /not working|isn'?t working|doesn'?t work|broken|leak|no hot water|heating|freezing|fault|virker ikke|radiator/i,
  ],
  ['early', /\bearly\b|check(?:ing)?[\s-]?in\b/i],
];

export function guestDeskIntent(message: string): Intent {
  for (const [intent, pattern] of INTENT_PATTERNS) if (pattern.test(message)) return intent;
  return 'general';
}

/** `12:30`, `12.30`, `9am`, `3 pm` → `HH:MM`, or null. */
export function requestedTime(message: string): string | null {
  const clock = /\b([01]?\d|2[0-3])[:.]([0-5]\d)\b/.exec(message);
  if (clock) return `${(clock[1] ?? '').padStart(2, '0')}:${clock[2]}`;
  const meridiem = /\b(1[0-2]|0?[1-9])\s*(am|pm)\b/i.exec(message);
  if (meridiem) {
    let hour = Number(meridiem[1]) % 12;
    if ((meridiem[2] ?? '').toLowerCase() === 'pm') hour += 12;
    return `${String(hour).padStart(2, '0')}:00`;
  }
  return null;
}

const CATEGORY_WORDS: readonly (readonly [string, RegExp])[] = [
  ['heating', /heat|radiator|freezing|cold|boiler/i],
  ['plumbing', /leak|water|shower|toilet|sink|drain|tap/i],
  ['electrical', /power|electric|light|socket|fuse/i],
  ['wifi', /wi-?fi|internet|network/i],
  ['appliance', /oven|fridge|washing|dishwasher|kettle|microwave|appliance/i],
];

/** Knowledge chunks of the prompt: `[n] title` then the text (prompt.ts layout). */
function knowledge(system: string): { title: string; text: string }[] {
  const start = system.indexOf('## Knowledge');
  if (start < 0) return [];
  const end = system.indexOf('\n## ', start + 1);
  const lines = system
    .slice(start, end < 0 ? undefined : end)
    .split('\n')
    .slice(1);
  const chunks: { title: string; text: string }[] = [];
  for (const line of lines) {
    const head = /^\[(\d+)\] (.*)$/.exec(line);
    if (head) chunks.push({ title: head[2] ?? '', text: '' });
    else if (line.trim() && chunks.length > 0) {
      const last = chunks[chunks.length - 1];
      if (last) last.text = last.text ? `${last.text} ${line.trim()}` : line.trim();
    }
  }
  return chunks;
}

/** The event data of the prompt's "Event details" block (up to the next section), or `{}`. */
function eventDetails(system: string): Record<string, unknown> {
  const start = system.indexOf('## Event details');
  if (start < 0) return {};
  const next = system.indexOf('\n## ', start + 1);
  const block = system.slice(start, next < 0 ? undefined : next);
  const open = block.indexOf('{');
  const close = block.lastIndexOf('}');
  if (open < 0 || close < open) return {};
  try {
    const parsed: unknown = JSON.parse(block.slice(open, close + 1));
    return parsed && typeof parsed === 'object' && !Array.isArray(parsed)
      ? (parsed as Record<string, unknown>)
      : {};
  } catch {
    return {};
  }
}

/** `[guestName.first]` when the name is masked, else the first word of the name, else "there". */
function firstName(details: Record<string, unknown>): string {
  const name = typeof details.guestName === 'string' ? details.guestName.trim() : '';
  if (/^\[[^\]]+\]$/.test(name)) return `[${name.slice(1, -1)}.first]`;
  return name.split(/\s+/)[0] || 'there';
}

interface PropertySchema {
  type?: unknown;
  enum?: unknown;
  format?: unknown;
}

/** Arguments for `tool` from its schema, the event details and the guest's words. */
function toolArguments(
  tool: ToolDef | undefined,
  details: Record<string, unknown>,
  message: string,
): Record<string, unknown> {
  if (!tool) {
    // Not offered (not granted): the prototype's agent asks anyway and the gateway's Permission
    // check refuses it (agents-pages §3). Only the reservation goes with it: extra fields would
    // trip the Schema check first (FR-22 order) and hide the permission refusal.
    return pick(details, ['reservationId']);
  }
  const properties = (tool.parameters.properties ?? {}) as Record<string, PropertySchema>;
  const required = new Set(
    Array.isArray(tool.parameters.required) ? (tool.parameters.required as string[]) : [],
  );
  const args: Record<string, unknown> = {};
  for (const [name, schema] of Object.entries(properties)) {
    const value = argument(name, schema, details, message);
    if (value !== undefined && (required.has(name) || name in details || value !== null)) {
      args[name] = value;
    }
  }
  return args;
}

function pick(source: Record<string, unknown>, keys: string[]): Record<string, unknown> {
  return Object.fromEntries(keys.filter((k) => k in source).map((k) => [k, source[k]]));
}

function argument(
  name: string,
  schema: PropertySchema,
  details: Record<string, unknown>,
  message: string,
): unknown {
  if (name in details && details[name] !== null && details[name] !== '') return details[name];
  const options = Array.isArray(schema.enum) ? (schema.enum as unknown[]) : null;
  if (options && options.length > 0) {
    if (name === 'category') {
      const match = CATEGORY_WORDS.find(
        ([option, words]) => options.includes(option) && words.test(message),
      );
      if (match) return match[0];
      return options.includes('other') ? 'other' : options[0];
    }
    if (name === 'currency' && options.includes('GBP')) return 'GBP';
    return options[0];
  }
  if (name === 'requestedTime' || schema.format === 'time')
    return requestedTime(message) ?? '12:00';
  if (schema.type === 'number' || schema.type === 'integer') {
    const amount = /(?:£|\b)(\d{1,6})(?:\.\d{2})?\b/.exec(message);
    return amount ? Number(amount[1]) : 100;
  }
  if (name === 'currency') return 'GBP';
  if (schema.type === 'string') {
    if (/reason|description|message|details|note/i.test(name)) return message;
    return undefined;
  }
  return undefined;
}

/** The guest desk's answer to a turn prompt (no response schema). */
export function guestDeskReply(request: CompletionRequest): CompletionResult {
  const message = request.messages.at(-1)?.content ?? '';
  const details = eventDetails(request.system);
  const first = firstName(details);
  const usage = {
    in: Math.ceil((request.system.length + message.length) / 4),
    out: 40,
  };
  const intent = guestDeskIntent(message);
  if (intent !== 'general') {
    const name = CONTRACT_FOR[intent];
    const tool = request.tools?.find((t) => t.name === name);
    // Unoffered contracts are only "tried" for amend (the prototype's blocked journey).
    if (tool || intent === 'amend') {
      const args = toolArguments(tool, details, message);
      const time = typeof args.requestedTime === 'string' ? args.requestedTime : '';
      const text = REPLY_FOR[intent].replaceAll('{first}', first).replaceAll('{time}', time);
      return {
        text,
        toolCalls: [{ name, args }],
        usage,
        finish: 'tool_calls',
        raw: { fake: 'guest-desk', intent },
      };
    }
  }
  const top = knowledge(request.system)[0];
  const text = top?.text ? `Hi ${first}! ${top.text}` : GENERAL_FALLBACK;
  return { text, usage, finish: 'stop', raw: { fake: 'guest-desk', intent: 'general' } };
}

const text = (value: unknown): string => (typeof value === 'string' ? value.trim() : '');

/** The prototype's guest reply copy (sim-engine §2.9) for a `guest.reply.requested` event. */
function composedReply(details: Record<string, unknown>): string {
  const f = firstName(details);
  const time = text(details.requestedTime);
  switch (text(details.topic)) {
    case 'early_checkin':
      if (details.decision === 'approve_with_fee') {
        return `Hi ${f}, we can welcome you early at ${time}. Arrivals before 12:00 carry a £25 fee, which we've added to your booking. Your door code will arrive by text 30 minutes before.`;
      }
      if (details.decision === 'needs_review') {
        return `Hi ${f}, our duty manager has confirmed early check-in at ${time}. Your door code will arrive by text 30 minutes before. See you soon!`;
      }
      return `Hi ${f}, good news: ${text(details.unit) || 'your apartment'} will be ready for you at ${time} at no extra charge. Your door code will arrive by text 30 minutes before.`;
    case 'early_checkin_declined':
      return `Hi ${f}, I'm sorry, we can't offer early check-in this time because the apartment is still being prepared. You're welcome to leave bags at our Shoreditch reception from 10:00, and we'll text you the moment it's ready.`;
    case 'maintenance':
      return `Hi ${f}, thanks for flagging this. ${text(details.contractor) || 'Our contractor'} is booked and will be with you ${text(details.eta) || 'shortly'}. Your reference is ${text(details.workOrderId) || 'on its way'}. Reply here if anything changes.`;
    case 'refund_approved': {
      const amount = Number(details.amount);
      return `Hi ${f}, Finance has approved a refund of £${Number.isFinite(amount) ? amount.toFixed(2) : '0.00'}. It will go back to your original payment method within 5 to 10 working days.`;
    }
    case 'refund_declined':
      return `Hi ${f}, I'm sorry, we're not able to refund this under our cancellation policy (§2). If your circumstances change, reply here and we'll take another look.`;
    case 'welcome':
      return `Hi ${f}, we're looking forward to welcoming you to ${text(details.unit) || 'your apartment'}. Check-in is from 15:00 and your door code arrives by text 30 minutes before.`;
    default:
      return `Hi ${f}, thanks for your patience. We've updated your request.`;
  }
}

/**
 * The prototype's early check-in heuristic (sim-engine §2.9 "hour < 12 approve_with_fee"), for a
 * decision step that offers both `approve_free` and `approve_with_fee` (D-138): a requested time
 * before 12:00 carries the fee, so the seeded "Early check-in request" flow asks the duty manager.
 * Every other step keeps the smallest answer (the first allowed decision, D-125).
 */
function withPolicyDecision(
  base: unknown,
  properties: Record<string, unknown> | undefined,
  details: Record<string, unknown>,
): unknown {
  if (!base || typeof base !== 'object' || Array.isArray(base)) return base;
  const options = (properties?.decision as { enum?: unknown } | undefined)?.enum;
  if (
    !Array.isArray(options) ||
    !options.includes('approve_free') ||
    !options.includes('approve_with_fee')
  ) {
    return base;
  }
  const hour = /^([01]?\d|2[0-3]):[0-5]\d$/.exec(text(details.requestedTime))?.[1];
  if (hour === undefined || Number(hour) >= 12) return base;
  return { ...(base as Record<string, unknown>), decision: 'approve_with_fee' };
}

/**
 * The guest desk's answer to an agent step (a request with a response schema, D-125): the smallest
 * answer that follows the schema and, when the schema has a `text` field and the event names a
 * reply topic, the prototype's composed reply (the seeded "Guest reply" flow sends that text).
 */
export function guestDeskStepAnswer(request: CompletionRequest): CompletionResult {
  const properties = (request.responseSchema as { properties?: Record<string, unknown> })
    ?.properties;
  const details = eventDetails(request.system);
  const base = withPolicyDecision(
    fakeStructuredAnswer(request.responseSchema),
    properties,
    details,
  );
  // Wording only for a reply the flow sends (an event with a topic, as guest.reply.requested);
  // a decision step such as the early check-in policy gives no text, like a real model.
  const json =
    base &&
    typeof base === 'object' &&
    !Array.isArray(base) &&
    properties &&
    'text' in properties &&
    text(details.topic)
      ? { ...(base as Record<string, unknown>), text: composedReply(details) }
      : base;
  const answer = JSON.stringify(json);
  const prompt = request.system.length + request.messages.reduce((n, m) => n + m.content.length, 0);
  return {
    text: answer,
    json,
    usage: { in: Math.ceil(prompt / 4), out: Math.ceil(answer.length / 4) },
    finish: 'stop',
    raw: { fake: 'guest-desk', step: true },
  };
}
