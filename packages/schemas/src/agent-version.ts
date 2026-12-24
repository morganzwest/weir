// Agent versions (D-261) and duplicate agent (D-262). Every saved change to an agent's
// configuration (model settings and prompt or a Jev's rules, the reply style, budget, knowledge,
// contract grants and subscriptions) is kept as an immutable snapshot with a version number. This
// module holds what every package shares about them: the snapshot's shape and how to read it back,
// when two snapshots are the same configuration, the readable field-by-field diff (the prompt as a
// text diff, a Jev's rules by position and name), the labels of the History tab, and the restore
// and duplicate inputs. Everything here is pure.

import { z } from 'zod';
import {
  AGENT_COPY,
  AGENT_LIMITS,
  agentNameSchema,
  agentVersionNoteSchema,
  formatPence,
} from './agent';
import {
  JEV_OP_LABELS,
  type JevAction,
  type JevCondition,
  type JevRule,
  type JevRules,
  readJevRules,
} from './jev';
import { PROVIDER_LABELS, type ProviderId } from './provider';
import {
  REPLY_DATE_FORMAT_LABELS,
  REPLY_EMOJI_LABELS,
  REPLY_FORMAT_LABELS,
  REPLY_LANGUAGE_LABELS,
  REPLY_LENGTH_LABELS,
  REPLY_SPELLING_LABELS,
  REPLY_TONE_LABELS,
  type ReplyStyle,
  readReplyStyle,
  readVoiceOverrides,
  type VoiceOverrides,
} from './reply-style';

/**
 * What made a version: `initial` is the configuration an agent had when versions began
 * (migration), `created` a new agent, `configuration` a save of its settings or rules, `access` a
 * change to its knowledge, grants or subscriptions, `restored` a restore of an earlier version and
 * `duplicated` the first version of a copy.
 */
export const AGENT_VERSION_CHANGES = [
  'initial',
  'created',
  'configuration',
  'access',
  'restored',
  'duplicated',
] as const;
export type AgentVersionChange = (typeof AGENT_VERSION_CHANGES)[number];

export const AGENT_VERSION_LIMITS = {
  noteMax: AGENT_LIMITS.noteMax,
  /** Versions the History tab lists (newest first). */
  historyMax: 200,
  /** Characters of a reply template quoted in a rule description. */
  quoteMax: 120,
} as const;

/** Copy for versions, restore and duplicate (British English, sentence case, no em dashes). */
export const AGENT_VERSION_COPY = {
  noteLong: AGENT_COPY.noteLong,
  versionMissing: 'That version does not exist.',
  versionUnreadable: 'That version cannot be restored.',
  sameAsCurrent: (version: number) =>
    `Version ${version} matches the current configuration. There is nothing to restore.`,
  restored: (version: number, next: number) =>
    `Version ${next} now has the configuration of version ${version}.`,
  copyPrefix: 'Copy of ',
  duplicateEventsNeeded: (event: string, rule: string) =>
    `The rule “${rule}” listens to ${event}. Copy the subscriptions too.`,
  duplicateContractsNeeded: (contract: string, rule: string) =>
    `The rule “${rule}” calls ${contract}. Copy the contract grants too.`,
  duplicateRulesBroken: 'Its rules cannot be copied as they are. Open the Jev and check its rules.',
  changeLabels: {
    initial: 'Configuration when version history began',
    created: 'Created',
    configuration: 'Configuration changed',
    access: 'Access changed',
    restored: 'Restored',
    duplicated: 'Duplicated',
  } satisfies Record<AgentVersionChange, string>,
  noDifferences: 'No differences. These versions have the same configuration.',
} as const;

// ---------------------------------------------------------------------------------------------
// Snapshot

const refSchema = z.object({ id: z.string().min(1).max(100), name: z.string().max(300) });

const common = {
  name: z.string().max(200),
  purpose: z.string().max(2000),
  /** Granted contracts by ID, with the name for reading. */
  contracts: z.array(refSchema).max(500),
  /** Knowledge sources by ID, with the name they had when the version was made. */
  knowledge: z.array(refSchema).max(500),
  subscribes: z.array(z.string().max(300)).max(500),
};

// Loose objects: a setting added later (by another release) is kept and still shows in a diff.
const llmSnapshotSchema = z.looseObject({
  kind: z.literal('llm'),
  ...common,
  provider: z.string().max(50),
  model: z.string().max(200),
  systemPrompt: z.string().max(AGENT_LIMITS.systemPromptMax + 1000),
  temperature: z.number(),
  maxTokens: z.number().int(),
  dailyBudgetPence: z.number().int(),
  /**
   * Read as the agent reads it, so a stored `{}` and the defaults are the same style. With a voice
   * (D-230), the voice's style with the agent's own settings over it.
   */
  replyStyle: z.unknown().transform((value): ReplyStyle => readReplyStyle(value)),
  /** D-267: connector tool calls one turn may make; absent in versions made before it. */
  maxToolCalls: z.number().int().optional(),
  /** D-277: "Hand off when something goes wrong"; absent in versions made before it. */
  handoffOnFailure: z.boolean().optional(),
  /** D-230: the shared voice the agent was on, or null (or absent) for its own style. */
  voice: refSchema.nullable().optional(),
  /** D-230: the settings the agent set for itself over its voice; empty without one. */
  voiceOverrides: z
    .unknown()
    .optional()
    .transform((value): VoiceOverrides => readVoiceOverrides(value)),
});

const jevSnapshotSchema = z.looseObject({
  kind: z.literal('jev'),
  ...common,
  rules: z.unknown().transform((value): JevRules => readJevRules(value)),
});

/** `agent_versions.snapshot`: everything a turn or step of the agent reads (D-261). */
export const agentSnapshotSchema = z.discriminatedUnion('kind', [
  llmSnapshotSchema,
  jevSnapshotSchema,
]);
export type AgentSnapshot = z.output<typeof agentSnapshotSchema>;
export type AgentSnapshotInput = z.input<typeof agentSnapshotSchema>;
export type LlmAgentSnapshot = Extract<AgentSnapshot, { kind: 'llm' }>;
export type JevAgentSnapshot = Extract<AgentSnapshot, { kind: 'jev' }>;

/** A stored snapshot read back; null when it does not parse (never a crash). */
export function readAgentSnapshot(value: unknown): AgentSnapshot | null {
  const parsed = agentSnapshotSchema.safeParse(value);
  return parsed.success ? parsed.data : null;
}

/** JSON with object keys sorted, so equal values compare equal whatever their key order. */
function stableJson(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(stableJson).join(',')}]`;
  if (value !== null && typeof value === 'object') {
    const entries = Object.entries(value as Record<string, unknown>)
      .filter(([, v]) => v !== undefined)
      .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0));
    return `{${entries.map(([k, v]) => `${JSON.stringify(k)}:${stableJson(v)}`).join(',')}}`;
  }
  return JSON.stringify(value) ?? 'null';
}

const sortedIds = (refs: readonly { id: string }[]) => refs.map((r) => r.id).sort();

/** The configuration only: lists as sorted IDs (a renamed source is the same source). */
function canonical(snapshot: AgentSnapshot): string {
  return stableJson({
    ...snapshot,
    contracts: sortedIds(snapshot.contracts),
    knowledge: sortedIds(snapshot.knowledge),
    subscribes: [...snapshot.subscribes].sort(),
  });
}

/** Whether two snapshots are the same configuration (a save that changes nothing). */
export function sameAgentSnapshot(a: AgentSnapshot, b: AgentSnapshot): boolean {
  return canonical(a) === canonical(b);
}

// ---------------------------------------------------------------------------------------------
// Text diff

export interface TextDiffPart {
  op: 'same' | 'added' | 'removed';
  text: string;
}

/** Cells of one comparison table; larger changes are shown as whole lines or blocks. */
const LINE_CELLS = 1_500_000;
const WORD_CELLS = 250_000;

type Op = { op: TextDiffPart['op']; token: string };

/** Longest common subsequence diff of two token lists (common ends trimmed first). */
function diffTokens(a: readonly string[], b: readonly string[], maxCells: number): Op[] {
  let start = 0;
  while (start < a.length && start < b.length && a[start] === b[start]) start += 1;
  let endA = a.length;
  let endB = b.length;
  while (endA > start && endB > start && a[endA - 1] === b[endB - 1]) {
    endA -= 1;
    endB -= 1;
  }
  const head: Op[] = a.slice(0, start).map((token) => ({ op: 'same', token }));
  const tail: Op[] = a.slice(endA).map((token) => ({ op: 'same', token }));
  const midA = a.slice(start, endA);
  const midB = b.slice(start, endB);
  const n = midA.length;
  const m = midB.length;
  const middle: Op[] = [];
  if (n === 0 || m === 0 || (n + 1) * (m + 1) > maxCells) {
    for (const token of midA) middle.push({ op: 'removed', token });
    for (const token of midB) middle.push({ op: 'added', token });
    return [...head, ...middle, ...tail];
  }
  // lcs[i * (m + 1) + j]: common length of midA[i..] and midB[j..].
  const width = m + 1;
  const lcs = new Uint32Array((n + 1) * width);
  for (let i = n - 1; i >= 0; i -= 1) {
    for (let j = m - 1; j >= 0; j -= 1) {
      lcs[i * width + j] =
        midA[i] === midB[j]
          ? (lcs[(i + 1) * width + j + 1] ?? 0) + 1
          : Math.max(lcs[(i + 1) * width + j] ?? 0, lcs[i * width + j + 1] ?? 0);
    }
  }
  let i = 0;
  let j = 0;
  while (i < n && j < m) {
    if (midA[i] === midB[j]) {
      middle.push({ op: 'same', token: midA[i] as string });
      i += 1;
      j += 1;
    } else if ((lcs[(i + 1) * width + j] ?? 0) >= (lcs[i * width + j + 1] ?? 0)) {
      middle.push({ op: 'removed', token: midA[i] as string });
      i += 1;
    } else {
      middle.push({ op: 'added', token: midB[j] as string });
      j += 1;
    }
  }
  for (; i < n; i += 1) middle.push({ op: 'removed', token: midA[i] as string });
  for (; j < m; j += 1) middle.push({ op: 'added', token: midB[j] as string });
  return [...head, ...middle, ...tail];
}

const linesOf = (text: string) => text.match(/[^\n]*\n|[^\n]+$/g) ?? [];
const wordsOf = (text: string) => text.match(/\s+|[^\s]+/g) ?? [];

function merged(ops: readonly Op[]): TextDiffPart[] {
  const parts: TextDiffPart[] = [];
  for (const { op, token } of ops) {
    const last = parts[parts.length - 1];
    if (last && last.op === op) last.text += token;
    else parts.push({ op, text: token });
  }
  return parts;
}

/**
 * A readable diff of two texts: lines first, then the words inside each changed block, so a small
 * edit in a long prompt shows as a few marked words. Joining the parts that are not `added` gives
 * `before`; the parts that are not `removed` give `after`.
 */
export function diffText(before: string, after: string): TextDiffPart[] {
  if (before === after) return before === '' ? [] : [{ op: 'same', text: before }];
  const lineOps = diffTokens(linesOf(before), linesOf(after), LINE_CELLS);
  const ops: Op[] = [];
  let removed: string[] = [];
  let added: string[] = [];
  const flush = () => {
    if (removed.length > 0 && added.length > 0) {
      ops.push(...diffTokens(wordsOf(removed.join('')), wordsOf(added.join('')), WORD_CELLS));
    } else {
      for (const token of removed) ops.push({ op: 'removed', token });
      for (const token of added) ops.push({ op: 'added', token });
    }
    removed = [];
    added = [];
  };
  for (const op of lineOps) {
    if (op.op === 'same') {
      flush();
      ops.push(op);
    } else if (op.op === 'removed') removed.push(op.token);
    else added.push(op.token);
  }
  flush();
  return merged(ops);
}

// ---------------------------------------------------------------------------------------------
// Rule descriptions

const quote = (text: string, max: number = AGENT_VERSION_LIMITS.quoteMax) =>
  `“${text.length > max ? `${text.slice(0, max)}…` : text}”`;

export function describeJevCondition(condition: JevCondition): string {
  const op = JEV_OP_LABELS[condition.op];
  const value = Array.isArray(condition.value)
    ? condition.value.map((v) => quote(v, 40)).join(', ')
    : condition.value !== undefined && condition.value !== ''
      ? quote(condition.value, 60)
      : '';
  const caseNote = condition.ignoreCase ? ' (any case)' : '';
  return `${condition.field} ${op}${value ? ` ${value}` : ''}${caseNote}`;
}

export function describeJevAction(action: JevAction | null): string {
  if (!action) return 'No otherwise rule';
  switch (action.kind) {
    case 'reply':
      return `Reply ${quote(action.text)}`;
    case 'contract': {
      const fields = Object.keys(action.fields);
      return `Call ${action.contract}${fields.length > 0 ? ` with ${fields.join(', ')}` : ''}`;
    }
    default:
      return 'Do nothing';
  }
}

/** One rule as a sentence: `When guest.message.received and … Then reply “…”.` */
export function describeJevRule(rule: JevRule): string {
  const when = `When ${rule.event ?? 'any event it listens to'}`;
  const conditions = rule.conditions.map(describeJevCondition);
  const checks =
    conditions.length === 0
      ? ''
      : conditions.length === 1
        ? ` and ${conditions[0]}`
        : ` and ${rule.match === 'all' ? 'all' : 'any'} of: ${conditions.join('; ')}`;
  const action = describeJevAction(rule.action);
  return `${when}${checks}. Then ${action.charAt(0).toLowerCase()}${action.slice(1)}.`;
}

// ---------------------------------------------------------------------------------------------
// Diff of two versions

/** One changed setting, as the History tab shows it. */
export type AgentDiffEntry =
  | { kind: 'value'; key: string; label: string; before: string | null; after: string | null }
  | { kind: 'text'; key: string; label: string; parts: TextDiffPart[] }
  | { kind: 'list'; key: string; label: string; added: string[]; removed: string[] }
  | { kind: 'rules'; key: 'rules'; label: string; changes: JevRuleChange[] };

/** A rule that changed between two versions, named by its position and name in the newer one. */
export interface JevRuleChange {
  change: 'added' | 'removed' | 'changed' | 'moved';
  /** `Rule 2 (Late checkout)` or `Otherwise`. */
  label: string;
  before: string | null;
  after: string | null;
  /** 1-based positions (the otherwise rule has none). */
  from?: number;
  to?: number;
}

export const AGENT_SETTING_LABELS = {
  kind: 'Type',
  name: 'Name',
  purpose: 'Purpose',
  provider: 'Provider',
  model: 'Model',
  systemPrompt: 'System prompt',
  temperature: 'Temperature',
  maxTokens: 'Max tokens per call',
  dailyBudgetPence: 'Daily budget',
  maxToolCalls: 'Tool calls per turn',
  handoffOnFailure: 'Hand off when something goes wrong',
  voice: 'Voice',
  'replyStyle.tone': 'Tone',
  'replyStyle.length': 'Length',
  'replyStyle.format': 'Write replies',
  'replyStyle.signOff': 'Email sign-off',
  'replyStyle.instructions': 'How to respond',
  'replyStyle.language': 'Reply language',
  'replyStyle.spelling': 'Spelling',
  'replyStyle.emoji': 'Emoji',
  'replyStyle.dateFormat': 'Date formats',
  'replyStyle.wordsToUse': 'Words and phrases to use',
  'replyStyle.wordsToAvoid': 'Words and phrases to avoid',
  'replyStyle.examples': 'Example replies',
  rules: 'Rules',
  contracts: 'Contracts it may call',
  knowledge: 'Knowledge it can read',
  subscribes: 'Listens to',
} as const;

const KNOWN_KEYS = new Set([
  'kind',
  'name',
  'purpose',
  'provider',
  'model',
  'systemPrompt',
  'temperature',
  'maxTokens',
  'dailyBudgetPence',
  'replyStyle',
  'maxToolCalls',
  'handoffOnFailure',
  'voice',
  'voiceOverrides',
  'rules',
  'contracts',
  'knowledge',
  'subscribes',
]);

const shown = (value: string | null | undefined) =>
  value === undefined || value === null || value === '' ? null : value;

function ruleLabel(rule: JevRule, position: number) {
  return `Rule ${position} (${rule.name})`;
}

/** Longest run of IDs in the same order in both lists. */
function keptOrder(a: readonly string[], b: readonly string[]): Set<string> {
  const ops = diffTokens(a, b, Number.POSITIVE_INFINITY);
  return new Set(ops.filter((o) => o.op === 'same').map((o) => o.token));
}

function ruleChanges(before: JevRules, after: JevRules): JevRuleChange[] {
  const beforeAt = new Map(before.rules.map((rule, i) => [rule.id, { rule, position: i + 1 }]));
  const afterIds = new Set(after.rules.map((rule) => rule.id));
  const unchanged = (rule: JevRule) => {
    const old = beforeAt.get(rule.id);
    return old !== undefined && stableJson(old.rule) === stableJson(rule);
  };
  // A rule moved when it no longer keeps its order among the rules that did not change.
  const same = new Set(after.rules.filter(unchanged).map((rule) => rule.id));
  const inOrder = keptOrder(
    before.rules.filter((rule) => same.has(rule.id)).map((rule) => rule.id),
    after.rules.filter((rule) => same.has(rule.id)).map((rule) => rule.id),
  );
  const changes: JevRuleChange[] = [];
  after.rules.forEach((rule, index) => {
    const position = index + 1;
    const old = beforeAt.get(rule.id);
    if (!old) {
      changes.push({
        change: 'added',
        label: ruleLabel(rule, position),
        before: null,
        after: describeJevRule(rule),
        to: position,
      });
    } else if (!unchanged(rule)) {
      changes.push({
        change: 'changed',
        label: ruleLabel(rule, position),
        before:
          old.rule.name === rule.name
            ? describeJevRule(old.rule)
            : `${old.rule.name}: ${describeJevRule(old.rule)}`,
        after: describeJevRule(rule),
        from: old.position,
        to: position,
      });
    } else if (!inOrder.has(rule.id)) {
      changes.push({
        change: 'moved',
        label: ruleLabel(rule, position),
        before: null,
        after: null,
        from: old.position,
        to: position,
      });
    }
  });
  before.rules.forEach((rule, index) => {
    if (afterIds.has(rule.id)) return;
    changes.push({
      change: 'removed',
      label: ruleLabel(rule, index + 1),
      before: describeJevRule(rule),
      after: null,
      from: index + 1,
    });
  });
  if (stableJson(before.otherwise) !== stableJson(after.otherwise)) {
    changes.push({
      change:
        before.otherwise === null ? 'added' : after.otherwise === null ? 'removed' : 'changed',
      label: 'Otherwise',
      before: before.otherwise ? describeJevAction(before.otherwise) : null,
      after: after.otherwise ? describeJevAction(after.otherwise) : null,
    });
  }
  return changes;
}

function listEntry(
  key: 'contracts' | 'knowledge' | 'subscribes',
  before: readonly string[],
  after: readonly string[],
  names: (id: string) => string,
): AgentDiffEntry | null {
  const added = after.filter((id) => !before.includes(id));
  const removed = before.filter((id) => !after.includes(id));
  if (added.length === 0 && removed.length === 0) return null;
  return {
    kind: 'list',
    key,
    label: AGENT_SETTING_LABELS[key],
    added: added.map(names),
    removed: removed.map(names),
  };
}

const providerLabel = (provider: string) => PROVIDER_LABELS[provider as ProviderId] ?? provider;

/**
 * What changed from `before` to `after`, setting by setting in the order the Configuration tab
 * shows them: values as people read them (`£25.00`, `Formal`), the system prompt and the
 * "How to respond" guidance as text diffs, lists as added and removed names, a Jev's rules by
 * position and name. Settings this release does not know are shown as JSON. Empty when the
 * configuration is the same.
 */
export function diffAgentSnapshots(before: AgentSnapshot, after: AgentSnapshot): AgentDiffEntry[] {
  const entries: AgentDiffEntry[] = [];
  const value = (key: keyof typeof AGENT_SETTING_LABELS, a: string | null, b: string | null) => {
    if (a !== b)
      entries.push({ kind: 'value', key, label: AGENT_SETTING_LABELS[key], before: a, after: b });
  };
  const text = (key: keyof typeof AGENT_SETTING_LABELS, a: string, b: string) => {
    if (a !== b) {
      entries.push({ kind: 'text', key, label: AGENT_SETTING_LABELS[key], parts: diffText(a, b) });
    }
  };
  const llmA = before.kind === 'llm' ? before : null;
  const llmB = after.kind === 'llm' ? after : null;

  value('kind', before.kind === 'jev' ? 'Jev' : 'Agent', after.kind === 'jev' ? 'Jev' : 'Agent');
  value('name', shown(before.name), shown(after.name));
  value('purpose', shown(before.purpose), shown(after.purpose));
  if (llmA || llmB) {
    value(
      'provider',
      llmA ? providerLabel(llmA.provider) : null,
      llmB ? providerLabel(llmB.provider) : null,
    );
    value('model', llmA?.model ?? null, llmB?.model ?? null);
    text('systemPrompt', llmA?.systemPrompt ?? '', llmB?.systemPrompt ?? '');
    value(
      'temperature',
      llmA ? llmA.temperature.toFixed(1) : null,
      llmB ? llmB.temperature.toFixed(1) : null,
    );
    value(
      'maxTokens',
      llmA ? llmA.maxTokens.toLocaleString('en-GB') : null,
      llmB ? llmB.maxTokens.toLocaleString('en-GB') : null,
    );
    value(
      'dailyBudgetPence',
      llmA ? formatPence(llmA.dailyBudgetPence) : null,
      llmB ? formatPence(llmB.dailyBudgetPence) : null,
    );
    value(
      'maxToolCalls',
      llmA?.maxToolCalls === undefined ? null : String(llmA.maxToolCalls),
      llmB?.maxToolCalls === undefined ? null : String(llmB.maxToolCalls),
    );
    const onOff = (on: boolean | undefined) => (on === undefined ? null : on ? 'On' : 'Off');
    value('handoffOnFailure', onOff(llmA?.handoffOnFailure), onOff(llmB?.handoffOnFailure));
    value(
      'voice',
      llmA ? (llmA.voice?.name ?? 'Custom') : null,
      llmB ? (llmB.voice?.name ?? 'Custom') : null,
    );
    const styleA = llmA?.replyStyle;
    const styleB = llmB?.replyStyle;
    value(
      'replyStyle.tone',
      styleA ? REPLY_TONE_LABELS[styleA.tone] : null,
      styleB ? REPLY_TONE_LABELS[styleB.tone] : null,
    );
    value(
      'replyStyle.length',
      styleA ? REPLY_LENGTH_LABELS[styleA.length] : null,
      styleB ? REPLY_LENGTH_LABELS[styleB.length] : null,
    );
    value(
      'replyStyle.format',
      styleA ? REPLY_FORMAT_LABELS[styleA.format] : null,
      styleB ? REPLY_FORMAT_LABELS[styleB.format] : null,
    );
    value('replyStyle.signOff', shown(styleA?.signOff), shown(styleB?.signOff));
    text('replyStyle.instructions', styleA?.instructions ?? '', styleB?.instructions ?? '');
    // D-231 settings.
    value(
      'replyStyle.language',
      styleA ? REPLY_LANGUAGE_LABELS[styleA.language] : null,
      styleB ? REPLY_LANGUAGE_LABELS[styleB.language] : null,
    );
    value(
      'replyStyle.spelling',
      styleA ? REPLY_SPELLING_LABELS[styleA.spelling] : null,
      styleB ? REPLY_SPELLING_LABELS[styleB.spelling] : null,
    );
    value(
      'replyStyle.emoji',
      styleA ? REPLY_EMOJI_LABELS[styleA.emoji] : null,
      styleB ? REPLY_EMOJI_LABELS[styleB.emoji] : null,
    );
    value(
      'replyStyle.dateFormat',
      styleA ? REPLY_DATE_FORMAT_LABELS[styleA.dateFormat] : null,
      styleB ? REPLY_DATE_FORMAT_LABELS[styleB.dateFormat] : null,
    );
    const lines = (list: readonly string[] | undefined) => (list ?? []).join('\n');
    text('replyStyle.wordsToUse', lines(styleA?.wordsToUse), lines(styleB?.wordsToUse));
    text('replyStyle.wordsToAvoid', lines(styleA?.wordsToAvoid), lines(styleB?.wordsToAvoid));
    const examples = (list: readonly string[] | undefined) => (list ?? []).join('\n---\n');
    text('replyStyle.examples', examples(styleA?.examples), examples(styleB?.examples));
  }
  if (before.kind === 'jev' || after.kind === 'jev') {
    const empty: JevRules = { rules: [], otherwise: null };
    const changes = ruleChanges(
      before.kind === 'jev' ? before.rules : empty,
      after.kind === 'jev' ? after.rules : empty,
    );
    if (changes.length > 0) {
      entries.push({ kind: 'rules', key: 'rules', label: AGENT_SETTING_LABELS.rules, changes });
    }
  }
  const nameOf = (refs: readonly { id: string; name: string }[][]) => {
    const names = new Map(refs.flat().map((r) => [r.id, r.name] as const));
    return (id: string) => names.get(id) ?? id;
  };
  for (const key of ['contracts', 'knowledge'] as const) {
    const entry = listEntry(
      key,
      before[key].map((r) => r.id),
      after[key].map((r) => r.id),
      nameOf([after[key], before[key]]),
    );
    if (entry) entries.push(entry);
  }
  const subscribes = listEntry('subscribes', before.subscribes, after.subscribes, (id) => id);
  if (subscribes) entries.push(subscribes);

  const extras = new Set(
    [...Object.keys(before), ...Object.keys(after)].filter((key) => !KNOWN_KEYS.has(key)),
  );
  for (const key of [...extras].sort()) {
    const a = (before as Record<string, unknown>)[key];
    const b = (after as Record<string, unknown>)[key];
    const ja = a === undefined ? null : stableJson(a);
    const jb = b === undefined ? null : stableJson(b);
    if (ja !== jb) entries.push({ kind: 'value', key, label: key, before: ja, after: jb });
  }
  return entries;
}

// ---------------------------------------------------------------------------------------------
// History labels and inputs

/** What made a version, as the History tab says it. */
export function agentVersionLabel(version: {
  change: AgentVersionChange;
  restoredFrom: number | null;
  sourceName: string | null;
}): string {
  if (version.change === 'restored' && version.restoredFrom !== null) {
    return `Restored from version ${version.restoredFrom}`;
  }
  if (version.change === 'duplicated') {
    return `Duplicated from ${version.sourceName ?? 'another agent'}`;
  }
  return AGENT_VERSION_COPY.changeLabels[version.change];
}

/** `Copy of {name}` within the 80-character name limit; `n` above 1 adds ` (n)`. */
export function copyOfName(name: string, n = 1): string {
  const suffix = n > 1 ? ` (${n})` : '';
  const room = AGENT_LIMITS.nameMax - AGENT_VERSION_COPY.copyPrefix.length - suffix.length;
  return `${AGENT_VERSION_COPY.copyPrefix}${name.slice(0, room).trim()}${suffix}`;
}

/** Restore an earlier version (History tab): a new version with its configuration. */
export const restoreAgentVersionSchema = z.strictObject({
  version: z.number().int().min(1),
  /** ISO 8601 `updated_at` the page was showing (D-120 optimistic concurrency). */
  expectedUpdatedAt: z.string().min(1).max(40),
  note: agentVersionNoteSchema.optional(),
  /** FR-32: the restore grants a high-risk contract again. */
  confirmHighRisk: z.boolean().optional(),
});
export type RestoreAgentVersionInput = z.input<typeof restoreAgentVersionSchema>;

/** Duplicate an agent or a Jev (D-262): its configuration, and what else to copy. */
export const duplicateAgentSchema = z.strictObject({
  name: agentNameSchema,
  copyKnowledge: z.boolean(),
  copyContracts: z.boolean(),
  copySubscriptions: z.boolean(),
  /** FR-32: the copy is granted a high-risk contract. */
  confirmHighRisk: z.boolean().optional(),
});
export type DuplicateAgentInput = z.input<typeof duplicateAgentSchema>;
