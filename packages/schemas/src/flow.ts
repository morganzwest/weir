// Flow definition (SPEC FR-60, FR-61, FR-64, §6.3; D-10, D-11, D-14, D-15, D-18, D-98).
//
// Two levels:
// - `flowDraftSchema`: the shape the builder saves while editing (FR-65). Node configs are any
//   JSON object, so half-filled steps can be kept.
// - `flowDefinitionSchema`: a definition that can be published and run. Every node config is
//   checked, templates, delays and filters parse, and the graph is sound (one trigger, valid
//   ports, one connection per output, no cycles, conditions read upstream steps).
// Issues carry precise paths (`nodes.3.cfg.value`) so the builder can point at the step.

import { z } from 'zod';
import type { ORG_ROLES } from './auth';
import { CONTRACT_LIMITS, type ContractField, contractFieldsSchema } from './contract';
import { EVENT_NAME_PATTERN, eventNameSchema, typeIdString } from './event';
import { parseCron } from './flow-cron';
import { normaliseDelay, normaliseDuration, parseDelay, parseDuration } from './flow-delay';
import { filterErrorMessage, parseFilter } from './flow-filter';
import {
  CYCLE_MESSAGE,
  choicePort,
  type EdgePort,
  findCycle,
  isEdgePort,
  isPortOf,
  NODE_PORTS,
  NODE_TYPES,
  type NodeType,
  upstreamNodeIds,
} from './flow-graph';
import { ITEM_TEMPLATE_ROOTS, lookupSegments, parsePath, type TemplateRoot } from './flow-path';
import {
  missingPathMessage,
  parseTemplate,
  TEMPLATE_LIMITS,
  type TemplateWarning,
  templateSchema,
} from './flow-template';
import { JEV_API_COPY, JEV_API_LIMITS, JEV_NAME_PATTERN } from './jev-api';
import { replyStyleOverrideSchema } from './reply-style';
import { SAMPLE_RESPONSE_MAX } from './test-run';

/** SPEC FR-60 flow statuses. */
export const FLOW_STATUSES = ['draft', 'active', 'paused'] as const;
export type FlowStatus = (typeof FLOW_STATUSES)[number];

/** D-245: `flow` is "Called by a flow": only a Run flow or For each step starts it. */
export const TRIGGER_KINDS = ['contract', 'event', 'webhook', 'schedule', 'flow'] as const;
export type TriggerKind = (typeof TRIGGER_KINDS)[number];

/** Trigger kinds a Run flow or For each step may call (D-245). */
export const CALLABLE_TRIGGER_KINDS = [
  'flow',
  'contract',
] as const satisfies readonly TriggerKind[];

/** D-244: a Run flow step waits for the child run to finish, or starts it and moves on. */
export const SUBFLOW_MODES = ['wait', 'detach'] as const;
export type SubflowMode = (typeof SUBFLOW_MODES)[number];

/** D-246: what a failed child run does to the step that started it. */
export const CHILD_FAILURE_OPTIONS = ['fail', 'continue'] as const;
export type ChildFailureOption = (typeof CHILD_FAILURE_OPTIONS)[number];

/** Defaults of the Run flow and For each options (D-246, D-247). */
export const CALL_DEFAULTS = {
  mode: 'wait',
  onFailure: 'fail',
  concurrency: 5,
  maxItems: 100,
} as const satisfies {
  mode: SubflowMode;
  onFailure: ChildFailureOption;
  concurrency: number;
  maxItems: number;
};

/** D-17: record operations are lower case. */
export const RECORD_OPS = ['get', 'create', 'update', 'delete'] as const;
export type RecordOp = (typeof RECORD_OPS)[number];

export const HTTP_METHODS = ['GET', 'POST', 'PUT', 'PATCH', 'DELETE'] as const;
export type HttpMethod = (typeof HTTP_METHODS)[number];

export const MESSAGE_CHANNELS = ['conversation', 'whatsapp', 'sms', 'email', 'webchat'] as const;
export type MessageChannel = (typeof MESSAGE_CHANNELS)[number];

/** Appendix A build#8: labelled "equals", "does not equal", "is one of". */
export const CONDITION_OPS = ['eq', 'neq', 'in'] as const;
export type ConditionOp = (typeof CONDITION_OPS)[number];

/** Roles that may decide approvals (§2.1); the approval step names the one it needs. */
export const APPROVAL_ROLES = [
  'approver',
  'admin',
  'owner',
] as const satisfies readonly (typeof ORG_ROLES)[number][];
export type ApprovalRole = (typeof APPROVAL_ROLES)[number];

/** Headers that carry credentials; those live in a connection (golden rule 6, D-98). */
export const CREDENTIAL_HEADERS = ['authorization', 'proxy-authorization', 'cookie'] as const;

/** D-98 size and range limits. */
export const FLOW_LIMITS = {
  maxNodes: 200,
  maxEdges: 400,
  nodeNameMax: 80,
  maxRetries: 10,
  /** 366 days: delays may be 365 days and count toward the run timeout (D-11). */
  maxTimeoutMinutes: 527_040,
  maxConcurrency: 1000,
  idempotencyMax: 500,
  codeSourceMax: 100_000,
  codeTimeoutMsMax: 10_000,
  /** Connections one code step may call through `weir.fetch` (D-108, sandbox protocol). */
  codeMaxConnections: 50,
  instructionMax: 4000,
  maxDecisions: 20,
  maxSources: 20,
  topKMax: 20,
  maxMapEntries: 100,
  messageMax: 4000,
  /** Files one WhatsApp, SMS or email step attaches, by HubSpot file link (D-241). */
  messageAttachmentsMax: 5,
  titleMax: 200,
  maxConditionValues: 50,
  positionAbsMax: 1_000_000,
  /** D-247: For each runs at most this many items, and at most this many at once. */
  foreachItemsMax: 100,
  foreachConcurrencyMax: 20,
} as const;

/** Copy for definition issues. Prototype wording (build-pages §3.6) where it exists. */
export const FLOW_COPY = {
  triggerCount: 'A flow needs exactly one trigger.',
  triggerName: 'The trigger has no event or contract.',
  triggerContract: 'Choose the contract that starts this flow.',
  triggerContractOnly: 'Only a contract trigger names a contract.',
  triggerCronOnly: 'Only a schedule trigger has a cron expression.',
  triggerUnconnected: 'Connect the trigger to the first step.',
  triggerMismatch: 'The trigger step does not match the flow trigger.',
  triggerInput: 'The trigger has no input.',
  selfConnection: 'Cannot connect a step to itself.',
  missingStep: 'This connection points to a step that does not exist.',
  onePerPort: 'A step can have only one connection from each output.',
  duplicateNodeId: 'Two steps share this ID.',
  duplicateEdgeId: 'Two connections share this ID.',
  stepName: 'Name this step.',
  agentMissing: 'Choose an agent for this step.',
  decisionsMissing: 'List at least one allowed decision.',
  conditionSource: 'Choose which step this condition reads.',
  conditionUpstream: 'The condition reads a step that does not run before it.',
  conditionValue: 'Set the value to compare with.',
  approvedBranch: 'Connect the approved branch.',
  emitEvent: 'Emit needs a valid event name, e.g. guest.reply.requested',
  emitLoop: 'This step emits the event that triggers this flow, which would loop.',
  emitTopicTwice: "The topic is set, so data can't also have a topic field.",
  waitEvent: 'Set the event to wait for.',
  waitMatch: 'Match on correlationId or a data path such as data.reservationId.',
  httpsUrl: 'Use an https URL.',
  sampleRecord: 'The sample response must be a JSON object.',
  urlHost: "The URL's host can't come from a template.",
  urlCredentials: 'Put credentials in a connection, not in the URL.',
  credentialHeader: (name: string) => `Put credentials in a connection, not in the ${name} header.`,
  mcpTool: 'Choose a connector tool for this step.',
  mcpArgument: (name: string) => `Set ${name}: the tool needs it.`,
  callFlow: 'Choose the flow this step runs.',
  callInput: (name: string) => `Set ${name}: the flow needs it.`,
  foreachItems: 'Choose the list to go through.',
  foreachItemsPath: 'The list must be one value, such as {{ steps["Find units"].units }}.',
  triggerFieldsOnly: 'Only a flow trigger has input fields.',
  handoffReason: 'Write why the team should take over.',
  /** D-309. */
  jevState: 'Choose the data Jev decides on.',
  jevQuestionsEmpty: 'Ask Jev at least one question.',
  jevQuestionTaken: 'Each question needs its own name.',
  jevRouterUnknown: 'The question that routes this step is not one of its questions.',
  jevRouterScore: 'A score cannot route. Use a Condition step after this one.',
  jevPort: (port: string) => `This Jev step has no ${port} output.`,
} as const;

// ---------------------------------------------------------------------------------------------
// Field helpers

const retriesField = z
  .number()
  .int(`Retries must be a whole number`)
  .min(0, `Retries must be 0 to ${FLOW_LIMITS.maxRetries}`)
  .max(FLOW_LIMITS.maxRetries, `Retries must be 0 to ${FLOW_LIMITS.maxRetries}`)
  .optional();

/** Definition-local node ID, for example `n4`. */
export const NODE_ID_PATTERN = /^[A-Za-z0-9_-]{1,64}$/;
const nodeIdSchema = z
  .string()
  .regex(NODE_ID_PATTERN, 'Step IDs are 1 to 64 letters, digits, - or _');
const edgeIdSchema = z
  .string()
  .regex(/^[A-Za-z0-9_.:-]{1,200}$/, 'Connection IDs are 1 to 200 letters, digits, ., :, - or _');

/** A TypeID field whose empty value gets its own message. */
function idField(prefix: string, emptyMessage: string) {
  return z.string().superRefine((value, ctx) => {
    if (value === '') {
      ctx.addIssue({ code: 'custom', message: emptyMessage });
      return;
    }
    const parsed = typeIdString(prefix).safeParse(value);
    if (!parsed.success)
      ctx.addIssue({ code: 'custom', message: `Expected an ID starting with ${prefix}_` });
  });
}

const MAP_KEY = /^[A-Za-z_][A-Za-z0-9_]{0,99}$/;
const FORBIDDEN_KEYS = new Set(['__proto__', 'prototype', 'constructor']);

/**
 * Record<string, Template> whose keys are checked on the raw input, so a `__proto__` key is
 * refused rather than silently dropped, and each bad key gets its own message and path.
 */
function templateMap(
  label: string,
  keyProblem: (key: string) => string | null,
  noun: string,
  maxLength: number = TEMPLATE_LIMITS.maxLength,
  roots?: readonly TemplateRoot[],
) {
  return z
    .unknown()
    .superRefine((raw, ctx) => {
      if (raw === null || typeof raw !== 'object' || Array.isArray(raw)) return;
      const keys = Object.keys(raw);
      if (keys.length > FLOW_LIMITS.maxMapEntries) {
        ctx.addIssue({ code: 'custom', message: `At most ${FLOW_LIMITS.maxMapEntries} ${noun}` });
      }
      for (const key of keys) {
        const problem = FORBIDDEN_KEYS.has(key) ? 'This name is not allowed' : keyProblem(key);
        if (problem) ctx.addIssue({ code: 'custom', message: problem, path: [key] });
      }
    })
    .pipe(
      z.record(z.string(), templateSchema({ label, max: maxLength, ...(roots ? { roots } : {}) })),
    );
}

const fieldKeyProblem = (key: string) =>
  MAP_KEY.test(key) ? null : 'Field names are letters, digits and _, starting with a letter or _';

/** A D-11 duration (form 1 or 2), for wait timeouts and approval SLAs. */
function durationField(label: string, emptyMessage: string) {
  return z.string().superRefine((value, ctx) => {
    if (value.trim() === '') {
      ctx.addIssue({ code: 'custom', message: emptyMessage });
      return;
    }
    const parsed = parseDuration(value);
    if (!parsed.ok)
      ctx.addIssue({ code: 'custom', message: `${label} can't be read: ${parsed.detail}` });
  });
}

/** A path inside a step output or event data, such as `decision` or `booking.arrival`. */
function relativePathField(label: string, emptyMessage: string) {
  return z.string().superRefine((value, ctx) => {
    if (value.trim() === '') {
      ctx.addIssue({ code: 'custom', message: emptyMessage });
      return;
    }
    const parsed = parsePath(value);
    if (!parsed.ok)
      ctx.addIssue({ code: 'custom', message: `${label} can't be read: ${parsed.detail}` });
  });
}

/** Checks the http `url`: https, with a literal host and no credentials (D-98). */
export function httpUrlProblem(url: string): string | null {
  if (!url.startsWith('https://')) return FLOW_COPY.httpsUrl;
  const rest = url.slice('https://'.length);
  const end = rest.search(/[/?#]/);
  const authority = end === -1 ? rest : rest.slice(0, end);
  if (authority.includes('{{') || authority.includes('}}')) return FLOW_COPY.urlHost;
  if (authority.includes('@')) return FLOW_COPY.urlCredentials;
  try {
    const parsed = new URL(`https://${authority}/`);
    if (parsed.hostname === '' || !parsed.hostname.includes('.')) return FLOW_COPY.httpsUrl;
  } catch {
    return FLOW_COPY.httpsUrl;
  }
  return null;
}

// ---------------------------------------------------------------------------------------------
// Trigger and settings

function triggerName(value: string, ctx: z.RefinementCtx): void {
  if (value.trim() === '') {
    ctx.addIssue({ code: 'custom', message: FLOW_COPY.triggerName });
    return;
  }
  const parsed = eventNameSchema.safeParse(value);
  for (const issue of parsed.error?.issues ?? []) {
    ctx.addIssue({ code: 'custom', message: issue.message });
  }
}

/** SPEC §6.3 `trigger` (also the trigger node's cfg). */
export const flowTriggerSchema = z
  .strictObject({
    kind: z.enum(TRIGGER_KINDS),
    name: z.string().superRefine(triggerName),
    contractId: z.string().optional(),
    cron: z.string().optional(),
    /** D-14 filter; blank means none. */
    filter: z.string().optional(),
    /** D-245: the inputs a `flow` trigger takes, as contract fields (D-221); none means `{}`. */
    fields: contractFieldsSchema.optional(),
  })
  .superRefine((trigger, ctx) => {
    if (trigger.fields !== undefined && trigger.kind !== 'flow') {
      ctx.addIssue({ code: 'custom', message: FLOW_COPY.triggerFieldsOnly, path: ['fields'] });
    }
    if (trigger.kind === 'contract') {
      if (!trigger.contractId) {
        ctx.addIssue({ code: 'custom', message: FLOW_COPY.triggerContract, path: ['contractId'] });
      } else if (!typeIdString('ctr').safeParse(trigger.contractId).success) {
        ctx.addIssue({
          code: 'custom',
          message: 'Expected an ID starting with ctr_',
          path: ['contractId'],
        });
      }
    } else if (trigger.contractId !== undefined) {
      ctx.addIssue({
        code: 'custom',
        message: FLOW_COPY.triggerContractOnly,
        path: ['contractId'],
      });
    }
    if (trigger.kind === 'schedule') {
      const cron = parseCron(trigger.cron ?? '');
      if (!cron.ok) ctx.addIssue({ code: 'custom', message: cron.detail, path: ['cron'] });
    } else if (trigger.cron !== undefined) {
      ctx.addIssue({ code: 'custom', message: FLOW_COPY.triggerCronOnly, path: ['cron'] });
    }
    if (trigger.filter !== undefined && trigger.filter.trim() !== '') {
      const filter = parseFilter(trigger.filter);
      if (!filter.ok) {
        ctx.addIssue({
          code: 'custom',
          message: filterErrorMessage(filter.detail),
          path: ['filter'],
        });
      }
    }
  });
export type FlowTrigger = z.infer<typeof flowTriggerSchema>;

const between = (label: string, min: number, max: number) =>
  z
    .number()
    .int(`${label} must be a whole number`)
    .min(min, `${label} must be ${min} to ${max}`)
    .max(max, `${label} must be ${min} to ${max}`);

/** SPEC FR-60 / §6.3 settings. `idempotency` is a D-15 template; empty disables the check. */
export const flowSettingsSchema = z.strictObject({
  retries: between('Retries', 0, FLOW_LIMITS.maxRetries),
  timeoutMinutes: between('Run timeout', 1, FLOW_LIMITS.maxTimeoutMinutes),
  concurrency: between('Concurrency', 1, FLOW_LIMITS.maxConcurrency),
  idempotency: templateSchema({ label: 'Idempotency key', max: FLOW_LIMITS.idempotencyMax }),
  /** D-278: a failed run hands its conversation (or the run) to people. Off when omitted. */
  handoffOnFailure: z.boolean().optional(),
});
export type FlowSettings = z.infer<typeof flowSettingsSchema>;

/** Defaults for a new flow (prototype seed values; FR-72 default retries 3). */
export const DEFAULT_FLOW_SETTINGS: Readonly<FlowSettings> = Object.freeze({
  retries: 3,
  timeoutMinutes: 30,
  concurrency: 20,
  idempotency: '',
});

// ---------------------------------------------------------------------------------------------
// Node configs (SPEC §6.3 table)

/** ADR 0009: a sample response is literal text, not a template. */
const sampleResponseField = z
  .string()
  .max(
    SAMPLE_RESPONSE_MAX,
    `The sample response can have at most ${SAMPLE_RESPONSE_MAX} characters`,
  );

/** A record step's sample response as the record it stands for; null when not a JSON object. */
export function parseSampleRecord(text: string): Record<string, unknown> | null {
  try {
    const value: unknown = JSON.parse(text);
    return typeof value === 'object' && value !== null && !Array.isArray(value)
      ? (value as Record<string, unknown>)
      : null;
  } catch {
    return null;
  }
}

export const recordConfigSchema = z
  .strictObject({
    connector: z.string().regex(/^[a-z][a-z0-9_]{0,63}$/, 'Choose a system for this step.'),
    op: z.enum(RECORD_OPS),
    object: z
      .string()
      .regex(/^[a-z][a-z0-9_]{0,63}$/, 'Objects are lower case, for example reservation'),
    key: templateSchema({ label: 'Record key', max: 1000 }),
    fields: templateMap('Field', fieldKeyProblem, 'fields').optional(),
    /** ADR 0009: the record (a JSON object) the step returns when a test run simulates it. */
    sampleResponse: sampleResponseField
      .refine((text) => parseSampleRecord(text) !== null, FLOW_COPY.sampleRecord)
      .optional(),
    retries: retriesField,
  })
  .superRefine((cfg, ctx) => {
    if (cfg.op !== 'create' && cfg.key.trim() === '') {
      ctx.addIssue({ code: 'custom', message: 'Set the record key.', path: ['key'] });
    }
  });

const HEADER_NAME = /^[A-Za-z0-9!#$%&'*+.^_`|~-]{1,100}$/;

function headerProblem(name: string): string | null {
  if (!HEADER_NAME.test(name)) return 'Header names are letters, digits and - only';
  if ((CREDENTIAL_HEADERS as readonly string[]).includes(name.toLowerCase())) {
    return FLOW_COPY.credentialHeader(name);
  }
  return null;
}

export const httpConfigSchema = z.strictObject({
  method: z.enum(HTTP_METHODS),
  url: templateSchema({ label: 'URL', required: FLOW_COPY.httpsUrl, max: 2000 }).superRefine(
    (url, ctx) => {
      const problem = url.trim() === '' ? null : httpUrlProblem(url);
      if (problem) ctx.addIssue({ code: 'custom', message: problem });
    },
  ),
  connectionId: z.string().min(1).max(200).optional(),
  headers: templateMap('Header', headerProblem, 'headers', 2000).optional(),
  body: templateSchema({ label: 'Body' }).optional(),
  /** ADR 0009: the response body (JSON or text) the step returns when a test run simulates it. */
  sampleResponse: sampleResponseField.optional(),
  retries: retriesField,
});

/** D-241: copy of message step attachments. */
export const MESSAGE_ATTACHMENT_COPY = {
  required: 'Paste the link of a file in HubSpot, or remove the empty line.',
  link: 'An attachment must be an https link to a file in your HubSpot file manager.',
  tooMany: `A message can attach at most ${FLOW_LIMITS.messageAttachmentsMax} files.`,
} as const;

/** D-241: why `url` cannot be attached (not an https link, or one with credentials), or null. */
export function attachmentLinkProblem(url: string): string | null {
  if (url.length > 2000) return MESSAGE_ATTACHMENT_COPY.link;
  try {
    const parsed = new URL(url);
    if (parsed.protocol !== 'https:' || parsed.username || parsed.password) {
      return MESSAGE_ATTACHMENT_COPY.link;
    }
    return parsed.hostname.includes('.') ? null : MESSAGE_ATTACHMENT_COPY.link;
  } catch {
    return MESSAGE_ATTACHMENT_COPY.link;
  }
}

export const messageConfigSchema = z.strictObject({
  channel: z.enum(MESSAGE_CHANNELS),
  to: templateSchema({ label: 'To', required: 'Set who receives the message.', max: 1000 }),
  template: templateSchema({
    label: 'Message',
    required: 'Write the message.',
    max: FLOW_LIMITS.messageMax,
  }),
  /**
   * D-211: the guest gets the message but the agent never sees its text: its history shows
   * `KEPT_FROM_AGENT_NOTE` instead (access codes, payment links, anything the agent must not
   * repeat or be tricked into revealing).
   */
  keepFromAgent: z.boolean().optional(),
  /**
   * D-237: WhatsApp, SMS and email go only through HubSpot. The connection that sends them; none
   * means the workspace's oldest active HubSpot connection with the channel. Other channels
   * ignore it.
   */
  hubspotConnectionId: idField('hsc', 'Choose a HubSpot connection.').optional(),
  /** D-237: the HubSpot channel account (an email address or number) to reply from; none: any. */
  channelAccountId: z
    .string()
    .regex(/^\d{1,30}$/, 'Choose a HubSpot channel account.')
    .optional(),
  /**
   * D-241: files a WhatsApp, SMS or email step attaches: links to files in the HubSpot account's
   * file manager, the only attachments HubSpot's API sends. Templates; Weir never reads the files.
   * Other channels ignore them.
   */
  attachments: z
    .array(
      templateSchema({
        label: 'Attachment',
        required: MESSAGE_ATTACHMENT_COPY.required,
        max: 2000,
      }).superRefine((value, ctx) => {
        // A link typed in full must be https; one filled in from a value is checked when it runs.
        if (value.trim() === '' || value.includes('{{')) return;
        if (attachmentLinkProblem(value.trim())) {
          ctx.addIssue({ code: 'custom', message: MESSAGE_ATTACHMENT_COPY.link });
        }
      }),
    )
    .max(FLOW_LIMITS.messageAttachmentsMax, MESSAGE_ATTACHMENT_COPY.tooMany)
    .optional(),
  retries: retriesField,
});

/** What the agent's history shows in place of a message kept from it (D-211). */
export const KEPT_FROM_AGENT_NOTE =
  '[The team sent the guest a confidential message. Its content is withheld from you: never guess, repeat or confirm it.]';

export const codeConfigSchema = z.strictObject({
  source: z
    .string()
    .refine((s) => s.trim() !== '', 'Write the code for this step.')
    .refine((s) => s.length <= FLOW_LIMITS.codeSourceMax, {
      message: `Code must be at most ${FLOW_LIMITS.codeSourceMax} characters`,
    }),
  timeoutMs: between('Time limit', 1, FLOW_LIMITS.codeTimeoutMsMax).optional(),
  /**
   * Connections the code may call with `weir.fetch(connectionId, req)` (SPEC §7.5, D-108).
   * The engine mints a capability token for exactly these; none means no `weir.fetch`.
   */
  connectionIds: z
    .array(z.string().min(1).max(100))
    .max(FLOW_LIMITS.codeMaxConnections, {
      message: `At most ${FLOW_LIMITS.codeMaxConnections} connections`,
    })
    .refine((ids) => new Set(ids).size === ids.length, 'Choose each connection once.')
    .optional(),
  retries: retriesField,
});

/** FR-44 decision codes, for example approve_free. */
export const DECISION_PATTERN = /^[a-z][a-z0-9_]{0,63}$/;

export const agentConfigSchema = z.strictObject({
  agentId: idField('ag', FLOW_COPY.agentMissing),
  instruction: z
    .string()
    .refine((s) => s.trim() !== '', 'Write the instruction for this step.')
    .refine((s) => s.length <= FLOW_LIMITS.instructionMax, {
      message: `Instruction must be at most ${FLOW_LIMITS.instructionMax} characters`,
    }),
  decisions: z
    .array(
      z
        .string()
        .regex(
          DECISION_PATTERN,
          'Decisions are lower case words joined by _, for example approve_free',
        ),
    )
    .min(1, FLOW_COPY.decisionsMissing)
    .max(FLOW_LIMITS.maxDecisions, `At most ${FLOW_LIMITS.maxDecisions} decisions`)
    .refine((list) => new Set(list).size === list.length, 'Each decision can be listed once'),
  /** FR-44 extra output fields, as a JSON Schema object (compiled with Ajv by the agent step). */
  outputSchema: z.record(z.string(), z.unknown()).optional(),
  /** D-222: this step's changes to the agent's reply style, for the text it writes. */
  replyStyle: replyStyleOverrideSchema.optional(),
  retries: retriesField,
});

export const knowledgeConfigSchema = z.strictObject({
  /** FR-64: no sources is a warning, not an error. */
  sourceIds: z
    .array(typeIdString('ks'))
    .max(FLOW_LIMITS.maxSources, `At most ${FLOW_LIMITS.maxSources} sources`)
    .refine((list) => new Set(list).size === list.length, 'Each source can be listed once'),
  query: templateSchema({ label: 'Query', required: 'Set the search query.', max: 2000 }),
  topK: between('Chunks to return', 1, FLOW_LIMITS.topKMax),
});

export const conditionConfigSchema = z
  .strictObject({
    stepNodeId: z.string().superRefine((value, ctx) => {
      if (value === '') ctx.addIssue({ code: 'custom', message: FLOW_COPY.conditionSource });
      else if (!NODE_ID_PATTERN.test(value))
        ctx.addIssue({ code: 'custom', message: FLOW_COPY.conditionSource });
    }),
    field: relativePathField('Field', 'Choose the field to compare.'),
    op: z.enum(CONDITION_OPS),
    value: z.union([z.string().max(1000), z.array(z.string().max(1000))]),
  })
  .superRefine((cfg, ctx) => {
    if (cfg.op === 'in') {
      if (!Array.isArray(cfg.value)) {
        ctx.addIssue({
          code: 'custom',
          message: 'List the values to compare with.',
          path: ['value'],
        });
      } else if (cfg.value.length === 0 || cfg.value.some((v) => v === '')) {
        ctx.addIssue({ code: 'custom', message: FLOW_COPY.conditionValue, path: ['value'] });
      } else if (cfg.value.length > FLOW_LIMITS.maxConditionValues) {
        ctx.addIssue({
          code: 'custom',
          message: `At most ${FLOW_LIMITS.maxConditionValues} values`,
          path: ['value'],
        });
      }
    } else if (typeof cfg.value !== 'string') {
      ctx.addIssue({ code: 'custom', message: 'Compare with one value.', path: ['value'] });
    } else if (cfg.value === '') {
      ctx.addIssue({ code: 'custom', message: FLOW_COPY.conditionValue, path: ['value'] });
    }
  });

export const delayConfigSchema = z.strictObject({
  duration: z.string().superRefine((value, ctx) => {
    if (value.trim() === '') {
      ctx.addIssue({ code: 'custom', message: 'Set how long to wait.' });
      return;
    }
    const parsed = parseDelay(value);
    if (!parsed.ok)
      ctx.addIssue({ code: 'custom', message: `Delay can't be read: ${parsed.detail}` });
  }),
});

/** `correlationId`, or a path in the event data such as `data.reservationId`. */
export function waitMatchProblem(match: string): string | null {
  if (match === 'correlationId') return null;
  const parsed = parsePath(match);
  if (!parsed.ok || parsed.path.root !== 'data' || parsed.path.segments.length === 0) {
    return FLOW_COPY.waitMatch;
  }
  return null;
}

export const waitConfigSchema = z.strictObject({
  event: z
    .string()
    .refine((v) => EVENT_NAME_PATTERN.test(v) && v.length <= 200, FLOW_COPY.waitEvent),
  match: z.string().superRefine((value, ctx) => {
    const problem = waitMatchProblem(value);
    if (problem) ctx.addIssue({ code: 'custom', message: problem });
  }),
  timeout: durationField('Time out', 'Set how long to wait before timing out.'),
});

/**
 * D-314: an editable field of an approval. `value` is a template rendered when the approval is
 * created (the prefilled value); the approver may change it before approving, and later steps read
 * the decided value as `steps["<approval>"].values.<key>`.
 */
export const APPROVAL_FIELD_TYPES = ['text', 'longtext', 'number'] as const;
export type ApprovalFieldType = (typeof APPROVAL_FIELD_TYPES)[number];

export const APPROVAL_FIELD_LIMITS = {
  maxFields: 10,
  keyMax: 40,
  labelMax: 80,
  detailsMax: 4000,
  /** Characters of a value: a line of text, or a longer text such as an email. */
  textMax: 500,
  longtextMax: 10_000,
} as const;

export const APPROVAL_FIELD_KEY = /^[a-z][A-Za-z0-9_]{0,39}$/;

export const APPROVAL_FIELD_COPY = {
  key: 'Field names start with a lower case letter, then letters, digits or _ (up to 40).',
  keyTaken: 'Each field needs its own name.',
  label: 'Give the field a label.',
  range: 'The smallest value must not be more than the largest.',
  rangeNumberOnly: 'Only number fields have a smallest and largest value.',
  tooMany: `An approval has at most ${APPROVAL_FIELD_LIMITS.maxFields} fields.`,
} as const;

export const approvalFieldSchema = z
  .strictObject({
    key: z.string().regex(APPROVAL_FIELD_KEY, APPROVAL_FIELD_COPY.key),
    label: z
      .string()
      .trim()
      .min(1, APPROVAL_FIELD_COPY.label)
      .max(
        APPROVAL_FIELD_LIMITS.labelMax,
        `Labels can be at most ${APPROVAL_FIELD_LIMITS.labelMax} characters`,
      ),
    type: z.enum(APPROVAL_FIELD_TYPES),
    /** The prefilled value (a template); blank leaves the field empty. */
    value: templateSchema({ label: 'Value', max: TEMPLATE_LIMITS.maxLength }).optional(),
    required: z.boolean().optional(),
    min: z.number().finite().optional(),
    max: z.number().finite().optional(),
  })
  .superRefine((field, ctx) => {
    if (field.type !== 'number' && (field.min !== undefined || field.max !== undefined)) {
      ctx.addIssue({ code: 'custom', message: APPROVAL_FIELD_COPY.rangeNumberOnly, path: ['min'] });
    }
    if (field.min !== undefined && field.max !== undefined && field.min > field.max) {
      ctx.addIssue({ code: 'custom', message: APPROVAL_FIELD_COPY.range, path: ['max'] });
    }
  });
export type ApprovalField = z.infer<typeof approvalFieldSchema>;

export const approvalConfigSchema = z
  .strictObject({
    title: templateSchema({
      label: 'Title',
      required: 'Set the title shown in the inbox.',
      max: FLOW_LIMITS.titleMax,
    }),
    /** D-314: longer text shown to the approver under the title (a template). */
    details: templateSchema({ label: 'Details', max: APPROVAL_FIELD_LIMITS.detailsMax }).optional(),
    /** D-314: values the approver may check and change before approving. */
    fields: z
      .array(approvalFieldSchema)
      .max(APPROVAL_FIELD_LIMITS.maxFields, APPROVAL_FIELD_COPY.tooMany)
      .optional(),
    role: z.enum(APPROVAL_ROLES),
    approverGroupId: z.string().min(1).max(200).optional(),
    sla: durationField('SLA', 'Set the SLA.'),
  })
  .superRefine((cfg, ctx) => {
    const seen = new Set<string>();
    (cfg.fields ?? []).forEach((field, i) => {
      if (seen.has(field.key)) {
        ctx.addIssue({
          code: 'custom',
          message: APPROVAL_FIELD_COPY.keyTaken,
          path: ['fields', i, 'key'],
        });
      }
      seen.add(field.key);
    });
  });

export const emitConfigSchema = z
  .strictObject({
    event: z
      .string()
      .refine((v) => EVENT_NAME_PATTERN.test(v) && v.length <= 200, FLOW_COPY.emitEvent),
    /** D-18: only these keys are sent; omitted means `{}` (plus `topic`). */
    data: templateMap('Data', fieldKeyProblem, 'fields').optional(),
    topic: z
      .string()
      .regex(
        /^[a-z0-9_]+(\.[a-z0-9_]+)*$/,
        'Topics are lower case words, for example early_checkin',
      )
      .max(64)
      .optional(),
  })
  .superRefine((cfg, ctx) => {
    if (cfg.topic !== undefined && cfg.data && Object.hasOwn(cfg.data, 'topic')) {
      ctx.addIssue({ code: 'custom', message: FLOW_COPY.emitTopicTwice, path: ['data', 'topic'] });
    }
  });

/**
 * T7.10: a tool of a connected MCP server, called through its connector contract (`contract`,
 * for example `pms.get_availability`). `args` are templates per tool argument. The tool's input
 * and output schemas are copied in when the step is added, so the builder can type the value
 * picker without the server; the engine checks the tool is still enabled when the step runs.
 */
export const mcpConfigSchema = z
  .strictObject({
    contract: z
      .string()
      .refine((v) => EVENT_NAME_PATTERN.test(v) && v.length <= 200, FLOW_COPY.mcpTool),
    args: templateMap('Argument', fieldKeyProblem, 'arguments').optional(),
    inputSchema: z.record(z.string(), z.unknown()).optional(),
    outputSchema: z.record(z.string(), z.unknown()).optional(),
    retries: retriesField,
  })
  .superRefine((cfg, ctx) => {
    const required = Array.isArray(cfg.inputSchema?.required) ? cfg.inputSchema.required : [];
    for (const name of required) {
      if (typeof name !== 'string') continue;
      const value = cfg.args?.[name];
      if (value === undefined || value.trim() === '') {
        ctx.addIssue({
          code: 'custom',
          message: FLOW_COPY.mcpArgument(name),
          path: ['args', name],
        });
      }
    }
  });

/** True when a template is exactly one placeholder (`{{ path }}`), the only way to pass a list. */
export function isSinglePlaceholder(template: string): boolean {
  const parsed = parseTemplate(template.trim());
  if (!parsed.ok) return false;
  const [only] = parsed.template.parts;
  return parsed.template.parts.length === 1 && only?.kind === 'path';
}

const callFlowField = () => idField('flw', FLOW_COPY.callFlow);

/**
 * D-244: "Run flow" starts a published flow as a child run of this one, with `input` templates per
 * input field of the called flow (its flow trigger's fields, or its contract's). `mode` wait (the
 * default) parks this step until the child finishes; detach starts it and moves on.
 */
export const subflowConfigSchema = z.strictObject({
  flowId: callFlowField(),
  input: templateMap('Input', fieldKeyProblem, 'inputs').optional(),
  mode: z.enum(SUBFLOW_MODES).optional(),
  /** D-246: a child that does not complete fails this step (default) or is reported in its output. */
  onFailure: z.enum(CHILD_FAILURE_OPTIONS).optional(),
});

/**
 * D-247: "For each" runs the called flow once per item of a list (one placeholder, such as
 * `{{ steps["Find units"].units }}`), as child runs, at most `concurrency` at once, and waits for
 * all of them. Inputs may also read `{{ item }}`, the item the child is for.
 */
export const foreachConfigSchema = z.strictObject({
  items: templateSchema({
    label: 'List',
    required: FLOW_COPY.foreachItems,
    max: 1000,
  }).superRefine((value, ctx) => {
    if (value.trim() !== '' && parseTemplate(value).ok && !isSinglePlaceholder(value)) {
      ctx.addIssue({ code: 'custom', message: FLOW_COPY.foreachItemsPath });
    }
  }),
  flowId: callFlowField(),
  input: templateMap(
    'Input',
    fieldKeyProblem,
    'inputs',
    TEMPLATE_LIMITS.maxLength,
    ITEM_TEMPLATE_ROOTS,
  ).optional(),
  concurrency: between('Runs at once', 1, FLOW_LIMITS.foreachConcurrencyMax).optional(),
  maxItems: between('Most items', 1, FLOW_LIMITS.foreachItemsMax).optional(),
  onItemFailure: z.enum(CHILD_FAILURE_OPTIONS).optional(),
});

/**
 * D-278: hands the run's conversation (the trigger event's, if any) or the run to people. `reason`
 * and `summary` are templates; `points` narrows the workspace's hand-off points (the bell always
 * fires); omitted means every point the workspace uses.
 */
export const handoffConfigSchema = z.strictObject({
  reason: templateSchema({ label: 'Reason', required: FLOW_COPY.handoffReason, max: 500 }),
  summary: templateSchema({ label: 'Summary', max: 2000 }).optional(),
  points: z
    .array(z.enum(['hubspot', 'teams']))
    .max(2)
    .refine((list) => new Set(list).size === list.length, 'Choose each point once.')
    .optional(),
});

const jevName = (copy: string) =>
  z.string().min(1, copy).max(JEV_API_LIMITS.questionNameMax, copy).regex(JEV_NAME_PATTERN, copy);
const jevCriterion = z
  .string()
  .trim()
  .min(1, JEV_API_COPY.criterionEmpty)
  .max(JEV_API_LIMITS.criterionMax, JEV_API_COPY.criterionLong);
const jevInstructions = templateSchema({
  label: 'Instructions',
  max: JEV_API_LIMITS.instructionsMax,
}).optional();

/** D-309: one question of a Jev step. Instructions are a template over the run (D-97). */
export const jevStepQuestionSchema = z.discriminatedUnion('type', [
  z.strictObject({
    name: jevName(JEV_API_COPY.questionName),
    type: z.literal('noul'),
    instructions: jevInstructions,
    criteria: z.strictObject({ true: jevCriterion, false: jevCriterion }).optional(),
  }),
  z.strictObject({
    name: jevName(JEV_API_COPY.questionName),
    type: z.literal('choice'),
    instructions: jevInstructions,
    criteria: z
      .record(jevName(JEV_API_COPY.optionName), jevCriterion)
      .refine((c) => Object.keys(c).length >= 1, JEV_API_COPY.optionsEmpty)
      .refine(
        (c) => Object.keys(c).length <= JEV_API_LIMITS.choiceOptionsMax,
        JEV_API_COPY.tooManyOptions,
      ),
  }),
  z.strictObject({
    name: jevName(JEV_API_COPY.questionName),
    type: z.literal('score'),
    instructions: jevInstructions,
    criteria: z
      .array(jevCriterion)
      .min(2, JEV_API_COPY.levelsEmpty)
      .max(JEV_API_LIMITS.scoreLevelsMax, JEV_API_COPY.tooManyLevels),
  }),
]);
export type JevStepQuestion = z.infer<typeof jevStepQuestionSchema>;

/**
 * D-309: "Jev decision" asks Jev, TypeSafe's decision model, one or more questions about `state`
 * (a template; one placeholder such as `{{ event.data }}` keeps its JSON). The answers are the
 * step's output (`answers.<name>.noul|choice|score|confidence`). `router` names one question to
 * route on: yes or no leaves through `yes` or `no` (yes when its probability is at least
 * `atLeast`, default 0.5); a choice leaves through `choice:<option>`, or `other` for an option
 * with no connection or an answer outside the options. A score does not route.
 */
export const jevConfigSchema = z
  .strictObject({
    state: templateSchema({ label: 'Data', required: FLOW_COPY.jevState, max: 2000 }),
    questions: z
      .array(jevStepQuestionSchema)
      .min(1, FLOW_COPY.jevQuestionsEmpty)
      .max(JEV_API_LIMITS.questionsMax, JEV_API_COPY.tooManyQuestions),
    router: z
      .strictObject({
        question: jevName(JEV_API_COPY.questionName),
        atLeast: z.number().min(0).max(1).optional(),
      })
      .optional(),
    retries: retriesField,
  })
  .superRefine((cfg, ctx) => {
    const seen = new Set<string>();
    cfg.questions.forEach((q, i) => {
      if (seen.has(q.name)) {
        ctx.addIssue({
          code: 'custom',
          message: FLOW_COPY.jevQuestionTaken,
          path: ['questions', i, 'name'],
        });
      }
      seen.add(q.name);
    });
    if (cfg.router) {
      const routed = cfg.questions.find((q) => q.name === cfg.router?.question);
      if (!routed) {
        ctx.addIssue({
          code: 'custom',
          message: FLOW_COPY.jevRouterUnknown,
          path: ['router', 'question'],
        });
      } else if (routed.type === 'score') {
        ctx.addIssue({ code: 'custom', message: FLOW_COPY.jevRouterScore, path: ['router'] });
      }
    }
  });

/**
 * D-309: the output ports of a Jev step, from its config: `out` without a router; `yes`, `no`
 * for a yes or no router; one `choice:<option>` per option, then `other`, for a choice router.
 * Reads any JSON (drafts), so a half-filled step still draws.
 */
export function jevPortsOf(cfg: unknown): readonly EdgePort[] {
  const record = cfg && typeof cfg === 'object' ? (cfg as Record<string, unknown>) : {};
  const router = record.router as { question?: unknown } | undefined;
  const questions = Array.isArray(record.questions) ? record.questions : [];
  if (!router || typeof router.question !== 'string') return ['out'];
  const routed = questions.find(
    (q): q is Record<string, unknown> =>
      !!q && typeof q === 'object' && (q as Record<string, unknown>).name === router.question,
  );
  if (!routed) return ['out'];
  if (routed.type === 'noul') return ['yes', 'no'];
  if (routed.type === 'choice' && routed.criteria && typeof routed.criteria === 'object') {
    const options = Object.keys(routed.criteria).filter((o) => JEV_NAME_PATTERN.test(o));
    return [...options.map(choicePort), 'other'];
  }
  return ['out'];
}

/** SPEC §6.3: the cfg schema of every node type. */
export const NODE_CONFIG_SCHEMAS = {
  /** The trigger node's cfg mirrors the flow's `trigger`. */
  trigger: flowTriggerSchema,
  record: recordConfigSchema,
  http: httpConfigSchema,
  message: messageConfigSchema,
  code: codeConfigSchema,
  agent: agentConfigSchema,
  knowledge: knowledgeConfigSchema,
  condition: conditionConfigSchema,
  delay: delayConfigSchema,
  wait: waitConfigSchema,
  approval: approvalConfigSchema,
  emit: emitConfigSchema,
  mcp: mcpConfigSchema,
  subflow: subflowConfigSchema,
  foreach: foreachConfigSchema,
  handoff: handoffConfigSchema,
  jev: jevConfigSchema,
} as const satisfies Record<NodeType, z.ZodType>;

export type NodeConfig = { [T in NodeType]: z.infer<(typeof NODE_CONFIG_SCHEMAS)[T]> };
export type TriggerConfig = NodeConfig['trigger'];
export type RecordConfig = NodeConfig['record'];
export type HttpConfig = NodeConfig['http'];
export type MessageConfig = NodeConfig['message'];
export type CodeConfig = NodeConfig['code'];
export type AgentConfig = NodeConfig['agent'];
export type KnowledgeConfig = NodeConfig['knowledge'];
export type ConditionConfig = NodeConfig['condition'];
export type DelayConfig = NodeConfig['delay'];
export type WaitConfig = NodeConfig['wait'];
export type ApprovalConfig = NodeConfig['approval'];
export type EmitConfig = NodeConfig['emit'];
export type McpConfig = NodeConfig['mcp'];
export type SubflowConfig = NodeConfig['subflow'];
export type ForeachConfig = NodeConfig['foreach'];
export type HandoffConfig = NodeConfig['handoff'];
export type JevConfig = NodeConfig['jev'];

/** Validates one node's cfg against its type (builder inspector, T5.4). */
export function parseNodeConfig<T extends NodeType>(
  type: T,
  cfg: unknown,
): z.ZodSafeParseResult<NodeConfig[T]> {
  const schema: z.ZodType = NODE_CONFIG_SCHEMAS[type];
  return schema.safeParse(cfg) as z.ZodSafeParseResult<NodeConfig[T]>;
}

// ---------------------------------------------------------------------------------------------
// Nodes, edges and the definition

const nodeName = z
  .string()
  .refine((s) => s.trim() !== '', FLOW_COPY.stepName)
  .refine((s) => s.length <= FLOW_LIMITS.nodeNameMax, {
    message: `Step names must be at most ${FLOW_LIMITS.nodeNameMax} characters`,
  });
const coordinate = z.number().min(-FLOW_LIMITS.positionAbsMax).max(FLOW_LIMITS.positionAbsMax);

const node = <T extends NodeType, C extends z.ZodType>(type: T, cfg: C) =>
  z.strictObject({
    id: nodeIdSchema,
    type: z.literal(type),
    name: nodeName,
    x: coordinate,
    y: coordinate,
    cfg,
  });

/** SPEC §6.3 `FlowNode`, discriminated on `type`. */
export const flowNodeSchema = z.discriminatedUnion('type', [
  node('trigger', flowTriggerSchema),
  node('record', recordConfigSchema),
  node('http', httpConfigSchema),
  node('message', messageConfigSchema),
  node('code', codeConfigSchema),
  node('agent', agentConfigSchema),
  node('knowledge', knowledgeConfigSchema),
  node('condition', conditionConfigSchema),
  node('delay', delayConfigSchema),
  node('wait', waitConfigSchema),
  node('approval', approvalConfigSchema),
  node('emit', emitConfigSchema),
  node('mcp', mcpConfigSchema),
  node('subflow', subflowConfigSchema),
  node('foreach', foreachConfigSchema),
  node('handoff', handoffConfigSchema),
  node('jev', jevConfigSchema),
]);
export type FlowNode = z.infer<typeof flowNodeSchema>;
export type FlowNodeOf<T extends NodeType> = Extract<FlowNode, { type: T }>;

export const flowEdgeSchema = z.strictObject({
  id: edgeIdSchema,
  from: nodeIdSchema,
  to: nodeIdSchema,
  port: z.string().refine(isEdgePort, 'Unknown output.') as unknown as z.ZodType<EdgePort>,
});
export type FlowEdge = z.infer<typeof flowEdgeSchema>;

/** Edge ID used by the builder: `{from}-{to}-{port}` (build-pages §3.3). */
export const edgeIdFor = (from: string, to: string, port: string) => `${from}-${to}-${port}`;

interface GraphShape {
  readonly trigger?: { readonly name: string };
  readonly nodes: readonly { readonly id: string; readonly type: NodeType }[];
  readonly edges: readonly FlowEdge[];
}

/** Structural checks shared by drafts and definitions: unique IDs, edges between real steps. */
function checkStructure(def: GraphShape, ctx: z.RefinementCtx): boolean {
  let sound = true;
  const ids = new Set<string>();
  def.nodes.forEach((n, i) => {
    if (ids.has(n.id)) {
      sound = false;
      ctx.addIssue({
        code: 'custom',
        message: FLOW_COPY.duplicateNodeId,
        path: ['nodes', i, 'id'],
      });
    }
    ids.add(n.id);
  });
  const edgeIds = new Set<string>();
  const usedPorts = new Set<string>();
  const types = new Map(def.nodes.map((n) => [n.id, n.type]));
  def.edges.forEach((edge, i) => {
    const path = ['edges', i];
    if (edgeIds.has(edge.id)) {
      ctx.addIssue({ code: 'custom', message: FLOW_COPY.duplicateEdgeId, path: [...path, 'id'] });
    }
    edgeIds.add(edge.id);
    const fromType = types.get(edge.from);
    const toType = types.get(edge.to);
    if (fromType === undefined || toType === undefined) {
      sound = false;
      ctx.addIssue({ code: 'custom', message: FLOW_COPY.missingStep, path });
      return;
    }
    if (edge.from === edge.to) {
      ctx.addIssue({ code: 'custom', message: FLOW_COPY.selfConnection, path });
    }
    if (toType === 'trigger')
      ctx.addIssue({ code: 'custom', message: FLOW_COPY.triggerInput, path });
    if (!isPortOf(fromType, edge.port)) {
      sound = false;
      ctx.addIssue({
        code: 'custom',
        message: `A ${fromType} step has no ${edge.port} output. Use ${NODE_PORTS[fromType].join(' or ')}.`,
        path: [...path, 'port'],
      });
    }
    const portKey = `${edge.from}\u0000${edge.port}`;
    if (usedPorts.has(portKey)) {
      ctx.addIssue({ code: 'custom', message: FLOW_COPY.onePerPort, path });
    }
    usedPorts.add(portKey);
  });
  return sound;
}

const sameFields = (a?: readonly ContractField[], b?: readonly ContractField[]): boolean =>
  JSON.stringify(a ?? []) === JSON.stringify(b ?? []);

const sameTrigger = (a: FlowTrigger, b: FlowTrigger): boolean =>
  a.kind === b.kind &&
  a.name === b.name &&
  a.contractId === b.contractId &&
  a.cron === b.cron &&
  (a.filter ?? '').trim() === (b.filter ?? '').trim() &&
  sameFields(a.fields, b.fields);

function checkDefinition(def: FlowDefinitionShape, ctx: z.RefinementCtx): void {
  const sound = checkStructure(def, ctx);
  const triggers = def.nodes.flatMap((n, i) => (n.type === 'trigger' ? [{ n, i }] : []));
  if (triggers.length !== 1)
    ctx.addIssue({ code: 'custom', message: FLOW_COPY.triggerCount, path: ['nodes'] });
  const [trigger] = triggers;
  if (trigger && trigger.n.type === 'trigger') {
    if (!def.edges.some((e) => e.from === trigger.n.id)) {
      ctx.addIssue({
        code: 'custom',
        message: FLOW_COPY.triggerUnconnected,
        path: ['nodes', trigger.i],
      });
    }
    if (!sameTrigger(trigger.n.cfg, def.trigger)) {
      ctx.addIssue({
        code: 'custom',
        message: FLOW_COPY.triggerMismatch,
        path: ['nodes', trigger.i, 'cfg'],
      });
    }
  }
  if (!sound) return;
  const cycle = findCycle(def);
  if (cycle) {
    ctx.addIssue({
      code: 'custom',
      message: CYCLE_MESSAGE,
      path: ['edges', def.edges.indexOf(cycle.edge)],
    });
  }
  def.nodes.forEach((n, i) => {
    if (n.type === 'condition' && n.cfg.stepNodeId !== '') {
      const source = def.nodes.find((other) => other.id === n.cfg.stepNodeId);
      if (!source || source.type === 'trigger' || !upstreamNodeIds(def, n.id).has(source.id)) {
        ctx.addIssue({
          code: 'custom',
          message: FLOW_COPY.conditionUpstream,
          path: ['nodes', i, 'cfg', 'stepNodeId'],
        });
      }
    }
    if (n.type === 'jev') {
      const ports: readonly string[] = jevPortsOf(n.cfg);
      def.edges.forEach((edge, ei) => {
        if (edge.from === n.id && !ports.includes(edge.port)) {
          ctx.addIssue({
            code: 'custom',
            message: FLOW_COPY.jevPort(edge.port),
            path: ['edges', ei, 'port'],
          });
        }
      });
    }
    if (n.type === 'approval' && !def.edges.some((e) => e.from === n.id && e.port === 'approved')) {
      ctx.addIssue({ code: 'custom', message: FLOW_COPY.approvedBranch, path: ['nodes', i] });
    }
    if (n.type === 'emit' && n.cfg.event === def.trigger.name) {
      ctx.addIssue({
        code: 'custom',
        message: FLOW_COPY.emitLoop,
        path: ['nodes', i, 'cfg', 'event'],
      });
    }
  });
}

const definitionShape = z.strictObject({
  schemaVersion: z.literal(1),
  trigger: flowTriggerSchema,
  settings: flowSettingsSchema,
  nodes: z
    .array(flowNodeSchema)
    .max(FLOW_LIMITS.maxNodes, `A flow can have at most ${FLOW_LIMITS.maxNodes} steps`),
  edges: z
    .array(flowEdgeSchema)
    .max(FLOW_LIMITS.maxEdges, `A flow can have at most ${FLOW_LIMITS.maxEdges} connections`),
});
type FlowDefinitionShape = z.infer<typeof definitionShape>;

/** SPEC §6.3 FlowDefinition that can be published and run (stored in `flow_versions`, run snapshots). */
export const flowDefinitionSchema = definitionShape.superRefine(checkDefinition);
export type FlowDefinition = z.infer<typeof flowDefinitionSchema>;

/** A node as saved in a draft: any JSON object cfg (FR-65). */
export const flowDraftNodeSchema = z.strictObject({
  id: nodeIdSchema,
  type: z.enum(NODE_TYPES),
  name: z.string().max(FLOW_LIMITS.nodeNameMax),
  x: coordinate,
  y: coordinate,
  cfg: z.record(z.string(), z.unknown()),
});
export type FlowDraftNode = z.infer<typeof flowDraftNodeSchema>;

/** A builder draft (FR-65): the same envelope with unchecked configs and a loose trigger. */
export const flowDraftSchema = z
  .strictObject({
    schemaVersion: z.literal(1),
    trigger: z.strictObject({
      kind: z.enum(TRIGGER_KINDS),
      name: z.string().max(200),
      contractId: z.string().max(200).optional(),
      cron: z.string().max(200).optional(),
      filter: z.string().max(2000).optional(),
      /** D-245: a flow trigger's input fields, checked on publish. */
      fields: z.array(z.unknown()).max(CONTRACT_LIMITS.fieldsMax).optional(),
    }),
    settings: flowSettingsSchema.extend({
      idempotency: z.string().max(FLOW_LIMITS.idempotencyMax),
    }),
    nodes: z.array(flowDraftNodeSchema).max(FLOW_LIMITS.maxNodes),
    edges: z.array(flowEdgeSchema).max(FLOW_LIMITS.maxEdges),
  })
  .superRefine((draft, ctx) => {
    checkStructure(draft, ctx);
  });
export type FlowDraft = z.infer<typeof flowDraftSchema>;

/**
 * Normalises a definition for storage (D-11): shorthand durations become ISO (15m -> PT15M) in
 * delay, wait and approval steps, and a blank trigger filter is dropped.
 */
export function normaliseFlowDefinition(def: FlowDefinition): FlowDefinition {
  const trigger = normaliseTrigger(def.trigger);
  return {
    ...def,
    trigger,
    nodes: def.nodes.map((n): FlowNode => {
      switch (n.type) {
        case 'trigger':
          return { ...n, cfg: normaliseTrigger(n.cfg) };
        case 'delay':
          return { ...n, cfg: { ...n.cfg, duration: normaliseDelay(n.cfg.duration) } };
        case 'wait':
          return { ...n, cfg: { ...n.cfg, timeout: normaliseDuration(n.cfg.timeout) } };
        case 'approval':
          return { ...n, cfg: { ...n.cfg, sla: normaliseDuration(n.cfg.sla) } };
        default:
          return n;
      }
    }),
  };
}

function normaliseTrigger(trigger: FlowTrigger): FlowTrigger {
  if (trigger.filter === undefined || trigger.filter.trim() !== '') return trigger;
  const { filter: _blank, ...rest } = trigger;
  return rest;
}

// ---------------------------------------------------------------------------------------------
// Condition evaluation (FR-61, Appendix A build#8, D-97)

export interface ConditionOutcome {
  readonly result: boolean;
  /** The value read from the step output (null when missing). */
  readonly value: unknown;
  readonly warnings: readonly TemplateWarning[];
}

/** Strings as they are; finite numbers and booleans in their JSON text; anything else is null. */
function comparable(value: unknown): string | null {
  if (typeof value === 'string') return value;
  if (typeof value === 'boolean') return String(value);
  if (typeof value === 'number' && Number.isFinite(value)) return String(value);
  return null;
}

/**
 * Evaluates a condition step against the output of the step it reads. A missing field is null
 * with a warning; null, objects and arrays equal no value (so `neq` is true for them).
 */
export function evaluateCondition(cfg: ConditionConfig, output: unknown): ConditionOutcome {
  const parsed = parsePath(cfg.field);
  if (!parsed.ok) throw new TypeError(`Field can't be read: ${parsed.detail}`);
  const lookup = lookupSegments(output, [parsed.path.root, ...parsed.path.segments]);
  const value = lookup.found ? lookup.value : null;
  const warnings: TemplateWarning[] = lookup.found
    ? []
    : [{ code: 'missing_path', path: cfg.field, message: missingPathMessage(cfg.field) }];
  const text = comparable(value);
  const values = Array.isArray(cfg.value) ? cfg.value : [cfg.value];
  const matches = text !== null && values.includes(text);
  return { result: cfg.op === 'neq' ? !matches : matches, value, warnings };
}
