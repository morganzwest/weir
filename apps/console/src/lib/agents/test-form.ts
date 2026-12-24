// The test case dialog's pure logic (D-287): the values the form edits, read from a saved test and
// turned back into the service's input with field errors in the form's own terms. Phrases are one
// per line; argument checks are `field = value` lines; latency is typed in seconds; event data is
// JSON. The service validates again; its field errors (`test.expect.contract`) map to the same
// form fields.

import {
  AGENT_TEST_LIMITS,
  type AgentTestAction,
  type AgentTestCase,
  type AgentTestCaseInput,
  type AgentTestHistoryMessage,
  agentTestCaseInputSchema,
  type PlaygroundChannel,
} from '@weir/schemas';

export type TestFormErrors = Partial<Record<TestFormField, string>>;

export interface TestFormValues {
  name: string;
  message: string;
  channel: PlaygroundChannel;
  subject: string;
  /** D-316: `YYYY-MM-DDTHH:MM` in the organisation's time zone; empty for the real time. */
  at: string;
  guestName: string;
  reservationId: string;
  unit: string;
  email: string;
  phone: string;
  history: AgentTestHistoryMessage[];
  /** JSON object, as typed; empty for none. */
  eventData: string;
  allowReadOnlyTools: boolean;
  action: AgentTestAction;
  contract: string;
  /** One phrase per line. */
  includes: string;
  excludes: string;
  /** One `field = value` per line. */
  arguments: string;
  /** Seconds, as typed; empty for no limit. */
  maxLatencySeconds: string;
  judge: string;
}

export type TestFormField = Exclude<keyof TestFormValues, 'allowReadOnlyTools'>;

/** The order errors are focused in: the dialog's top-to-bottom order. */
export const TEST_FORM_FIELDS: readonly TestFormField[] = [
  'name',
  'message',
  'channel',
  'subject',
  'at',
  'guestName',
  'reservationId',
  'unit',
  'email',
  'phone',
  'history',
  'eventData',
  'action',
  'contract',
  'includes',
  'excludes',
  'arguments',
  'maxLatencySeconds',
  'judge',
];

export function emptyTestForm(): TestFormValues {
  return {
    name: '',
    message: '',
    channel: 'webchat',
    subject: '',
    at: '',
    guestName: '',
    reservationId: '',
    unit: '',
    email: '',
    phone: '',
    history: [],
    eventData: '',
    allowReadOnlyTools: false,
    action: 'reply',
    contract: '',
    includes: '',
    excludes: '',
    arguments: '',
    maxLatencySeconds: '',
    judge: '',
  };
}

const seconds = (ms: number) => String(Math.round(ms / 100) / 10);

/** The form for a saved test. */
export function testFormFromCase(test: AgentTestCase): TestFormValues {
  const { expect } = test;
  return {
    name: test.name,
    message: test.message,
    channel: test.channel,
    subject: test.subject ?? '',
    at: test.at ?? '',
    guestName: test.guest.name ?? '',
    reservationId: test.guest.reservationId ?? '',
    unit: test.guest.unit ?? '',
    email: test.guest.email ?? '',
    phone: test.guest.phone ?? '',
    history: test.history.map((m) => ({ ...m })),
    eventData:
      Object.keys(test.eventData).length > 0 ? JSON.stringify(test.eventData, null, 2) : '',
    allowReadOnlyTools: test.allowReadOnlyTools,
    action: expect.action,
    contract: expect.contract ?? '',
    includes: expect.replyIncludes.join('\n'),
    excludes: expect.replyExcludes.join('\n'),
    arguments: expect.arguments
      .map((a) => (a.value ? `${a.field} = ${a.value}` : a.field))
      .join('\n'),
    maxLatencySeconds: expect.maxLatencyMs === undefined ? '' : seconds(expect.maxLatencyMs),
    judge: expect.judge ?? '',
  };
}

const lines = (text: string) =>
  text
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter(Boolean);

const optional = (text: string) => {
  const trimmed = text.trim();
  return trimmed ? trimmed : undefined;
};

/** `guest.name = Amelia Hart`, or a field alone (it only has to be present). */
export function parseArgumentLines(text: string): { field: string; value: string }[] {
  return lines(text).map((line) => {
    const at = line.indexOf('=');
    return at === -1
      ? { field: line, value: '' }
      : { field: line.slice(0, at).trim(), value: line.slice(at + 1).trim() };
  });
}

const GUEST_FIELDS: Record<string, TestFormField> = {
  name: 'guestName',
  reservationId: 'reservationId',
  unit: 'unit',
  email: 'email',
  phone: 'phone',
};

const EXPECT_FIELDS: Record<string, TestFormField> = {
  action: 'action',
  contract: 'contract',
  replyIncludes: 'includes',
  replyExcludes: 'excludes',
  arguments: 'arguments',
  maxLatencyMs: 'maxLatencySeconds',
  judge: 'judge',
};

/** The form field of an input path (`expect.replyIncludes.2`), with or without `test.`. */
function testFormField(path: string): TestFormField | null {
  const parts = path.split('.');
  if (parts[0] === 'test') parts.shift();
  const [head, next] = parts;
  switch (head) {
    case 'name':
    case 'message':
    case 'channel':
    case 'subject':
    case 'at':
    case 'history':
    case 'eventData':
      return head;
    case 'guest':
      return (next && GUEST_FIELDS[next]) || 'guestName';
    case 'expect':
      return (next && EXPECT_FIELDS[next]) || 'action';
    default:
      return null;
  }
}

/** Field errors from the service (`fieldErrors` of a refused save). */
export function testFormErrors(fieldErrors: Readonly<Record<string, string>>): TestFormErrors {
  const errors: TestFormErrors = {};
  for (const [path, message] of Object.entries(fieldErrors)) {
    const field = testFormField(path);
    if (field && !errors[field]) errors[field] = message;
  }
  return errors;
}

export type TestFormResult =
  | { ok: true; input: AgentTestCaseInput }
  | { ok: false; errors: TestFormErrors };

/** The service input for the form, or field errors. */
export function testFormToInput(values: TestFormValues): TestFormResult {
  const errors: TestFormErrors = {};

  let eventData: Record<string, unknown> = {};
  if (values.eventData.trim()) {
    try {
      const parsed: unknown = JSON.parse(values.eventData);
      if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) {
        errors.eventData = 'Enter a JSON object, such as {"nights": 2}';
      } else {
        eventData = parsed as Record<string, unknown>;
      }
    } catch {
      errors.eventData = 'Enter a JSON object, such as {"nights": 2}';
    }
  }

  let maxLatencyMs: number | undefined;
  if (values.maxLatencySeconds.trim()) {
    const secondsTyped = Number(values.maxLatencySeconds.trim().replace(',', '.'));
    if (!Number.isFinite(secondsTyped)) {
      errors.maxLatencySeconds = 'Enter a number of seconds';
    } else {
      maxLatencyMs = Math.round(secondsTyped * 1000);
    }
  }

  const contract = values.action === 'contract';
  const input: AgentTestCaseInput = {
    name: values.name,
    message: values.message,
    channel: values.channel,
    ...(values.channel === 'email' && optional(values.subject)
      ? { subject: optional(values.subject) }
      : {}),
    ...(optional(values.at) ? { at: optional(values.at)?.slice(0, 16) } : {}),
    guest: {
      ...(optional(values.guestName) ? { name: optional(values.guestName) } : {}),
      ...(optional(values.reservationId) ? { reservationId: optional(values.reservationId) } : {}),
      ...(optional(values.unit) ? { unit: optional(values.unit) } : {}),
      ...(optional(values.email) ? { email: optional(values.email) } : {}),
      ...(optional(values.phone) ? { phone: optional(values.phone) } : {}),
    },
    eventData,
    history: values.history
      .filter((m) => m.text.trim())
      .map((m) => ({ from: m.from, text: m.text.trim() })),
    allowReadOnlyTools: values.allowReadOnlyTools,
    expect: {
      action: values.action,
      ...(contract && optional(values.contract) ? { contract: optional(values.contract) } : {}),
      replyIncludes: lines(values.includes),
      replyExcludes: lines(values.excludes),
      arguments: contract ? parseArgumentLines(values.arguments) : [],
      ...(maxLatencyMs === undefined ? {} : { maxLatencyMs }),
      ...(optional(values.judge) ? { judge: optional(values.judge) } : {}),
    },
  };

  const parsed = agentTestCaseInputSchema.safeParse(input);
  if (!parsed.success) {
    for (const issue of parsed.error.issues) {
      const field = testFormField(issue.path.map(String).join('.'));
      if (field && !errors[field]) errors[field] = issue.message;
    }
  }
  if (Object.keys(errors).length > 0) return { ok: false, errors };
  return { ok: true, input };
}

/** Earlier messages one test may have. */
export const TEST_HISTORY_MAX = AGENT_TEST_LIMITS.historyMessages;
