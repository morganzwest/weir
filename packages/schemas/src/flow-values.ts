// Values a template field can read, with their types (T5.3 value picker, T5.4 validation; SPEC
// §6.3 `Template`, D-97, D-153).
//
// One module answers three questions for the builder's value picker and for `validateFlow`:
// - which settings of a step take a template, and what type of value each expects;
// - which sources a step can read (the trigger event, the steps upstream of it, the run) and which
//   typed fields each source offers (from the trigger contract, the agent's output schema, or the
//   fixed output shape of each built-in step type);
// - whether a referenced field exists and fits the setting it is used in.
// Templates stay exactly as stored (`{{ steps["Name"].field }}`): nothing here changes how the
// engine renders them. Everything is pure and names paths and steps only, never values.

import { humaniseKey } from './approval-inbox';
import { type FlowDraft, NODE_ID_PATTERN } from './flow';
import { upstreamNodeIds } from './flow-graph';
import { type DataPath, formatPath, ITEM_TEMPLATE_ROOTS, type PathSegment } from './flow-path';
import { parseTemplate } from './flow-template';
import { JEV_NAME_PATTERN } from './jev-api';

// ---------------------------------------------------------------------------------------------
// Types

/** The type of a value a source offers. `unknown` means the shape is not declared. */
export const VALUE_TYPES = [
  'text',
  'number',
  'integer',
  'boolean',
  'datetime',
  'date',
  'time',
  'enum',
  'object',
  'array',
  'unknown',
] as const;
export type ValueType = (typeof VALUE_TYPES)[number];

/**
 * The type a setting expects. `text` is free text (any scalar is written as text); `json` takes
 * any value, objects included (http body, record fields, emit data without a contract).
 */
export const SETTING_TYPES = [
  'text',
  'json',
  'number',
  'integer',
  'boolean',
  'datetime',
  'date',
  'time',
  'enum',
  /** D-247: a For each step's list. */
  'list',
] as const;
export type SettingType = (typeof SETTING_TYPES)[number];

/** Labels used in the picker ("3 numbers", "# number") and in messages. */
export const VALUE_TYPE_LABELS: Readonly<
  Record<ValueType | SettingType, { one: string; many: string }>
> = {
  text: { one: 'text', many: 'text values' },
  json: { one: 'any value', many: 'values' },
  number: { one: 'number', many: 'numbers' },
  integer: { one: 'whole number', many: 'whole numbers' },
  boolean: { one: 'yes or no', many: 'yes or no values' },
  datetime: { one: 'date and time', many: 'dates and times' },
  date: { one: 'date', many: 'dates' },
  time: { one: 'time', many: 'times' },
  enum: { one: 'choice', many: 'choices' },
  object: { one: 'object', many: 'objects' },
  array: { one: 'list', many: 'lists' },
  list: { one: 'list', many: 'lists' },
  unknown: { one: 'unknown type', many: 'values of unknown type' },
};

const SCALARS: readonly ValueType[] = [
  'text',
  'number',
  'integer',
  'boolean',
  'datetime',
  'date',
  'time',
  'enum',
];

export type Fit = 'fits' | 'no' | 'unknown';

/**
 * Whether a value of type `value` may be used in a setting of type `setting` (D-153):
 * - free text takes any scalar (numbers and dates are written as text), never an object or list;
 * - `json` takes anything;
 * - a number takes a number or an integer; an integer takes only an integer;
 * - booleans, dates, date-times, times and choices take only their own type;
 * - a value of unknown type is `unknown`: allowed, never reported as an error.
 */
export function valueFits(value: ValueType, setting: SettingType): Fit {
  if (value === 'unknown') return 'unknown';
  if (setting === 'json') return 'fits';
  if (setting === 'text') return SCALARS.includes(value) ? 'fits' : 'no';
  if (setting === 'number') return value === 'number' || value === 'integer' ? 'fits' : 'no';
  if (setting === 'list') return value === 'array' ? 'fits' : 'no';
  return value === setting ? 'fits' : 'no';
}

const capitalise = (text: string) => text.charAt(0).toUpperCase() + text.slice(1);

/** Why a value cannot be used, for example "Text can't go into a number field". */
export const misfitReason = (value: ValueType, setting: SettingType): string =>
  `${capitalise(VALUE_TYPE_LABELS[value].one)} can't go into a ${VALUE_TYPE_LABELS[setting].one} field`;

// ---------------------------------------------------------------------------------------------
// Fields

/** One field a source offers. `segments` are relative to the source root. */
export interface ValueField {
  readonly segments: readonly PathSegment[];
  /** Plain label, nested shown as "Data › Amount". */
  readonly label: string;
  readonly type: ValueType;
  /** Allowed values of a choice. */
  readonly options?: readonly string[];
  /** An example from the schema, when it has one. */
  readonly example?: unknown;
}

/** A contract field as stored (FR-30): name, type, optional format and options, and (D-221) an
 * object's own fields. */
export interface ContractFieldLike {
  readonly name: string;
  readonly type: string;
  readonly format?: string | undefined;
  readonly options?: readonly string[] | undefined;
  readonly fields?: readonly ContractFieldLike[] | undefined;
  /** Whether the field must be given (D-245 called-flow inputs). */
  readonly required?: boolean | undefined;
}

/** A key as a plain label: "reservationId" to "Reservation ID"; an index as "Item 1". */
export const fieldLabel = (key: string | number): string =>
  typeof key === 'number' ? `Item ${key + 1}` : humaniseKey(key) || key;

const joinLabel = (prefix: string, key: string | number) =>
  prefix === '' ? fieldLabel(key) : `${prefix} › ${fieldLabel(key)}`;

function contractFieldType(field: ContractFieldLike): ValueType {
  switch (field.type) {
    case 'number':
      return 'number';
    case 'boolean':
      return 'boolean';
    case 'enum':
      return 'enum';
    case 'list':
      return 'array';
    case 'object':
      return 'object';
    case 'string':
      if (field.format === 'date') return 'date';
      if (field.format === 'time') return 'time';
      if (field.format === 'date-time') return 'datetime';
      return 'text';
    default:
      return 'unknown';
  }
}

/** The setting type of a contract field (emit data mapped to a contract). */
export function contractFieldSettingType(field: ContractFieldLike): SettingType {
  const type = contractFieldType(field);
  return type === 'unknown' || type === 'object' || type === 'array' ? 'json' : type;
}

/**
 * Fields of a contract (FR-30), under `prefix` (for example `data`). An object field is offered
 * itself and with its own fields (D-221); a list is one value.
 */
export function fieldsFromContract(
  fields: readonly ContractFieldLike[],
  prefix: readonly PathSegment[] = [],
  labelPrefix = '',
): ValueField[] {
  return fields.flatMap((field) => {
    const segments = [...prefix, field.name];
    const label = joinLabel(labelPrefix, field.name);
    const own: ValueField = {
      segments,
      label,
      type: contractFieldType(field),
      ...(field.options ? { options: [...field.options] } : {}),
    };
    return field.type === 'object' && field.fields
      ? [own, ...fieldsFromContract(field.fields, segments, label)]
      : [own];
  });
}

const isRecord = (value: unknown): value is Record<string, unknown> =>
  value !== null && typeof value === 'object' && !Array.isArray(value);

function jsonSchemaType(schema: Record<string, unknown>): ValueType {
  const raw = schema.type;
  const type = Array.isArray(raw) ? raw.find((t) => t !== 'null') : raw;
  if (Array.isArray(schema.enum) && (type === undefined || type === 'string')) return 'enum';
  switch (type) {
    case 'string':
      if (schema.format === 'date-time') return 'datetime';
      if (schema.format === 'date') return 'date';
      if (schema.format === 'time') return 'time';
      return 'text';
    case 'number':
      return 'number';
    case 'integer':
      return 'integer';
    case 'boolean':
      return 'boolean';
    case 'array':
      return 'array';
    case 'object':
      return 'object';
    default:
      return isRecord(schema.properties) ? 'object' : 'unknown';
  }
}

const MAX_DEPTH = 6;

/**
 * Fields of a JSON Schema object (agent output schemas, response schemas): every property, nested
 * objects included (the object itself and its properties). Arrays and untyped values are leaves.
 */
export function fieldsFromJsonSchema(
  schema: unknown,
  prefix: readonly PathSegment[] = [],
  labelPrefix = '',
  depth = 0,
): ValueField[] {
  if (!isRecord(schema) || !isRecord(schema.properties) || depth > MAX_DEPTH) return [];
  const out: ValueField[] = [];
  for (const [key, child] of Object.entries(schema.properties)) {
    if (!isRecord(child)) continue;
    const segments = [...prefix, key];
    const label = joinLabel(labelPrefix, key);
    const type = jsonSchemaType(child);
    const example = Array.isArray(child.examples) ? child.examples[0] : child.example;
    out.push({
      segments,
      label,
      type,
      ...(type === 'enum' && Array.isArray(child.enum)
        ? { options: child.enum.filter((v): v is string => typeof v === 'string') }
        : {}),
      ...(example === undefined ? {} : { example }),
    });
    if (type === 'object') out.push(...fieldsFromJsonSchema(child, segments, label, depth + 1));
  }
  return out;
}

// ---------------------------------------------------------------------------------------------
// Sources

export type ValueSourceGroup = 'trigger' | 'steps' | 'run' | 'item';

/** Something a template can read: the trigger event, one step's output, or the run. */
export interface ValueSource {
  /** `trigger`, `run`, or the step's node ID. */
  readonly id: string;
  readonly group: ValueSourceGroup;
  /** The node, for steps and the trigger. */
  readonly nodeId?: string;
  readonly nodeType?: string;
  readonly name: string;
  /** The path the fields are relative to: `event`, `run` or `steps["Name"]`. */
  readonly root: DataPath;
  readonly fields: readonly ValueField[];
  /**
   * Prefixes under which undeclared fields may exist (their type is unknown), for example `body`
   * of an HTTP response or `[]` for a code step's whole output.
   */
  readonly open: readonly (readonly PathSegment[])[];
}

/** What the sources need besides the draft. */
export interface ValueSchemaContext {
  /** Fields of the trigger contract's live version; absent means the event data is undeclared. */
  readonly triggerFields?: readonly ContractFieldLike[] | undefined;
  /** Fields of the contract named `event` (emit data typing), when it is one. */
  readonly contractFields?: (event: string) => readonly ContractFieldLike[] | undefined;
  /**
   * D-245: the input fields of a flow a Run flow or For each step calls (its flow trigger's
   * fields, or its contract's), when they are known.
   */
  readonly calledFlowFields?: (flowId: string) => readonly ContractFieldLike[] | undefined;
}

type DraftNode = FlowDraft['nodes'][number];

const f = (
  key: string,
  type: ValueType,
  extra: Partial<Pick<ValueField, 'options' | 'label'>> = {},
): ValueField => ({ segments: [key], label: extra.label ?? fieldLabel(key), type, ...extra });

/** Event fields offered besides `data` (SPEC §6.2). */
const EVENT_FIELDS: readonly ValueField[] = [
  f('id', 'text', { label: 'Event ID' }),
  f('name', 'text', { label: 'Event name' }),
  f('ts', 'datetime', { label: 'Received at' }),
  f('correlationId', 'text'),
  f('causationId', 'text'),
  f('hop', 'integer'),
  f('test', 'boolean'),
  f('contractId', 'text'),
  f('contractVersion', 'integer'),
  f('idempotencyKey', 'text'),
  f('source', 'object'),
  f('meta', 'object'),
];

/** Run fields (D-97 `run`). */
export const RUN_VALUE_FIELDS: readonly ValueField[] = [
  f('id', 'text', { label: 'Run ID' }),
  f('startedAt', 'datetime'),
  f('test', 'boolean', { label: 'Test run' }),
  f('correlationId', 'text'),
  f('flowId', 'text', { label: 'Flow ID' }),
  f('flowVersion', 'integer'),
  f('hop', 'integer'),
];

/** The trigger event's fields: `data.*` from the contract (or undeclared), then the envelope. */
export function triggerSource(draft: FlowDraft, ctx: ValueSchemaContext = {}): ValueSource {
  const trigger = draft.nodes.find((n) => n.type === 'trigger');
  const data = ctx.triggerFields;
  return {
    id: 'trigger',
    group: 'trigger',
    ...(trigger ? { nodeId: trigger.id, nodeType: 'trigger' } : {}),
    name: trigger?.name ?? 'Trigger',
    root: { root: 'event', segments: [] },
    fields: [
      { segments: ['data'], label: 'Data', type: 'object' },
      ...(data ? fieldsFromContract(data, ['data'], 'Data') : []),
      ...EVENT_FIELDS,
    ],
    open: [['source'], ['meta'], ...(data ? [] : [['data']])],
  };
}

/**
 * D-247: the list item a For each child is for. Its shape is not declared: the whole item
 * (`{{ item }}`, for a list of IDs) or any path below it (`{{ item.unitId }}`).
 */
export const itemSource = (): ValueSource => ({
  id: 'item',
  group: 'item',
  name: 'Each item',
  root: { root: 'item', segments: [] },
  fields: [{ segments: [], label: 'The whole item', type: 'unknown' }],
  open: [[]],
});

/** The output of a child run as a Run flow step reports it (D-244, D-246). */
const CHILD_RUN_FIELDS: readonly ValueField[] = [
  f('runId', 'text', { label: 'Run ID' }),
  f('status', 'enum', { options: ['completed', 'failed', 'cancelled', 'rejected'] }),
  { segments: ['output'], label: 'Output', type: 'unknown' },
  f('error', 'text'),
];

export const runSource = (): ValueSource => ({
  id: 'run',
  group: 'run',
  name: 'This run',
  root: { root: 'run', segments: [] },
  fields: RUN_VALUE_FIELDS,
  open: [],
});

/** The output fields of a step, by type (what each engine handler returns). */
export function stepOutputShape(node: DraftNode): {
  fields: ValueField[];
  open: PathSegment[][];
} {
  const { cfg } = node;
  switch (node.type) {
    case 'record': {
      const op = cfg.op;
      if (op === 'delete') return { fields: [f('deleted', 'boolean')], open: [] };
      const flag = op === 'create' ? 'created' : op === 'update' ? 'updated' : 'found';
      return { fields: [f(flag, 'boolean')], open: [[]] };
    }
    case 'http':
      return {
        fields: [
          f('status', 'integer', { label: 'Status code' }),
          f('headers', 'object'),
          { segments: ['body'], label: 'Body', type: 'unknown' },
          f('latencyMs', 'integer', { label: 'Latency (ms)' }),
        ],
        open: [['headers'], ['body']],
      };
    case 'message':
      return {
        fields: [f('delivered', 'boolean'), f('channel', 'text'), f('messageId', 'text')],
        open: [],
      };
    case 'code':
      return { fields: [], open: [[]] };
    case 'agent': {
      const decisions = Array.isArray(cfg.decisions)
        ? cfg.decisions.filter((d): d is string => typeof d === 'string')
        : [];
      return {
        fields: [
          f('decision', 'enum', { options: decisions }),
          f('reason', 'text'),
          f('text', 'text', { label: 'Reply text' }),
          ...fieldsFromJsonSchema(cfg.outputSchema),
        ],
        open: [],
      };
    }
    case 'knowledge':
      return {
        fields: [f('chunks', 'array'), f('mode', 'text'), f('sourceIds', 'array')],
        open: [['chunks'], ['sourceIds']],
      };
    case 'condition':
      return {
        fields: [
          f('result', 'boolean'),
          { segments: ['value'], label: 'Value', type: 'unknown' },
          f('op', 'text', { label: 'Comparison' }),
          { segments: ['expected'], label: 'Expected', type: 'unknown' },
        ],
        open: [['value'], ['expected']],
      };
    case 'delay':
      return { fields: [f('sleptUntil', 'datetime', { label: 'Slept until' })], open: [] };
    case 'wait':
      return {
        fields: [
          f('eventId', 'text', { label: 'Event ID' }),
          f('event', 'text', { label: 'Event name' }),
          f('correlationId', 'text'),
          f('receivedAt', 'datetime'),
          f('data', 'object'),
        ],
        open: [['data']],
      };
    case 'approval':
      return {
        fields: [
          f('decision', 'enum', { options: ['approved', 'rejected'] }),
          f('decidedBy', 'text'),
          f('decidedAt', 'datetime'),
          f('comment', 'text'),
          f('approvalId', 'text', { label: 'Approval ID' }),
          // D-314: the decided value of each editable field.
          ...approvalValueFields(cfg.fields),
        ],
        open: [],
      };
    case 'emit':
      return {
        fields: [
          f('eventId', 'text', { label: 'Event ID' }),
          f('event', 'text', { label: 'Event name' }),
          f('status', 'text'),
          f('hop', 'integer'),
          f('runIds', 'array', { label: 'Run IDs' }),
        ],
        open: [['runIds']],
      };
    case 'mcp': {
      // T7.10: the tool's structured result, typed by its output schema when it declares one.
      const fields = fieldsFromJsonSchema(cfg.outputSchema);
      return fields.length > 0 ? { fields, open: [] } : { fields: [], open: [[]] };
    }
    case 'subflow':
      // D-244: detached calls report the started run; waited calls how it finished.
      return cfg.mode === 'detach'
        ? {
            fields: [
              f('runId', 'text', { label: 'Run ID' }),
              f('status', 'enum', { options: ['started'] }),
            ],
            open: [],
          }
        : { fields: [...CHILD_RUN_FIELDS], open: [['output']] };
    case 'foreach':
      // D-247: one result per item, in list order, plus counts.
      return {
        fields: [
          f('items', 'array', { label: 'Results' }),
          f('total', 'integer'),
          f('completed', 'integer'),
          f('failed', 'integer'),
        ],
        open: [['items']],
      };
    case 'jev':
      // D-309: per question its answer and confidence, the model that answered, and usage.
      return { fields: jevOutputFields(cfg), open: [] };
    default:
      // The trigger, or a step type registered at runtime: its output is not declared.
      return { fields: [], open: [[]] };
  }
}

/** D-314: `values.<key>` of an approval step's editable fields, typed by the field type. */
function approvalValueFields(fields: unknown): ValueField[] {
  if (!Array.isArray(fields)) return [];
  const out: ValueField[] = [];
  for (const field of fields) {
    if (!isRecord(field) || typeof field.key !== 'string' || field.key === '') continue;
    const label = typeof field.label === 'string' && field.label.trim() ? field.label : field.key;
    out.push({
      segments: ['values', field.key],
      label: `Values › ${label}`,
      type: field.type === 'number' ? 'number' : 'text',
    });
  }
  if (out.length > 0) {
    out.unshift(f('values', 'object', { label: 'Values' }));
    out.push(f('edited', 'array', { label: 'Changed fields' }));
  }
  return out;
}

/**
 * D-309: what a Jev decision step outputs: per question `answers.<name>.noul|choice|score` and
 * `answers.<name>.confidence`, the `model` that answered, and `usage`.
 */
export function jevOutputFields(cfg: Readonly<Record<string, unknown>>): ValueField[] {
  const questions = Array.isArray(cfg.questions) ? cfg.questions : [];
  const fields: ValueField[] = [];
  for (const raw of questions) {
    if (!raw || typeof raw !== 'object') continue;
    const q = raw as Record<string, unknown>;
    if (typeof q.name !== 'string' || !JEV_NAME_PATTERN.test(q.name)) continue;
    const at = (key: string, type: ValueType, label: string, options?: string[]): ValueField => ({
      segments: ['answers', q.name as string, key],
      label: `${q.name} › ${label}`,
      type,
      ...(options ? { options } : {}),
    });
    if (q.type === 'choice') {
      const options =
        q.criteria && typeof q.criteria === 'object' ? Object.keys(q.criteria as object) : [];
      fields.push(at('choice', 'enum', 'Choice', options));
    } else if (q.type === 'score') {
      fields.push(at('score', 'integer', 'Score'));
    } else {
      fields.push(at('noul', 'number', 'Probability of yes'));
    }
    fields.push(at('confidence', 'number', 'Confidence'));
  }
  fields.push(
    { segments: ['model'], label: 'Model', type: 'text' },
    { segments: ['usage', 'tokensIn'], label: 'Usage › Tokens in', type: 'integer' },
    { segments: ['usage', 'tokensOut'], label: 'Usage › Tokens out', type: 'integer' },
    { segments: ['usage', 'costMicroPence'], label: 'Usage › Cost (micro-pence)', type: 'integer' },
  );
  return fields;
}

export const stepRoot = (name: string): DataPath => ({ root: 'steps', segments: [name] });

export function stepSource(node: DraftNode): ValueSource {
  const shape = stepOutputShape(node);
  return {
    id: node.id,
    group: 'steps',
    nodeId: node.id,
    nodeType: node.type,
    name: node.name,
    root: stepRoot(node.name),
    fields: shape.fields,
    open: shape.open,
  };
}

/**
 * Steps that run before `nodeId` (its ancestors in the graph), excluding the trigger, which is
 * read through `event`. Never downstream steps or other branches. Definition order.
 */
export function upstreamSteps(draft: FlowDraft, nodeId: string): DraftNode[] {
  const upstream = upstreamNodeIds(draft, nodeId);
  return draft.nodes.filter((n) => upstream.has(n.id) && n.type !== 'trigger');
}

/**
 * Every source a setting of `nodeId` can read: the trigger, the upstream steps and the run, and
 * (D-247) the list item for a For each step's inputs.
 */
export function valueSources(
  draft: FlowDraft,
  nodeId: string,
  ctx: ValueSchemaContext = {},
  options: { readonly item?: boolean } = {},
): ValueSource[] {
  return [
    ...(options.item ? [itemSource()] : []),
    triggerSource(draft, ctx),
    ...upstreamSteps(draft, nodeId).map(stepSource),
    runSource(),
  ];
}

const startsWith = (path: readonly PathSegment[], prefix: readonly PathSegment[]) =>
  prefix.length <= path.length && prefix.every((segment, i) => path[i] === segment);

export type FieldLookup =
  | { readonly kind: 'field'; readonly field: ValueField }
  | { readonly kind: 'unknown' }
  | { readonly kind: 'missing' };

/** Finds `segments` (relative to the source root) in a source. */
export function lookupField(source: ValueSource, segments: readonly PathSegment[]): FieldLookup {
  if (segments.length === 0)
    return { kind: 'field', field: { segments: [], label: source.name, type: 'object' } };
  const exact = source.fields.find(
    (field) => field.segments.length === segments.length && startsWith(segments, field.segments),
  );
  if (exact) return { kind: 'field', field: exact };
  if (source.open.some((prefix) => startsWith(segments, prefix))) return { kind: 'unknown' };
  // Below a declared list or an untyped value: the shape is not declared.
  const parent = source.fields.find(
    (field) =>
      field.segments.length < segments.length &&
      startsWith(segments, field.segments) &&
      (field.type === 'array' || field.type === 'unknown'),
  );
  return parent ? { kind: 'unknown' } : { kind: 'missing' };
}

/** The full template path of a field, for example `steps["Refund agent"].amount`. */
export const fieldPath = (source: ValueSource, field: Pick<ValueField, 'segments'>): DataPath => ({
  root: source.root.root,
  segments: [...source.root.segments, ...field.segments],
});

/** The placeholder a picked field is stored as, for example `{{ event.data.amount }}`. */
export const placeholderFor = (path: DataPath): string => `{{ ${formatPath(path)} }}`;

/** Chip text, for example "Trigger › Data › Amount" or "Refund agent › Amount". */
export function chipLabel(path: DataPath, triggerLabel = 'Trigger'): string {
  const rest = (from: number) =>
    path.segments
      .slice(from)
      .map((s) => fieldLabel(s))
      .join(' › ');
  if (path.root === 'event') return [triggerLabel, rest(0)].filter(Boolean).join(' › ');
  if (path.root === 'run') return ['This run', rest(0)].filter(Boolean).join(' › ');
  if (path.root === 'item') return ['Each item', rest(0)].filter(Boolean).join(' › ');
  const [name] = path.segments;
  return [String(name ?? 'Step'), rest(1)].filter(Boolean).join(' › ');
}

// ---------------------------------------------------------------------------------------------
// Template settings of a step

/** A setting of a step that takes a template. `key` is its path under `cfg`. */
export interface TemplateSetting {
  readonly key: string;
  readonly label: string;
  readonly type: SettingType;
  readonly value: string;
  /** D-247: the setting may also read `{{ item }}` (a For each step's inputs). */
  readonly item?: true;
}

const text = (value: unknown): string | null => (typeof value === 'string' ? value : null);

function mapSettings(
  map: unknown,
  prefix: string,
  label: (key: string) => string,
  type: (key: string) => SettingType,
  item = false,
): TemplateSetting[] {
  if (!isRecord(map)) return [];
  return Object.entries(map).flatMap(([key, value]) =>
    typeof value === 'string'
      ? [
          {
            key: `${prefix}.${key}`,
            label: label(key),
            type: type(key),
            value,
            ...(item ? { item: true as const } : {}),
          },
        ]
      : [],
  );
}

/** The type a setting of a step expects, by its cfg key (`fields.x`, `data.amount`, `url`). */
export function settingTypeOf(
  node: Pick<DraftNode, 'type' | 'cfg'>,
  key: string,
  ctx: ValueSchemaContext = {},
): SettingType {
  const [head, ...rest] = key.split('.');
  const sub = rest.join('.');
  switch (node.type) {
    case 'record':
      return head === 'fields' ? 'json' : 'text';
    case 'http':
      return head === 'body' ? 'json' : 'text';
    case 'delay':
      return 'json';
    case 'emit': {
      if (head !== 'data') return 'text';
      const event = text(node.cfg.event);
      const field = event ? ctx.contractFields?.(event)?.find((c) => c.name === sub) : undefined;
      return field ? contractFieldSettingType(field) : 'json';
    }
    case 'mcp': {
      if (head !== 'args') return 'text';
      const property = isRecord(node.cfg.inputSchema)
        ? (node.cfg.inputSchema.properties as Record<string, unknown> | undefined)?.[sub]
        : undefined;
      return mcpArgumentSettingType(property);
    }
    case 'subflow':
    case 'foreach': {
      if (head === 'items') return 'list';
      if (head !== 'input') return 'text';
      const flowId = text(node.cfg.flowId);
      const field = flowId
        ? ctx.calledFlowFields?.(flowId)?.find((c) => c.name === sub)
        : undefined;
      return field ? contractFieldSettingType(field) : 'json';
    }
    default:
      return 'text';
  }
}

/** The setting type of an MCP tool argument from its JSON Schema property (T7.10). */
function mcpArgumentSettingType(property: unknown): SettingType {
  if (!isRecord(property)) return 'json';
  switch (jsonSchemaType(property)) {
    case 'text':
      return 'text';
    case 'number':
      return 'number';
    case 'integer':
      return 'integer';
    case 'boolean':
      return 'boolean';
    case 'date':
      return 'date';
    case 'datetime':
      return 'datetime';
    case 'time':
      return 'time';
    case 'enum':
      return 'enum';
    default:
      return 'json';
  }
}

/** Every template setting of a step with its current value (empty values included). */
export function templateSettings(node: DraftNode, ctx: ValueSchemaContext = {}): TemplateSetting[] {
  const { cfg } = node;
  const one = (key: string, label: string): TemplateSetting[] => {
    const value = text(cfg[key]);
    return value === null ? [] : [{ key, label, type: settingTypeOf(node, key, ctx), value }];
  };
  switch (node.type) {
    case 'record':
      return [
        ...one('key', 'Record key'),
        ...mapSettings(
          cfg.fields,
          'fields',
          (k) => `Field ${k}`,
          () => 'json',
        ),
      ];
    case 'http':
      return [
        ...one('url', 'URL'),
        ...mapSettings(
          cfg.headers,
          'headers',
          (k) => `Header ${k}`,
          () => 'text',
        ),
        ...one('body', 'Body template'),
      ];
    case 'message':
      return [...one('to', 'To'), ...one('template', 'Message')];
    case 'knowledge':
      return one('query', 'Query');
    case 'approval':
      return [
        ...one('title', 'Title in the inbox'),
        ...one('details', 'Details'),
        // D-314: each editable field's prefilled value.
        ...(Array.isArray(cfg.fields) ? cfg.fields : []).flatMap((field, i): TemplateSetting[] =>
          isRecord(field) && typeof field.value === 'string'
            ? [
                {
                  key: `fields.${i}.value`,
                  label: `Value of ${typeof field.label === 'string' && field.label.trim() ? field.label : `field ${i + 1}`}`,
                  type: 'text',
                  value: field.value,
                },
              ]
            : [],
        ),
      ];
    case 'delay':
      return one('duration', 'Wait for');
    case 'emit':
      return mapSettings(
        cfg.data,
        'data',
        (k) => `Data ${k}`,
        (k) => settingTypeOf(node, `data.${k}`, ctx),
      );
    case 'mcp':
      return mapSettings(
        cfg.args,
        'args',
        (k) => `Argument ${k}`,
        (k) => settingTypeOf(node, `args.${k}`, ctx),
      );
    case 'subflow':
      return mapSettings(
        cfg.input,
        'input',
        (k) => `Input ${k}`,
        (k) => settingTypeOf(node, `input.${k}`, ctx),
      );
    case 'foreach':
      return [
        ...one('items', 'List'),
        ...mapSettings(
          cfg.input,
          'input',
          (k) => `Input ${k}`,
          (k) => settingTypeOf(node, `input.${k}`, ctx),
          true,
        ),
      ];
    default:
      return [];
  }
}

// ---------------------------------------------------------------------------------------------
// Reference problems (validateFlow rules, D-153)

export const TEMPLATE_REFERENCE_CODES = [
  'template_step_missing',
  'template_step_not_upstream',
  'template_field_missing',
  'template_type_mismatch',
] as const;
export type TemplateReferenceCode = (typeof TEMPLATE_REFERENCE_CODES)[number];

export const TEMPLATE_REFERENCE_COPY = {
  stepMissing: (setting: string, path: string, step: string) =>
    `${setting} reads ${path}, but there is no step named “${step}”. Pick another value.`,
  notUpstream: (setting: string, path: string, step: string) =>
    `${setting} reads ${path}, but “${step}” does not run before this step. Pick another value.`,
  fieldMissing: (setting: string, path: string, source: string) =>
    `${setting} reads ${path}, which ${source} does not have. Pick another value.`,
  typeMismatch: (setting: string, path: string, value: ValueType, type: SettingType) =>
    `${setting} needs a ${VALUE_TYPE_LABELS[type].one}, but ${path} is ${VALUE_TYPE_LABELS[value].one}.`,
} as const;

/** One broken reference in one setting of one step. */
export interface TemplateReferenceProblem {
  readonly code: TemplateReferenceCode;
  readonly message: string;
  readonly nodeId: string;
  /** The setting's cfg key, for example `data.amount`. */
  readonly setting: string;
  /** The referenced path as written (canonical form). */
  readonly path: string;
  /** For step references: the step name the path reads. */
  readonly stepName?: string;
}

/** Resolves one referenced path from a step's point of view. */
export function resolveReference(
  draft: FlowDraft,
  nodeId: string,
  path: DataPath,
  ctx: ValueSchemaContext = {},
):
  | { readonly kind: 'step_missing'; readonly stepName: string }
  | { readonly kind: 'not_upstream'; readonly stepName: string }
  | { readonly kind: 'field_missing'; readonly source: ValueSource }
  | { readonly kind: 'ok'; readonly source: ValueSource; readonly type: ValueType } {
  let source: ValueSource;
  let relative: readonly PathSegment[];
  if (path.root === 'steps') {
    const [name] = path.segments;
    const stepName = String(name ?? '');
    const named = draft.nodes.filter((n) => n.name === stepName);
    if (named.length === 0) return { kind: 'step_missing', stepName };
    const upstream = upstreamNodeIds(draft, nodeId);
    const node = named.find((n) => upstream.has(n.id) && n.type !== 'trigger');
    if (!node) return { kind: 'not_upstream', stepName };
    source = stepSource(node);
    relative = path.segments.slice(1);
  } else if (path.root === 'run') {
    source = runSource();
    relative = path.segments;
  } else if (path.root === 'item') {
    source = itemSource();
    relative = path.segments;
    // The whole item: any value, like the paths below it.
    if (relative.length === 0) return { kind: 'ok', source, type: 'unknown' };
  } else {
    source = triggerSource(draft, ctx);
    relative = path.segments;
  }
  const found = lookupField(source, relative);
  if (found.kind === 'missing') return { kind: 'field_missing', source };
  return { kind: 'ok', source, type: found.kind === 'field' ? found.field.type : 'unknown' };
}

/**
 * Broken template references of every step (D-153): a step that does not exist, a step that does
 * not run before the reader, a field the source does not have and a value whose type does not fit
 * the setting. References into undeclared output (code steps, HTTP bodies) are never reported.
 * Templates that cannot be read are left to the definition schema.
 */
export function templateReferenceProblems(
  draft: FlowDraft,
  ctx: ValueSchemaContext = {},
): TemplateReferenceProblem[] {
  const out: TemplateReferenceProblem[] = [];
  for (const node of draft.nodes) {
    if (!NODE_ID_PATTERN.test(node.id)) continue;
    for (const setting of templateSettings(node, ctx)) {
      if (!setting.value.includes('{{')) continue;
      const parsed = parseTemplate(setting.value, setting.item ? ITEM_TEMPLATE_ROOTS : undefined);
      if (!parsed.ok) continue;
      const seen = new Set<string>();
      for (const part of parsed.template.parts) {
        if (part.kind !== 'path') continue;
        const pathText = formatPath(part.path);
        if (seen.has(pathText)) continue;
        seen.add(pathText);
        const base = { nodeId: node.id, setting: setting.key, path: pathText };
        const resolved = resolveReference(draft, node.id, part.path, ctx);
        switch (resolved.kind) {
          case 'step_missing':
            out.push({
              ...base,
              code: 'template_step_missing',
              stepName: resolved.stepName,
              message: TEMPLATE_REFERENCE_COPY.stepMissing(
                setting.label,
                pathText,
                resolved.stepName,
              ),
            });
            break;
          case 'not_upstream':
            out.push({
              ...base,
              code: 'template_step_not_upstream',
              stepName: resolved.stepName,
              message: TEMPLATE_REFERENCE_COPY.notUpstream(
                setting.label,
                pathText,
                resolved.stepName,
              ),
            });
            break;
          case 'field_missing':
            out.push({
              ...base,
              code: 'template_field_missing',
              ...(resolved.source.group === 'steps' ? { stepName: resolved.source.name } : {}),
              message: TEMPLATE_REFERENCE_COPY.fieldMissing(
                setting.label,
                pathText,
                resolved.source.group === 'steps'
                  ? `“${resolved.source.name}”`
                  : resolved.source.group === 'run'
                    ? 'the run'
                    : resolved.source.group === 'item'
                      ? 'the item'
                      : 'the trigger event',
              ),
            });
            break;
          case 'ok':
            if (valueFits(resolved.type, setting.type) === 'no') {
              out.push({
                ...base,
                code: 'template_type_mismatch',
                message: TEMPLATE_REFERENCE_COPY.typeMismatch(
                  setting.label,
                  pathText,
                  resolved.type,
                  setting.type,
                ),
              });
            }
            break;
        }
      }
    }
  }
  return out;
}
