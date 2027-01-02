// Inspector form schemas (T5.3, SPEC §6.3, prototype build-pages §3.5, D-150). Each step type has a
// form shape the controls edit (strings for numbers, comma lists and key/value rows) and a mapping
// to and from the node's cfg. The cfg is checked with the SAME zod schema publish uses
// (`NODE_CONFIG_SCHEMAS`), so a field error in the inspector is exactly what publish would refuse.
// The draft keeps whatever was typed (FR-65); only the inline messages say what is wrong.

import {
  APPROVAL_FIELD_TYPES,
  type ApprovalFieldType,
  type FlowDraftNode,
  type FlowEdge,
  HUBSPOT_CHANNEL_KIND_LABELS,
  type HubspotSendConnection,
  isHubspotSendChannel,
  methodChangesData,
  NODE_CONFIG_SCHEMAS,
  type NodeType,
  parseCron,
  TRIGGER_KINDS,
  type TriggerKind,
  upstreamNodeIds,
} from '@weir/schemas';
import {
  type DraftQuestion,
  newDraftQuestion,
  questionFromDraft,
  questionToDraft,
} from '../agents/decision-agents';
import type { CatalogFlow, InspectorCatalog } from './inspector-catalog';

/** Same as `BuilderNode` in registry.ts, which imports this file. */
type BuilderNode = FlowDraftNode;

type Cfg = Record<string, unknown>;

/** One row of a key/value editor (http headers, record fields, emit data). */
export interface KeyValueRow {
  key: string;
  value: string;
}

export interface TriggerForm {
  kind: string;
  name: string;
  contractId: string;
  cron: string;
  filter: string;
}
interface RecordForm {
  connector: string;
  op: string;
  object: string;
  key: string;
  fields: KeyValueRow[];
  /** ADR 0009: what the step returns when a test run simulates it. */
  sampleResponse: string;
  retries: string;
}
interface HttpForm {
  method: string;
  url: string;
  connectionId: string;
  headers: KeyValueRow[];
  body: string;
  sampleResponse: string;
  retries: string;
}
interface MessageForm {
  channel: string;
  to: string;
  template: string;
  /** D-211: the guest gets it, the agent never sees its text. */
  keepFromAgent: boolean;
  /** D-237: WhatsApp, SMS and email only; '' sends through the oldest connection with it. */
  hubspotConnectionId: string;
  /** D-237: '' replies from any of the connection's accounts on the channel. */
  channelAccountId: string;
  /** D-241: links to files in HubSpot, one per line (WhatsApp, SMS and email only). */
  attachments: string;
  retries: string;
}
interface CodeForm {
  source: string;
  timeoutMs: string;
  retries: string;
}
interface AgentForm {
  agentId: string;
  instruction: string;
  decisions: string;
  retries: string;
  /** D-222, D-231: this step's reply style; '' keeps the agent's. */
  styleTone: string;
  styleLength: string;
  styleFormat: string;
  styleLanguage: string;
  styleSpelling: string;
  styleEmoji: string;
  styleDateFormat: string;
  styleSignOff: string;
  styleInstructions: string;
  /** One per line; added to the agent's lists for this step. */
  styleWordsToUse: string;
  styleWordsToAvoid: string;
  /** Separated by a line with only `---`; replace the agent's examples for this step. */
  styleExamples: string;
}
interface KnowledgeForm {
  sourceIds: string[];
  query: string;
  topK: string;
}
export interface ConditionForm {
  stepNodeId: string;
  field: string;
  op: string;
  value: string;
}
interface DelayForm {
  duration: string;
}
interface WaitForm {
  event: string;
  match: string;
  timeout: string;
}
interface ApprovalForm {
  title: string;
  /** D-314: longer text for the approver (a template; blank for none). */
  details: string;
  /** D-314: editable fields, edited whole as one controlled list. */
  fields: DraftApprovalField[];
  role: string;
  sla: string;
}

/**
 * D-314: an approval field as the inspector edits it. `uid` keys the row; `min` and `max` are text
 * ('' for none) so a half-typed number survives.
 */
export interface DraftApprovalField {
  uid: string;
  key: string;
  label: string;
  type: ApprovalFieldType;
  value: string;
  required: boolean;
  min: string;
  max: string;
}
interface EmitForm {
  event: string;
  topic: string;
  data: KeyValueRow[];
}
/**
 * T7.10: the tool's arguments are flat fields `arg__<name>` (react-hook-form reads dots as
 * nesting), one per input schema property.
 */
interface McpForm {
  contract: string;
  retries: string;
  [arg: `${typeof MCP_ARG_PREFIX}${string}`]: string;
}
export const MCP_ARG_PREFIX = 'arg__';
/** D-278: a Hand off step's reason, summary and points (both points when none is unticked). */
interface HandoffForm {
  reason: string;
  summary: string;
  hubspot: boolean;
  teams: boolean;
}

/**
 * D-309: Jev decision. The questions are edited whole (one controlled list); `router` is the
 * name of the question that routes ('' for none) and `routerAtLeast` the per cent a yes needs.
 */
interface JevForm {
  state: string;
  questions: DraftQuestion[];
  router: string;
  routerAtLeast: string;
  retries: string;
}

/**
 * D-244: Run flow. The called flow's inputs are flat fields `input__<name>` (react-hook-form reads
 * dots as nesting), one per input field of the called flow plus any set that it no longer takes.
 */
interface SubflowForm {
  flowId: string;
  mode: string;
  onFailure: string;
  [input: `${typeof CALL_INPUT_PREFIX}${string}`]: string;
}
/** D-247: For each, with the same inputs as Run flow (which may also read the item). */
interface ForeachForm {
  items: string;
  flowId: string;
  concurrency: string;
  maxItems: string;
  onItemFailure: string;
  [input: `${typeof CALL_INPUT_PREFIX}${string}`]: string;
}
export const CALL_INPUT_PREFIX = 'input__';

export interface StepForms {
  trigger: TriggerForm;
  record: RecordForm;
  http: HttpForm;
  message: MessageForm;
  code: CodeForm;
  agent: AgentForm;
  knowledge: KnowledgeForm;
  condition: ConditionForm;
  delay: DelayForm;
  wait: WaitForm;
  approval: ApprovalForm;
  emit: EmitForm;
  mcp: McpForm;
  subflow: SubflowForm;
  foreach: ForeachForm;
  handoff: HandoffForm;
  jev: JevForm;
}

// ---------------------------------------------------------------------------------------------
// Value helpers

const str = (value: unknown): string =>
  typeof value === 'string' ? value : typeof value === 'number' ? String(value) : '';

const strings = (value: unknown): string[] =>
  Array.isArray(value) ? value.filter((v): v is string => typeof v === 'string') : [];

/** A number field: blank is "not set", a number is a number, anything else is kept as typed. */
export function numberOrRaw(value: string): number | string | undefined {
  const v = value.trim();
  if (v === '') return undefined;
  const n = Number(v);
  return Number.isFinite(n) ? n : v;
}

function rowsFromRecord(value: unknown): KeyValueRow[] {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) return [];
  return Object.entries(value as Cfg).map(([key, v]) => ({ key, value: str(v) }));
}

/** Rows to a record; fully blank rows are ignored and none at all means "not set". */
export function recordFromRows(rows: readonly KeyValueRow[]): Record<string, string> | undefined {
  const kept = rows.filter((row) => row.key.trim() !== '' || row.value !== '');
  if (kept.length === 0) return undefined;
  const out: Record<string, string> = {};
  for (const row of kept)
    Object.defineProperty(out, row.key.trim(), {
      value: row.value,
      enumerable: true,
      writable: true,
      configurable: true,
    });
  return out;
}

/** `approve_free, decline` to a list; blanks dropped. */
function splitList(value: string): string[] {
  return value
    .split(',')
    .map((part) => part.trim())
    .filter((part) => part !== '');
}

const withoutUndefined = (cfg: Cfg): Cfg =>
  Object.fromEntries(Object.entries(cfg).filter(([, v]) => v !== undefined));

// ---------------------------------------------------------------------------------------------
// cfg -> form

export function formFromCfg<T extends NodeType>(type: T, cfg: Cfg): StepForms[T] {
  const forms: { [K in NodeType]: () => StepForms[K] } = {
    trigger: () => ({
      kind: str(cfg.kind) || 'event',
      name: str(cfg.name),
      contractId: str(cfg.contractId),
      cron: str(cfg.cron),
      filter: str(cfg.filter),
    }),
    record: () => ({
      connector: str(cfg.connector),
      op: str(cfg.op),
      object: str(cfg.object),
      key: str(cfg.key),
      fields: rowsFromRecord(cfg.fields),
      sampleResponse: str(cfg.sampleResponse),
      retries: str(cfg.retries),
    }),
    http: () => ({
      method: str(cfg.method) || 'GET',
      url: str(cfg.url),
      connectionId: str(cfg.connectionId),
      headers: rowsFromRecord(cfg.headers),
      body: str(cfg.body),
      sampleResponse: str(cfg.sampleResponse),
      retries: str(cfg.retries),
    }),
    message: () => ({
      channel: str(cfg.channel) || 'conversation',
      to: str(cfg.to),
      template: str(cfg.template),
      keepFromAgent: cfg.keepFromAgent === true,
      hubspotConnectionId: str(cfg.hubspotConnectionId),
      channelAccountId: str(cfg.channelAccountId),
      attachments: Array.isArray(cfg.attachments) ? cfg.attachments.map(str).join('\n') : '',
      retries: str(cfg.retries),
    }),
    code: () => ({
      source: str(cfg.source),
      timeoutMs: str(cfg.timeoutMs),
      retries: str(cfg.retries),
    }),
    agent: () => {
      const style = isObject(cfg.replyStyle) ? cfg.replyStyle : {};
      return {
        agentId: str(cfg.agentId),
        instruction: str(cfg.instruction),
        decisions: strings(cfg.decisions).join(', '),
        retries: str(cfg.retries),
        styleTone: str(style.tone),
        styleLength: str(style.length),
        styleFormat: str(style.format),
        styleLanguage: str(style.language),
        styleSpelling: str(style.spelling),
        styleEmoji: str(style.emoji),
        styleDateFormat: str(style.dateFormat),
        styleSignOff: str(style.signOff),
        styleInstructions: str(style.instructions),
        styleWordsToUse: strings(style.wordsToUse).join('\n'),
        styleWordsToAvoid: strings(style.wordsToAvoid).join('\n'),
        styleExamples: strings(style.examples).join(`\n${EXAMPLE_SEPARATOR}\n`),
      };
    },
    knowledge: () => ({
      sourceIds: strings(cfg.sourceIds),
      query: str(cfg.query),
      topK: str(cfg.topK),
    }),
    condition: () => ({
      stepNodeId: str(cfg.stepNodeId),
      field: str(cfg.field),
      op: str(cfg.op) || 'eq',
      value: Array.isArray(cfg.value) ? strings(cfg.value).join(', ') : str(cfg.value),
    }),
    delay: () => ({ duration: str(cfg.duration) }),
    wait: () => ({
      event: str(cfg.event),
      match: str(cfg.match),
      timeout: asOption(str(cfg.timeout), WAIT_TIMEOUT_OPTIONS),
    }),
    approval: () => ({
      title: str(cfg.title),
      details: str(cfg.details),
      fields: (Array.isArray(cfg.fields) ? cfg.fields.filter(isObject) : []).map(
        (f): DraftApprovalField => ({
          uid: nextApprovalFieldUid(),
          key: str(f.key),
          label: str(f.label),
          type: (APPROVAL_FIELD_TYPES as readonly string[]).includes(str(f.type))
            ? (str(f.type) as ApprovalFieldType)
            : 'text',
          value: str(f.value),
          required: f.required === true,
          min: typeof f.min === 'number' ? String(f.min) : '',
          max: typeof f.max === 'number' ? String(f.max) : '',
        }),
      ),
      role: str(cfg.role),
      sla: asOption(str(cfg.sla), SLA_OPTIONS),
    }),
    emit: () => ({ event: str(cfg.event), topic: str(cfg.topic), data: rowsFromRecord(cfg.data) }),
    mcp: () => {
      const form: McpForm = { contract: str(cfg.contract), retries: str(cfg.retries) };
      const args = (cfg.args ?? {}) as Cfg;
      for (const name of mcpArgumentNames(cfg)) form[`${MCP_ARG_PREFIX}${name}`] = str(args[name]);
      return form;
    },
    subflow: () => {
      const form: SubflowForm = {
        flowId: str(cfg.flowId),
        mode: str(cfg.mode) || 'wait',
        onFailure: str(cfg.onFailure) || 'fail',
      };
      const input = isObject(cfg.input) ? cfg.input : {};
      for (const [name, value] of Object.entries(input)) {
        form[`${CALL_INPUT_PREFIX}${name}`] = str(value);
      }
      return form;
    },
    foreach: () => {
      const form: ForeachForm = {
        items: str(cfg.items),
        flowId: str(cfg.flowId),
        concurrency: str(cfg.concurrency),
        maxItems: str(cfg.maxItems),
        onItemFailure: str(cfg.onItemFailure) || 'fail',
      };
      const input = isObject(cfg.input) ? cfg.input : {};
      for (const [name, value] of Object.entries(input)) {
        form[`${CALL_INPUT_PREFIX}${name}`] = str(value);
      }
      return form;
    },
    handoff: () => {
      const points = Array.isArray(cfg.points) ? strings(cfg.points) : null;
      return {
        reason: str(cfg.reason),
        summary: str(cfg.summary),
        hubspot: points === null || points.includes('hubspot'),
        teams: points === null || points.includes('teams'),
      };
    },
    jev: () => {
      const router = isObject(cfg.router) ? cfg.router : {};
      const atLeast = typeof router.atLeast === 'number' ? Math.round(router.atLeast * 100) : '';
      const questions = Array.isArray(cfg.questions) ? cfg.questions.filter(isObject) : [];
      return {
        state: str(cfg.state),
        questions: questions.map((q) =>
          questionToDraft(str(q.name), {
            type: q.type === 'choice' || q.type === 'score' ? q.type : 'noul',
            instructions: str(q.instructions),
            criteria: q.criteria,
          }),
        ),
        router: str(router.question),
        routerAtLeast: String(atLeast),
        retries: str(cfg.retries),
      };
    },
  };
  return forms[type]() as StepForms[T];
}

// ---------------------------------------------------------------------------------------------
// form -> cfg

/**
 * The node's cfg for these form values. Keys the form does not edit (an agent's `outputSchema`,
 * a code step's `connectionIds`, an approval's `approverGroupId`) are kept from `previous`.
 */
export function cfgFromForm<T extends NodeType>(
  type: T,
  values: StepForms[T],
  previous: Cfg = {},
): Cfg {
  const v = values as StepForms[NodeType] & Record<string, unknown>;
  let edited: Cfg;
  switch (type) {
    case 'trigger': {
      const f = v as TriggerForm;
      edited = {
        kind: f.kind,
        name: f.name,
        contractId: f.kind === 'contract' && f.contractId !== '' ? f.contractId : undefined,
        cron: f.kind === 'schedule' ? f.cron : undefined,
        filter: f.filter.trim() === '' ? undefined : f.filter,
        // D-245: a flow trigger's input fields are edited by their own builder, not this form.
        fields:
          f.kind === 'flow' && Array.isArray(previous.fields) && previous.fields.length > 0
            ? previous.fields
            : undefined,
      };
      // The trigger's keys are exactly these (the cfg mirrors the flow's trigger).
      return withoutUndefined(edited);
    }
    case 'record': {
      const f = v as RecordForm;
      edited = {
        connector: f.connector,
        op: f.op,
        object: f.object,
        key: f.key,
        fields: f.op === 'create' || f.op === 'update' ? recordFromRows(f.fields) : undefined,
        sampleResponse:
          (f.op === 'create' || f.op === 'update') && f.sampleResponse.trim() !== ''
            ? f.sampleResponse
            : undefined,
        retries: numberOrRaw(f.retries),
      };
      break;
    }
    case 'http': {
      const f = v as HttpForm;
      edited = {
        method: f.method,
        url: f.url,
        connectionId: f.connectionId === '' ? undefined : f.connectionId,
        headers: recordFromRows(f.headers),
        body: f.body === '' ? undefined : f.body,
        sampleResponse:
          methodChangesData(f.method) && f.sampleResponse.trim() !== ''
            ? f.sampleResponse
            : undefined,
        retries: numberOrRaw(f.retries),
      };
      break;
    }
    case 'message': {
      const f = v as MessageForm;
      // D-237: the HubSpot connection and account only mean something on WhatsApp, SMS and email.
      const viaHubspot = isHubspotSendChannel(f.channel);
      edited = {
        channel: f.channel,
        to: f.to,
        template: f.template,
        ...(f.keepFromAgent ? { keepFromAgent: true } : {}),
        hubspotConnectionId:
          viaHubspot && f.hubspotConnectionId !== '' ? f.hubspotConnectionId : undefined,
        channelAccountId:
          viaHubspot && f.hubspotConnectionId !== '' && f.channelAccountId !== ''
            ? f.channelAccountId
            : undefined,
        attachments: viaHubspot ? attachmentLines(f.attachments) : undefined,
        retries: numberOrRaw(f.retries),
      };
      break;
    }
    case 'code': {
      const f = v as CodeForm;
      edited = {
        source: f.source,
        timeoutMs: numberOrRaw(f.timeoutMs),
        retries: numberOrRaw(f.retries),
      };
      break;
    }
    case 'agent': {
      const f = v as AgentForm;
      edited = {
        agentId: f.agentId,
        instruction: f.instruction,
        decisions: splitList(f.decisions),
        replyStyle: replyStyleOf(f),
        retries: numberOrRaw(f.retries),
      };
      break;
    }
    case 'knowledge': {
      const f = v as KnowledgeForm;
      edited = { sourceIds: [...f.sourceIds], query: f.query, topK: numberOrRaw(f.topK) ?? 3 };
      break;
    }
    case 'condition': {
      const f = v as ConditionForm;
      edited = {
        stepNodeId: f.stepNodeId,
        field: f.field,
        op: f.op,
        value: f.op === 'in' ? splitList(f.value) : f.value,
      };
      break;
    }
    case 'delay':
      edited = { duration: (v as DelayForm).duration };
      break;
    case 'wait': {
      const f = v as WaitForm;
      edited = { event: f.event, match: f.match, timeout: f.timeout };
      break;
    }
    case 'approval': {
      const f = v as ApprovalForm;
      edited = {
        title: f.title,
        details: f.details.trim() === '' ? undefined : f.details,
        fields: f.fields.length === 0 ? undefined : f.fields.map(approvalFieldFromDraft),
        role: f.role,
        sla: f.sla,
      };
      break;
    }
    case 'emit': {
      const f = v as EmitForm;
      edited = {
        event: f.event,
        data: recordFromRows(f.data),
        topic: f.topic === '' ? undefined : f.topic,
      };
      break;
    }
    case 'mcp': {
      const f = v as McpForm;
      const args: Record<string, string> = {};
      for (const [key, value] of Object.entries(f)) {
        if (!key.startsWith(MCP_ARG_PREFIX) || typeof value !== 'string' || value === '') continue;
        Object.defineProperty(args, key.slice(MCP_ARG_PREFIX.length), {
          value,
          enumerable: true,
          writable: true,
          configurable: true,
        });
      }
      edited = {
        contract: f.contract,
        args: Object.keys(args).length > 0 ? args : undefined,
        retries: numberOrRaw(f.retries),
      };
      break;
    }
    case 'subflow': {
      const f = v as SubflowForm;
      edited = {
        flowId: f.flowId,
        input: callInputOf(f),
        // Defaults are left out, so a step reads the same in the Definition view as in code.
        mode: f.mode === 'detach' ? 'detach' : undefined,
        onFailure: f.onFailure === 'continue' ? 'continue' : undefined,
      };
      break;
    }
    case 'foreach': {
      const f = v as ForeachForm;
      edited = {
        items: f.items,
        flowId: f.flowId,
        input: callInputOf(f),
        concurrency: numberOrRaw(f.concurrency),
        maxItems: numberOrRaw(f.maxItems),
        onItemFailure: f.onItemFailure === 'continue' ? 'continue' : undefined,
      };
      break;
    }
    case 'handoff': {
      const f = v as HandoffForm;
      const points = [...(f.hubspot ? ['hubspot'] : []), ...(f.teams ? ['teams'] : [])];
      edited = {
        reason: f.reason,
        summary: f.summary.trim() === '' ? undefined : f.summary,
        // Both ticked means "every point the workspace uses": no list is stored.
        points: points.length === 2 ? undefined : points,
      };
      break;
    }
    case 'jev': {
      const f = v as JevForm;
      const routed = f.questions.find((q) => q.name === f.router);
      const atLeast = numberOrRaw(f.routerAtLeast);
      edited = {
        state: f.state,
        questions: f.questions.map((q) => ({ name: q.name, ...questionFromDraft(q) })),
        router:
          f.router === ''
            ? undefined
            : withoutUndefined({
                question: f.router,
                atLeast:
                  routed?.type === 'noul' && typeof atLeast === 'number'
                    ? atLeast / 100
                    : undefined,
              }),
        retries: numberOrRaw(f.retries),
      };
      break;
    }
    default:
      edited = {};
  }
  const kept = Object.fromEntries(Object.entries(previous).filter(([key]) => !(key in edited)));
  return withoutUndefined({ ...kept, ...edited });
}

/** The line between two example replies in an agent step's form (D-231). */
const EXAMPLE_SEPARATOR = '---';

const lines = (text: string) =>
  text
    .split('\n')
    .map((line) => line.trim())
    .filter(Boolean);

const examplesOf = (text: string) =>
  text
    .split(/^[ \t]*---[ \t]*$/m)
    .map((example) => example.trim())
    .filter(Boolean);

const nonEmpty = (list: string[]) => (list.length > 0 ? list : undefined);

/** The `input__<name>` fields of a Run flow or For each form as the step's inputs (blanks left out). */
function callInputOf(form: SubflowForm | ForeachForm): Record<string, string> | undefined {
  const input: Record<string, string> = {};
  for (const [key, value] of Object.entries(form) as [string, unknown][]) {
    if (!key.startsWith(CALL_INPUT_PREFIX) || typeof value !== 'string' || value === '') continue;
    Object.defineProperty(input, key.slice(CALL_INPUT_PREFIX.length), {
      value,
      enumerable: true,
      writable: true,
      configurable: true,
    });
  }
  return Object.keys(input).length > 0 ? input : undefined;
}

/** An agent step's reply style changes (D-222, D-231), or undefined when it keeps the agent's. */
function replyStyleOf(f: AgentForm): Cfg | undefined {
  const style = withoutUndefined({
    tone: f.styleTone || undefined,
    length: f.styleLength || undefined,
    format: f.styleFormat || undefined,
    language: f.styleLanguage || undefined,
    spelling: f.styleSpelling || undefined,
    emoji: f.styleEmoji || undefined,
    dateFormat: f.styleDateFormat || undefined,
    signOff: f.styleSignOff.trim() || undefined,
    instructions: f.styleInstructions.trim() || undefined,
    wordsToUse: nonEmpty(lines(f.styleWordsToUse)),
    wordsToAvoid: nonEmpty(lines(f.styleWordsToAvoid)),
    examples: nonEmpty(examplesOf(f.styleExamples)),
  });
  return Object.keys(style).length > 0 ? style : undefined;
}

// ---------------------------------------------------------------------------------------------
// Validation

/**
 * Field messages for a step's cfg, keyed by the top-level form field, first message per field,
 * from the publish schema. A contract trigger's name problems belong to the contract picker.
 */
export function stepFieldErrors(type: NodeType, cfg: Cfg): Record<string, string> {
  const parsed = NODE_CONFIG_SCHEMAS[type].safeParse(cfg);
  if (parsed.success) return {};
  const errors: Record<string, string> = {};
  const moved: string[] = [];
  for (const issue of parsed.error.issues) {
    const first = issue.path.length > 0 ? String(issue.path[0]) : 'root';
    // T7.10: an argument's message belongs to its own field; D-231: so does a style setting's;
    // D-244: so does an input's.
    const second = issue.path.length > 1 ? String(issue.path[1]) : '';
    const field =
      type === 'mcp' && first === 'args' && second
        ? `${MCP_ARG_PREFIX}${second}`
        : type === 'agent' && first === 'replyStyle' && second
          ? `style${second.charAt(0).toUpperCase()}${second.slice(1)}`
          : (type === 'subflow' || type === 'foreach') && first === 'input' && second
            ? `${CALL_INPUT_PREFIX}${second}`
            : first;
    if (type === 'trigger' && cfg.kind === 'contract' && field === 'name')
      moved.push(issue.message);
    else errors[field] ??= issue.message;
  }
  // The contract's own message wins over the generic name one.
  if (moved[0] !== undefined) errors.contractId ??= moved[0];
  return errors;
}

// ---------------------------------------------------------------------------------------------
// Approval details and fields (D-314)

let approvalFieldSeq = 0;
const nextApprovalFieldUid = () => `af${++approvalFieldSeq}`;

const numberOrUndefined = (text: string): number | undefined => {
  const trimmed = text.trim();
  if (trimmed === '') return undefined;
  const n = Number(trimmed);
  // Unreadable text is kept as NaN so the schema reports it rather than dropping it.
  return Number.isFinite(n) ? n : Number.NaN;
};

/** The stored field of a draft: blank parts dropped, min and max only for numbers. */
function approvalFieldFromDraft(f: DraftApprovalField): Cfg {
  const min = f.type === 'number' ? numberOrUndefined(f.min) : undefined;
  const max = f.type === 'number' ? numberOrUndefined(f.max) : undefined;
  return {
    key: f.key.trim(),
    label: f.label.trim(),
    type: f.type,
    ...(f.value.trim() === '' ? {} : { value: f.value }),
    ...(f.required ? { required: true } : {}),
    ...(min === undefined ? {} : { min }),
    ...(max === undefined ? {} : { max }),
  };
}

/** A field name from a label: "Amount to refund" becomes `amountToRefund`. */
export function approvalFieldKeyOf(label: string): string {
  const words = label
    .normalize('NFKD')
    .replace(/[^A-Za-z0-9 ]+/g, ' ')
    .trim()
    .split(/\s+/)
    .filter(Boolean);
  // A name starts with a letter: words before the first one that does are left out.
  const first = words.findIndex((w) => /^[A-Za-z]/.test(w));
  const key = (first < 0 ? [] : words.slice(first))
    .map((w, i) =>
      i === 0 ? w.toLowerCase() : `${w.charAt(0).toUpperCase()}${w.slice(1).toLowerCase()}`,
    )
    .join('')
    .slice(0, 40);
  return key;
}

/** A new, empty field whose name does not clash with the others. */
export function newApprovalField(fields: readonly DraftApprovalField[]): DraftApprovalField {
  const taken = new Set(fields.map((f) => f.key));
  let n = fields.length + 1;
  while (taken.has(`field${n}`)) n += 1;
  return {
    uid: nextApprovalFieldUid(),
    key: `field${n}`,
    label: '',
    type: 'text',
    value: '',
    required: false,
    min: '',
    max: '',
  };
}

/**
 * An approval step's field problems by path within its fields (`0.key`, `1.max`), first message
 * per path, from the publish schema.
 */
export function approvalFieldErrors(cfg: Cfg): Record<string, string> {
  const parsed = NODE_CONFIG_SCHEMAS.approval.safeParse(cfg);
  if (parsed.success) return {};
  const errors: Record<string, string> = {};
  for (const issue of parsed.error.issues) {
    if (issue.path[0] !== 'fields') continue;
    if (issue.path.length < 3) {
      errors.list ??= issue.message;
      continue;
    }
    const key = `${String(issue.path[1])}.${String(issue.path[2])}`;
    errors[key] ??= issue.message;
  }
  return errors;
}

// ---------------------------------------------------------------------------------------------
// Jev decision (D-309)

/**
 * A Jev step's question problems by path within its questions (`0.name`, `1.criteria`), first
 * message per path, from the publish schema; criteria problems of an option or level go to
 * `criteria`.
 */
export function jevQuestionErrors(cfg: Cfg): Record<string, string> {
  const parsed = NODE_CONFIG_SCHEMAS.jev.safeParse(cfg);
  if (parsed.success) return {};
  const errors: Record<string, string> = {};
  for (const issue of parsed.error.issues) {
    if (issue.path[0] !== 'questions' || issue.path.length < 3) continue;
    const key = `${String(issue.path[1])}.${String(issue.path[2])}`;
    errors[key] ??= issue.message;
  }
  return errors;
}

/** The questions a Jev step can route on: yes or no and one of a list (a score cannot). */
export function jevRouterChoices(
  questions: readonly DraftQuestion[],
): { value: string; label: string }[] {
  return questions
    .filter((q) => q.type !== 'score' && q.name.trim() !== '')
    .map((q) => ({
      value: q.name,
      label: q.type === 'noul' ? `${q.name}: yes or no` : `${q.name}: one output per option`,
    }));
}

/** A new question for a Jev step, named so it does not clash with the step's others. */
export const newJevStepQuestion = (questions: readonly DraftQuestion[]) =>
  newDraftQuestion(questions.map((q) => q.name));

// ---------------------------------------------------------------------------------------------
// MCP tool (T7.10)

export interface McpArgument {
  name: string;
  label: string;
  description: string;
  required: boolean;
  type: string;
  options: string[];
}

const isObject = (value: unknown): value is Cfg =>
  typeof value === 'object' && value !== null && !Array.isArray(value);

/** The tool's arguments from the input schema stored on the step, in schema order. */
export function mcpArguments(cfg: Cfg): McpArgument[] {
  const schema = isObject(cfg.inputSchema) ? cfg.inputSchema : {};
  const properties = isObject(schema.properties) ? schema.properties : {};
  const required = new Set(strings(schema.required));
  return Object.entries(properties).map(([name, raw]) => {
    const property = isObject(raw) ? raw : {};
    const type = typeof property.type === 'string' ? property.type : 'string';
    const title = typeof property.title === 'string' ? property.title : '';
    const words = name
      .replace(/([a-z])([A-Z])/g, '$1 $2')
      .replace(/[_-]+/g, ' ')
      .trim();
    return {
      name,
      label: title || `${words.charAt(0).toUpperCase()}${words.slice(1).toLowerCase()}`,
      description: typeof property.description === 'string' ? property.description : '',
      required: required.has(name),
      type,
      // A list of choices (D-221) names its items' options.
      options: strings(
        property.enum ?? (isObject(property.items) ? property.items.enum : undefined),
      ),
    };
  });
}

/**
 * The arguments a step can set, and the ones an admin locked (D-225). A step added before an
 * argument was locked still lists it in its stored schema; it is shown as locked, since every call
 * uses the admin's value whatever the step sends.
 */
export function mcpStepArguments(
  cfg: Cfg,
  lockedArguments: readonly string[] = [],
): { editable: McpArgument[]; locked: string[] } {
  const locked = new Set(lockedArguments);
  return {
    editable: mcpArguments(cfg).filter((arg) => !locked.has(arg.name)),
    locked: [...locked],
  };
}

/** Argument names: the schema's, then any set on the step that the schema no longer lists. */
function mcpArgumentNames(cfg: Cfg): string[] {
  const names = mcpArguments(cfg).map((a) => a.name);
  const args = isObject(cfg.args) ? Object.keys(cfg.args) : [];
  return [...names, ...args.filter((name) => !names.includes(name))];
}

// ---------------------------------------------------------------------------------------------
// Run flow and For each (D-244, D-245, D-247)

/** Trigger kinds a step can call: "Called by a flow" and contract flows. */
const CALLABLE_KINDS = new Set(['flow', 'contract']);

export interface CallTargetOption {
  value: string;
  label: string;
}

/**
 * Flows a Run flow or For each step can pick: every flow of the workspace with a "Called by a
 * flow" or contract trigger, except the flow being edited (D-248). The current pick stays listed
 * (as its ID when it is gone) so the select still shows it.
 */
export function callTargetOptions(
  catalog: Pick<InspectorCatalog, 'flows' | 'flowId'>,
  current: string,
): CallTargetOption[] {
  const options = catalog.flows
    .filter((f) => f.id !== catalog.flowId && CALLABLE_KINDS.has(f.triggerKind ?? ''))
    .map((f) => ({
      value: f.id,
      label:
        f.published === false
          ? `${f.name} (not published)`
          : f.status === 'paused'
            ? `${f.name} (paused)`
            : f.name,
    }));
  if (current !== '' && !options.some((o) => o.value === current)) {
    const known = catalog.flows.find((f) => f.id === current);
    options.push({ value: current, label: known?.name ?? current });
  }
  return options;
}

export interface CallInput {
  name: string;
  /** "Unit ID" from `unitId`. */
  label: string;
  type: string;
  required: boolean;
  description: string;
  /** False for an input set on the step that the called flow no longer takes. */
  known: boolean;
}

const fieldLabel = (name: string) => {
  const words = name
    .replace(/([a-z])([A-Z])/g, '$1 $2')
    .replace(/[_-]+/g, ' ')
    .trim();
  return `${words.charAt(0).toUpperCase()}${words.slice(1).toLowerCase()}`;
};

/**
 * The inputs a Run flow or For each step shows: one per input field of the called flow, in its
 * order, then any set on the step that the flow does not take (so they can be cleared).
 */
export function callInputs(cfg: Cfg, flow: Pick<CatalogFlow, 'inputs'> | undefined): CallInput[] {
  const fields = flow?.inputs ?? [];
  const out: CallInput[] = fields.map((field) => ({
    name: field.name,
    label: fieldLabel(field.name),
    type: field.type,
    required: field.required,
    description: field.description,
    known: true,
  }));
  const set = isObject(cfg.input) ? Object.keys(cfg.input) : [];
  for (const name of set) {
    if (out.some((input) => input.name === name)) continue;
    out.push({
      name,
      label: fieldLabel(name),
      type: 'unknown',
      required: false,
      description: '',
      known: false,
    });
  }
  return out;
}

export const SUBFLOW_MODE_OPTIONS: readonly { value: string; label: string }[] = [
  { value: 'wait', label: 'Wait for it to finish' },
  { value: 'detach', label: 'Start it and carry on' },
];

export const CHILD_FAILURE_OPTIONS: readonly { value: string; label: string }[] = [
  { value: 'fail', label: 'Fail this step' },
  { value: 'continue', label: 'Carry on and report it' },
];

// ---------------------------------------------------------------------------------------------
// Trigger

export const TRIGGER_KIND_OPTIONS: readonly { value: TriggerKind; label: string }[] = [
  { value: 'contract', label: 'A contract is called' },
  { value: 'event', label: 'An event is published' },
  { value: 'webhook', label: 'A webhook is received' },
  { value: 'schedule', label: 'A schedule fires' },
  { value: 'flow', label: 'Another flow runs it' },
];

const KIND_TITLE: Readonly<Record<TriggerKind, string>> = {
  contract: 'Contract',
  event: 'Event',
  webhook: 'Webhook',
  schedule: 'Schedule',
  flow: 'Called by a flow',
};

const DEFAULT_CRON = '0 7 * * *';

/** Lower-case dotted-name segment from a flow name: `Late checkout` -> `late_checkout`. */
export function nameSlug(name: string): string {
  const slug = name
    .toLowerCase()
    .normalize('NFKD')
    .replace(/[^a-z0-9]+/g, '_')
    .replace(/^_+|_+$/g, '')
    .slice(0, 60);
  return slug === '' ? 'flow' : slug;
}

/** The trigger step's name for a kind and its name or cron (build-pages §3.5). */
export function triggerNodeName(kind: string, name: string, cron: string): string {
  const title = KIND_TITLE[kind as TriggerKind] ?? 'Trigger';
  const detail = kind === 'schedule' ? cron : name;
  return detail === '' ? title : `${title}: ${detail}`;
}

/**
 * Changing what starts the flow resets the name (build-pages §3.5): schedule gets
 * `schedule.<flow slug>` and a 7am cron, "Called by a flow" `flow.<flow slug>` (D-245), contract
 * the first contract, otherwise empty. Keeps the filter. Returns the new form values and the
 * trigger step's new name.
 */
export function triggerForKind(
  kind: string,
  current: TriggerForm,
  catalog: Pick<InspectorCatalog, 'contracts' | 'flowName'>,
): { values: TriggerForm; nodeName: string } {
  const safeKind = (TRIGGER_KINDS as readonly string[]).includes(kind) ? kind : 'event';
  const first = catalog.contracts.find((c) => c.status !== 'deprecated') ?? catalog.contracts[0];
  const values: TriggerForm = {
    kind: safeKind,
    name:
      safeKind === 'schedule'
        ? `schedule.${nameSlug(catalog.flowName)}`
        : safeKind === 'flow'
          ? `flow.${nameSlug(catalog.flowName)}`
          : safeKind === 'contract'
            ? (first?.name ?? '')
            : '',
    contractId: safeKind === 'contract' ? (first?.id ?? '') : '',
    cron: safeKind === 'schedule' ? DEFAULT_CRON : '',
    filter: current.filter,
  };
  return { values, nodeName: triggerNodeName(values.kind, values.name, values.cron) };
}

const DAY_NAMES = ['Sunday', 'Monday', 'Tuesday', 'Wednesday', 'Thursday', 'Friday', 'Saturday'];

/** Plain-language reading of a cron expression (build-pages §3.5 schedule hint). */
export function describeCron(cron: string): { text: string; error: boolean } {
  const fields = cron.trim().split(/\s+/).filter(Boolean);
  if (fields.length !== 5) return { text: 'Needs 5 fields', error: true };
  if (!parseCron(cron).ok) return { text: 'Custom schedule', error: false };
  const [minute, hour, dom, month, dow] = fields as [string, string, string, string, string];
  if (!/^\d+$/.test(minute) || !/^\d+$/.test(hour) || dom !== '*' || month !== '*') {
    return { text: 'Custom schedule', error: false };
  }
  const at = `${hour.padStart(2, '0')}:${minute.padStart(2, '0')}`;
  if (dow === '*') return { text: `Every day at ${at}`, error: false };
  if (dow === '1-5') return { text: `Every weekday at ${at}`, error: false };
  const day = /^\d$/.test(dow) ? DAY_NAMES[Number(dow) % 7] : dow;
  return { text: `Every week (${day}) at ${at}`, error: false };
}

// ---------------------------------------------------------------------------------------------
// Condition

/** Steps a condition may read: non-trigger steps that run before it, in draft order. */
export function upstreamSteps(
  draft: { nodes: readonly BuilderNode[]; edges: readonly FlowEdge[] },
  nodeId: string,
): BuilderNode[] {
  const upstream = upstreamNodeIds(draft, nodeId);
  return draft.nodes.filter((n) => upstream.has(n.id) && n.type !== 'trigger');
}

/** The decisions an agent step may return, for the condition's value hint. */
export function decisionHints(
  draft: { nodes: readonly BuilderNode[] },
  stepNodeId: string,
): string[] {
  const source = draft.nodes.find((n) => n.id === stepNodeId);
  return source?.type === 'agent' ? strings(source.cfg.decisions) : [];
}

const OP_SYMBOL: Readonly<Record<string, string>> = { eq: '==', neq: '!=', in: 'in' };

/** `steps["Classify"].decision == "approve"` (build-pages §3.5 condition preview). */
export function conditionPreview(sourceName: string, values: ConditionForm): string {
  const op = OP_SYMBOL[values.op] ?? '==';
  const value =
    values.op === 'in'
      ? `[${splitList(values.value)
          .map((v) => `"${v}"`)
          .join(', ')}]`
      : `"${values.value}"`;
  return `steps["${sourceName}"].${values.field} ${op} ${value}`;
}

// ---------------------------------------------------------------------------------------------
// Emit

export interface EmitListeners {
  flows: CatalogFlow[];
  agents: string[];
}

/** Active flows triggered by this event name and agents that subscribe to it. */
export function emitListeners(
  catalog: Pick<InspectorCatalog, 'flows' | 'agents'>,
  event: string,
): EmitListeners {
  const name = event.trim();
  if (name === '') return { flows: [], agents: [] };
  return {
    // D-245: a "Called by a flow" flow never starts on an event, whatever its name.
    flows: catalog.flows.filter(
      (f) => f.status === 'active' && f.triggerName === name && f.triggerKind !== 'flow',
    ),
    agents: catalog.agents.filter((a) => a.subscribes.includes(name)).map((a) => a.name),
  };
}

/** Suggestions for event name fields: flow trigger names and contract names, sorted, unique. */
export function eventNameSuggestions(
  catalog: Pick<InspectorCatalog, 'flows' | 'contracts'>,
): string[] {
  const names = new Set<string>();
  for (const flow of catalog.flows) if (flow.triggerName) names.add(flow.triggerName);
  for (const contract of catalog.contracts) names.add(contract.name);
  return [...names].sort();
}

// ---------------------------------------------------------------------------------------------
// Option lists (build-pages §3.5)

export const RECORD_SYSTEMS: readonly { value: string; label: string }[] = [
  { value: 'pms', label: 'PMS' },
  { value: 'work_orders', label: 'Work orders' },
  { value: 'crm', label: 'CRM' },
  { value: 'finance', label: 'Finance' },
];

export const RECORD_OP_LABELS: Readonly<Record<string, string>> = {
  get: 'Get',
  create: 'Create',
  update: 'Update',
  delete: 'Delete',
};

export const CHANNEL_OPTIONS: readonly { value: string; label: string }[] = [
  { value: 'conversation', label: 'Same as conversation' },
  { value: 'whatsapp', label: 'WhatsApp' },
  { value: 'sms', label: 'SMS' },
  { value: 'email', label: 'Email' },
  { value: 'webchat', label: 'Web chat' },
];

/**
 * D-237: what a WhatsApp, SMS or email step picks from: the HubSpot connections with an account on
 * the channel (with their state when not active), and the chosen connection's accounts on it. A
 * chosen connection or account that is no longer offered stays listed, so the select shows it.
 */
export function hubspotSendOptions(
  connections: readonly HubspotSendConnection[],
  channel: string,
  connectionId: string,
  accountId: string,
): {
  connections: { value: string; label: string }[];
  accounts: { value: string; label: string }[];
  /** True when an active connection can send on the channel. */
  available: boolean;
} {
  if (!isHubspotSendChannel(channel)) return { connections: [], accounts: [], available: false };
  const offered = connections.filter((c) => c.accounts.some((a) => a.kind === channel));
  const chosen = connections.find((c) => c.id === connectionId);
  return {
    connections: withCurrent(
      offered.map((c) => ({
        value: c.id,
        label:
          c.status === 'active'
            ? c.name
            : `${c.name} (${c.status === 'paused' ? 'paused' : 'needs attention'})`,
      })),
      connectionId,
      () => chosen?.name ?? 'Connection no longer available',
    ),
    accounts: withCurrent(
      (chosen?.accounts ?? [])
        .filter((a) => a.kind === channel)
        .map((a) => ({ value: a.id, label: a.name })),
      accountId,
      () => `${HUBSPOT_CHANNEL_KIND_LABELS[channel]} account no longer available`,
    ),
    available: offered.some((c) => c.status === 'active'),
  };
}

/** D-241: the attachment links of the form's lines; blank lines are dropped, none is undefined. */
function attachmentLines(text: string): string[] | undefined {
  const lines = text
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter((line) => line !== '');
  return lines.length > 0 ? lines : undefined;
}

/** The message step's `To` hint for its channel (D-237). */
export function messageToHint(channel: string): string {
  if (channel === 'email') {
    return 'The guest’s email address or a HubSpot conversation ID. Type {{ or use Insert value to add one.';
  }
  if (channel === 'sms' || channel === 'whatsapp') {
    return 'The guest’s phone number or a HubSpot conversation ID. Type {{ or use Insert value to add one.';
  }
  return 'Type {{ or use Insert value to add a value from the trigger or an earlier step.';
}

export const CONDITION_OP_OPTIONS: readonly { value: string; label: string }[] = [
  { value: 'eq', label: 'equals' },
  { value: 'neq', label: 'does not equal' },
  { value: 'in', label: 'is one of' },
];

export const WAIT_MATCH_OPTIONS: readonly { value: string; label: string }[] = [
  { value: 'correlationId', label: 'Same correlation ID' },
  { value: 'data.workOrderId', label: 'data.workOrderId' },
  { value: 'data.reservationId', label: 'data.reservationId' },
];

export const WAIT_TIMEOUT_OPTIONS: readonly { value: string; label: string }[] = [
  { value: '5m', label: '5 min' },
  { value: '30m', label: '30 min' },
  { value: '2h', label: '2 hours' },
  { value: '24h', label: '24 hours' },
];

export const SLA_OPTIONS: readonly { value: string; label: string }[] = [
  { value: '15m', label: '15 min' },
  { value: '1h', label: '1 hour' },
  { value: '4h', label: '4 hours' },
  { value: '24h', label: '24 hours' },
];

export const APPROVAL_ROLE_OPTIONS: readonly { value: string; label: string }[] = [
  { value: 'approver', label: 'Approver' },
  { value: 'admin', label: 'Admin' },
  { value: 'owner', label: 'Owner' },
];

/**
 * Options plus the current value when it is not one of them (so a custom value still shows),
 * labelled with `labelOf` (for durations, `humanDuration`).
 */
export function withCurrent(
  options: readonly { value: string; label: string }[],
  current: string,
  labelOf: (value: string) => string = (value) => value,
): { value: string; label: string }[] {
  if (current === '' || options.some((o) => o.value === current)) return [...options];
  return [...options, { value: current, label: labelOf(current) }];
}

/** Seconds in a short (`1h30m`) or ISO 8601 (`PT1H30M`, `P1D`) duration, or null. */
export function durationSeconds(value: string): number | null {
  const v = value.trim();
  const match = /^p/i.test(v)
    ? /^P(?:(\d+)D)?(?:T(?:(\d+)H)?(?:(\d+)M)?(?:(\d+)S)?)?$/i.exec(v)
    : /^(?:(\d+)d)?(?:(\d+)h)?(?:(\d+)m)?(?:(\d+)s)?$/i.exec(v);
  if (!match || !/\d/.test(v)) return null;
  const [, d = '0', h = '0', m = '0', s = '0'] = match;
  return Number(d) * 86_400 + Number(h) * 3_600 + Number(m) * 60 + Number(s);
}

/** The option with the same duration as `value` (`PT15M` is `15m`), else `value` unchanged. */
function asOption(value: string, options: readonly { value: string }[]): string {
  const seconds = durationSeconds(value);
  if (seconds === null) return value;
  return options.find((o) => durationSeconds(o.value) === seconds)?.value ?? value;
}
