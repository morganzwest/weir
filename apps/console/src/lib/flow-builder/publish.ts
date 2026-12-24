// Publish, test run and Definition view helpers for the flow builder (T5.5, SPEC FR-63, FR-66,
// FR-67; prototype build-pages §3.8, §3.9, §3.13; D-152). Pure functions over the draft and the
// live definition, shared by the dialogs and the unit tests.

import { FLOW_LIMITS, type FlowDefinition, type FlowDraft, type FlowStatus } from '@weir/schemas';

type Graph = Pick<FlowDraft, 'trigger' | 'settings' | 'nodes' | 'edges'>;

/** FR-66 diff between the live version and the draft (build-pages §3.9 "Changes"). */
export interface FlowDiff {
  added: string[];
  removed: string[];
  changed: string[];
  connectionsChanged: boolean;
  moved: number;
  metadataChanged: boolean;
}

/** JSON with sorted keys, so equal values compare equal whatever their key order. */
function stableJson(value: unknown): string {
  return JSON.stringify(value, (_key, v: unknown) =>
    v && typeof v === 'object' && !Array.isArray(v)
      ? Object.fromEntries(
          Object.entries(v as Record<string, unknown>).sort(([a], [b]) =>
            a < b ? -1 : a > b ? 1 : 0,
          ),
        )
      : v,
  );
}

const edgeKey = (e: { from: string; to: string; port: string }) => `${e.from}>${e.to}:${e.port}`;

/**
 * What publishing the draft changes. `live` is null before the first publish (everything is
 * added). `nameChanged` covers the flow name, which is stored on the flow rather than the version.
 */
export function flowDiff(live: Graph | null, draft: Graph, nameChanged = false): FlowDiff {
  const before = new Map((live?.nodes ?? []).map((n) => [n.id, n]));
  const after = new Map(draft.nodes.map((n) => [n.id, n]));
  const diff: FlowDiff = {
    added: [],
    removed: [],
    changed: [],
    connectionsChanged: false,
    moved: 0,
    metadataChanged: nameChanged,
  };
  for (const node of draft.nodes) {
    const old = before.get(node.id);
    if (!old) {
      diff.added.push(node.name);
      continue;
    }
    if (
      old.name !== node.name ||
      old.type !== node.type ||
      stableJson(old.cfg) !== stableJson(node.cfg)
    ) {
      diff.changed.push(node.name);
    }
    if (old.x !== node.x || old.y !== node.y) diff.moved += 1;
  }
  for (const node of live?.nodes ?? []) if (!after.has(node.id)) diff.removed.push(node.name);
  const edgesBefore = new Set((live?.edges ?? []).map(edgeKey));
  const edgesAfter = new Set(draft.edges.map(edgeKey));
  diff.connectionsChanged =
    edgesBefore.size !== edgesAfter.size || [...edgesAfter].some((k) => !edgesBefore.has(k));
  if (live) {
    diff.metadataChanged ||=
      stableJson(live.trigger) !== stableJson(draft.trigger) ||
      stableJson(live.settings) !== stableJson(draft.settings);
  }
  return diff;
}

export const hasStepChanges = (diff: FlowDiff): boolean =>
  diff.added.length + diff.removed.length + diff.changed.length > 0 ||
  diff.connectionsChanged ||
  diff.moved > 0 ||
  diff.metadataChanged;

const plural = (n: number, one: string, many = `${one}s`) => `${n} ${n === 1 ? one : many}`;

/** Copy for the builder's publish, test run, versions, settings and views (build-pages §3). */
export const PUBLISH_COPY = {
  publishTitle: (next: number) => `Publish v${next}`,
  publishFirst: 'This makes the flow active: matching events will start runs.',
  publishNext: (next: number, live: number, inFlight: number) =>
    `New runs use v${next}. ${inFlight > 0 ? `${plural(inFlight, 'run')} in flight stay pinned to v${live}.` : 'No runs are in flight.'}`,
  fixTitle: 'Fix errors before publishing',
  fixBody: 'Published versions are immutable, so they must be valid.',
  changes: 'Changes',
  added: (name: string) => `Added ${name}`,
  removed: (name: string) => `Removed ${name}`,
  changed: (name: string) => `Changed ${name}`,
  connections: 'Connections changed',
  moved: (n: number) => `Moved ${plural(n, 'step')} on the canvas`,
  metadata: 'Name, description, trigger or settings changed',
  noChanges: 'No changes to steps',
  warnings: (messages: readonly string[]) =>
    `${plural(messages.length, 'warning')}: ${messages.join(' ')}`,
  noteLabel: 'Change note (optional)',
  noNote: 'No change note',
  notePlaceholder: 'What changed and why. Shown in version history and on the ledger.',
  published: (v: number) => `v${v} is live`,
  publishedBody: 'New runs use this version. The publish is recorded on the ledger.',
  validateTitle: (errors: number) =>
    errors > 0 ? `${plural(errors, 'error')} to fix` : 'Ready, with warnings',
  validateBody: (errors: number) =>
    errors > 0
      ? 'Publishing is blocked until errors are fixed. Warnings are advisory.'
      : 'You can publish, but check these first.',
  noIssues: 'No issues found',
  noIssuesBody: 'This flow is ready to publish.',
  issues: (n: number) => plural(n, 'issue'),
  goTo: (name: string) => `Go to “${name}”`,
  testTitle: 'Test run',
  testBody: (what: string) =>
    `Runs the current ${what} with your payload. Test runs do not publish emitted events and are labelled “test” everywhere.`,
  testSideEffects: 'Record, HTTP and message steps run for real. Emit steps are not sent.',
  testErrors: (n: number) => `${plural(n, 'error')} in the draft`,
  testErrorsBody: 'The run may stop at a broken step. Validate to see them.',
  payloadLabel: 'Trigger payload',
  badJson: (message: string) => `Not valid JSON: ${message}`,
  notObject: 'The trigger payload must be a JSON object.',
  testStarted: 'Test run started',
  testStartedBody: (runId: string) => `${runId}. Watch it move across the canvas.`,
  testBlocked: 'The gateway blocked the test event',
  testBlockedBody: 'No run was started. The checks are listed below.',
  versionsTitle: 'Version history',
  versionsSubtitle: (name: string) => `${name} · runs pin to the version they started on`,
  versionsEmpty: 'Not published yet',
  versionsEmptyBody: 'Publish the draft to create v1.',
  restore: 'Restore to draft',
  restored: (v: number) => `v${v} restored as a draft`,
  restoredBody: 'Publish to make it live again as a new version.',
  runsOf: (n: number) => plural(n, 'run'),
  settingsTitle: 'Flow settings',
  settingsBody: 'Applies to every run of this flow. Saved into the draft; publish to make live.',
  settingsInvalid: 'Check the values',
  settingsInvalidBody: 'Retries 0 to 10, timeout 1 to 527,040 minutes, concurrency 1 to 1,000.',
  settingsRetries: 'Use a whole number from 0 to 10.',
  settingsTimeout: 'Use a whole number from 1 to 527,040.',
  settingsConcurrency: 'Use a whole number from 1 to 1,000.',
  settingsIdempotency: `Use at most ${FLOW_LIMITS.idempotencyMax} characters.`,
  settingsTimeoutHint: 'Up to 366 days',
  settingsSaved: 'Settings saved to draft',
  definitionTitle: 'The versioned definition',
  definitionBody:
    'Canvas and SDK both compile to this object. Publishing stores it immutably; runs pin to the version they started on.',
  copied: 'Definition copied',
  discardTitle: 'Discard unpublished changes?',
  discardBody: (live: number | null) =>
    `The canvas goes back to ${live ? `v${live}` : 'the last saved state'}. This can’t be undone.`,
  discarded: 'Changes discarded',
} as const;

// ---------------------------------------------------------------------------------------------
// Test run payload (build-pages §3.8)

const GUEST = { name: 'Amelia Hart', reservationId: 'AA-24811', unit: 'Shoreditch 4.12' };

const KNOWN_FIELDS: Readonly<Record<string, string>> = {
  reservationId: GUEST.reservationId,
  guestName: GUEST.name,
  requestedTime: '12:30',
  unit: GUEST.unit,
  conversationId: 'conv_test_1',
  clientId: 'CL-2201',
  city: 'Amsterdam',
  moveIn: '2027-01-15',
};

const KNOWN_EVENTS: Readonly<Record<string, Record<string, unknown>>> = {
  'maintenance.dispatch.requested': {
    workOrderId: 'WO-5555',
    unit: GUEST.unit,
    category: 'heating',
    severity: 'urgent',
    conversationId: 'conv_test_1',
  },
  'guest.reply.requested': {
    topic: 'early_checkin',
    decision: 'approve_free',
    requestedTime: '12:30',
    guestName: GUEST.name,
    reservationId: GUEST.reservationId,
    unit: GUEST.unit,
    conversationId: 'conv_test_1',
  },
  'pms.booking.created': {
    reservationId: 'AA-25901',
    guestName: GUEST.name,
    unit: GUEST.unit,
    arrival: '12 Dec 2026',
    nights: 4,
  },
};

/** Valid sample values for string formats (Ajv formats, D-153), fixed so the payload is stable. */
const FORMAT_SAMPLES: Readonly<Record<string, string>> = {
  date: '2027-01-15',
  time: '12:30:00Z',
  'date-time': '2027-01-15T12:30:00Z',
  email: 'amelia.hart@example.com',
};

/** A sample field of the trigger contract: its type, format and enum options when known. */
export interface SampleField {
  name: string;
  type: string;
  format?: string;
  options?: readonly string[];
}

function sampleValue(field: SampleField): unknown {
  if (field.type === 'number' || field.type === 'integer') return 160;
  if (field.type === 'boolean') return true;
  if (field.options && field.options.length > 0) return field.options[0];
  const formatted = field.format ? FORMAT_SAMPLES[field.format] : undefined;
  if (formatted !== undefined) return formatted;
  return KNOWN_FIELDS[field.name] ?? `Example ${field.name}`;
}

/**
 * The prefilled payload: one valid value per contract field (the first enum option, an ISO value
 * for date and time formats, a known sample, or "Example x"), a known event sample, or a guest.
 */
export function samplePayload(
  trigger: FlowDraft['trigger'],
  contractFields?: readonly SampleField[],
): Record<string, unknown> {
  if (trigger.kind === 'contract' && contractFields) {
    const out: Record<string, unknown> = {};
    for (const field of contractFields) out[field.name] = sampleValue(field);
    return out;
  }
  return structuredClone(
    KNOWN_EVENTS[trigger.name] ?? { reservationId: GUEST.reservationId, guestName: GUEST.name },
  );
}

/** Parses the payload textarea: a JSON object, or the error to show under it. */
export function parsePayload(
  text: string,
): { ok: true; data: Record<string, unknown> } | { ok: false; error: string } {
  let value: unknown;
  try {
    value = JSON.parse(text);
  } catch (error) {
    return { ok: false, error: PUBLISH_COPY.badJson(error instanceof Error ? error.message : '') };
  }
  if (typeof value !== 'object' || value === null || Array.isArray(value)) {
    return { ok: false, error: PUBLISH_COPY.notObject };
  }
  return { ok: true, data: value as Record<string, unknown> };
}

// ---------------------------------------------------------------------------------------------
// Definition view (build-pages §3.13)

/**
 * The object the Definition view shows: the version the draft would become (`current + 1` when
 * it has unpublished changes or was never published) and its status (`draft` when unpublished).
 */
export function definitionView(input: {
  id: string;
  name: string;
  status: FlowStatus;
  currentVersion: number | null;
  unpublished: boolean;
  draft: FlowDraft | FlowDefinition;
}) {
  const { id, name, status, currentVersion, unpublished, draft } = input;
  const live = currentVersion ?? 0;
  return {
    id,
    name,
    version: unpublished || live === 0 ? live + 1 : live,
    status: unpublished ? 'draft' : status,
    trigger: draft.trigger,
    settings: draft.settings,
    nodes: draft.nodes,
    edges: draft.edges,
  };
}

// ---------------------------------------------------------------------------------------------
// Flow settings dialog (build-pages §3.11)

export interface SettingsForm {
  retries: string;
  timeoutMinutes: string;
  concurrency: string;
  idempotency: string;
}

export type SettingsErrors = Partial<Record<keyof SettingsForm, string>>;

const wholeNumber = (s: string) => (/^\d+$/.test(s.trim()) ? Number(s.trim()) : Number.NaN);

/** The message for each out-of-range field (inline errors in Flow settings). */
export function settingsFormErrors(form: SettingsForm): SettingsErrors {
  const errors: SettingsErrors = {};
  const retries = wholeNumber(form.retries);
  const timeoutMinutes = wholeNumber(form.timeoutMinutes);
  const concurrency = wholeNumber(form.concurrency);
  if (!(retries >= 0 && retries <= FLOW_LIMITS.maxRetries)) {
    errors.retries = PUBLISH_COPY.settingsRetries;
  }
  if (!(timeoutMinutes >= 1 && timeoutMinutes <= FLOW_LIMITS.maxTimeoutMinutes)) {
    errors.timeoutMinutes = PUBLISH_COPY.settingsTimeout;
  }
  if (!(concurrency >= 1 && concurrency <= FLOW_LIMITS.maxConcurrency)) {
    errors.concurrency = PUBLISH_COPY.settingsConcurrency;
  }
  if (form.idempotency.trim().length > FLOW_LIMITS.idempotencyMax) {
    errors.idempotency = PUBLISH_COPY.settingsIdempotency;
  }
  return errors;
}

/** The settings to save, or null when a value is out of range. */
export function parseSettingsForm(form: SettingsForm): FlowDraft['settings'] | null {
  if (Object.keys(settingsFormErrors(form)).length > 0) return null;
  return {
    retries: wholeNumber(form.retries),
    timeoutMinutes: wholeNumber(form.timeoutMinutes),
    concurrency: wholeNumber(form.concurrency),
    idempotency: form.idempotency.trim(),
  };
}
