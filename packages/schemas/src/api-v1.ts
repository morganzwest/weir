// HTTP API v1 read and action routes (SPEC §8, FR-112, D-161): runs, approvals, the ledger, events
// and contract calls. Query strings, bodies and response shapes, shared by the api's route schemas
// (which become the OpenAPI document) and core's key-scoped queries. `POST /v1/events` lives in
// api-events.ts (D-87).
//
// Lists use opaque cursors: `nextCursor` is null on the last page, otherwise it is passed back
// unchanged as `cursor`. Runs and approvals list newest first; the ledger lists by `seq` ascending,
// so an export or sync can resume after the last entry it stored.

import { z } from 'zod';
import { AGENT_STATUSES } from './agent';
import { APPROVAL_DECISIONS, APPROVAL_RISKS, APPROVAL_STATUSES } from './approval';
import { CONTRACT_RISKS, CONTRACT_STATUSES } from './contract';
import { EVENT_STATUSES, eventNameSchema, typeIdString, weirEventSchema } from './event';
import { FLOW_STATUSES, flowDraftSchema, TRIGGER_KINDS } from './flow';
import { NODE_TYPES } from './flow-graph';
import { STEP_STATUSES, stepLogSchema } from './flow-step';
import {
  FLOW_LIST_FILTERS,
  flowDescriptionSchema,
  flowNameSchema,
  publishNoteSchema,
} from './flow-storage';
import { LEDGER_TYPE_PATTERN, ledgerEntrySchema, ledgerVerificationSchema } from './ledger';
import { RUN_STATUSES } from './runs';

/** Default and largest page sizes of the v1 lists. */
export const API_PAGE_LIMITS = { default: 50, max: 200 } as const;

/** Detail of the 400 for a cursor that was not issued by this API (or was edited). */
export const API_CURSOR_INVALID = 'The cursor is not valid. Use the nextCursor of the last page.';

const limitSchema = z.coerce
  .number()
  .int('Use a whole number.')
  .min(1, 'Use at least 1.')
  .max(API_PAGE_LIMITS.max, `Use at most ${API_PAGE_LIMITS.max}.`)
  .default(API_PAGE_LIMITS.default)
  .describe(`Items per page, 1 to ${API_PAGE_LIMITS.max} (default ${API_PAGE_LIMITS.default})`);

const cursorSchema = z
  .string()
  .min(1)
  .max(200)
  .describe('The nextCursor of the previous page')
  .optional();

/** Position of a newest-first list: the last row's creation time and ID. */
export interface TimeCursor {
  t: string;
  id: string;
}

// Cursor text is ASCII only (instants, TypeIDs, digits), so btoa/atob work in Node and browsers.
const toBase64Url = (text: string): string =>
  btoa(text).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');

/** Decodes base64url; throws on characters outside the alphabet. */
function fromBase64Url(text: string): string {
  if (!/^[A-Za-z0-9_-]*$/.test(text)) throw new Error('not base64url');
  return atob(text.replace(/-/g, '+').replace(/_/g, '/'));
}

/** Encodes a newest-first position as an opaque cursor. */
export function encodeTimeCursor(cursor: TimeCursor): string {
  return toBase64Url(JSON.stringify([cursor.t, cursor.id]));
}

/** An instant as Postgres or ISO 8601 writes it, to microseconds (keysets must not round). */
const INSTANT = /^\d{4}-\d{2}-\d{2}[T ]\d{2}:\d{2}:\d{2}(\.\d{1,6})?(Z|[+-]\d{2}(:?\d{2})?)$/;

/** Decodes a cursor from {@link encodeTimeCursor}; null when it is not one for `idPrefix`. */
export function decodeTimeCursor(cursor: string, idPrefix: string): TimeCursor | null {
  try {
    const value: unknown = JSON.parse(fromBase64Url(cursor));
    if (!Array.isArray(value) || value.length !== 2) return null;
    const [t, id] = value as unknown[];
    if (typeof t !== 'string' || !INSTANT.test(t)) return null;
    if (!typeIdString(idPrefix).safeParse(id).success) return null;
    return { t, id: id as string };
  } catch {
    return null;
  }
}

/** Encodes a ledger position (the last `seq` returned). */
export const encodeSeqCursor = (seq: number): string => toBase64Url(`seq:${seq}`);

/** Decodes a cursor from {@link encodeSeqCursor}; null when it is not one. */
export function decodeSeqCursor(cursor: string): number | null {
  let text: string;
  try {
    text = fromBase64Url(cursor);
  } catch {
    return null;
  }
  const match = /^seq:(\d{1,15})$/.exec(text);
  if (!match?.[1]) return null;
  const seq = Number(match[1]);
  return Number.isSafeInteger(seq) ? seq : null;
}

// ---------------------------------------------------------------------------------------------
// Runs

export const apiRunListQuerySchema = z.strictObject({
  status: z.enum(RUN_STATUSES).optional().describe('Only runs with this status'),
  flowId: typeIdString('flw').optional().describe('Only runs of this flow'),
  test: z
    .enum(['true', 'false'])
    .default('false')
    .transform((value) => value === 'true')
    .describe('true lists test runs instead of live runs (default false)'),
  cursor: cursorSchema,
  limit: limitSchema,
});
export type ApiRunListQuery = z.output<typeof apiRunListQuerySchema>;

export const apiRunSchema = z.object({
  id: typeIdString('run'),
  flowId: typeIdString('flw'),
  flowName: z.string(),
  /** Null for a test run of a draft. */
  flowVersion: z.number().int().nullable(),
  status: z.enum(RUN_STATUSES),
  test: z.boolean(),
  eventId: typeIdString('evt'),
  eventName: z.string(),
  correlationId: typeIdString('cor'),
  error: z.string().nullable(),
  createdAt: z.string(),
  startedAt: z.string().nullable(),
  endedAt: z.string().nullable(),
  tokens: z.number().int(),
  /** Model cost in millionths of a penny. */
  costMicroPence: z.number().int(),
});
export type ApiRun = z.infer<typeof apiRunSchema>;

export const apiStepSchema = z.object({
  id: typeIdString('stp'),
  nodeId: z.string(),
  name: z.string(),
  type: z.enum(NODE_TYPES),
  status: z.enum(STEP_STATUSES),
  attempt: z.number().int(),
  startedAt: z.string(),
  endedAt: z.string().nullable(),
  input: z.unknown(),
  output: z.unknown(),
  error: z.string().nullable(),
  logs: z.array(stepLogSchema),
});
export type ApiStep = z.infer<typeof apiStepSchema>;

export const apiRunDetailSchema = apiRunSchema.extend({ steps: z.array(apiStepSchema) });
export type ApiRunDetail = z.infer<typeof apiRunDetailSchema>;

export const apiRunPageSchema = z.object({
  items: z.array(apiRunSchema),
  nextCursor: z.string().nullable(),
});
export type ApiRunPage = z.infer<typeof apiRunPageSchema>;

export const apiRunActionSchema = z.object({
  runId: typeIdString('run'),
  status: z
    .enum(['cancelled', 'queued'])
    .describe('The run status after the action: cancelled, or queued until the engine resumes it'),
});

// ---------------------------------------------------------------------------------------------
// Approvals

export const apiApprovalListQuerySchema = z.strictObject({
  status: z.enum(APPROVAL_STATUSES).optional().describe('Only approvals with this status'),
  cursor: cursorSchema,
  limit: limitSchema,
});
export type ApiApprovalListQuery = z.output<typeof apiApprovalListQuerySchema>;

export const apiApprovalSchema = z.object({
  id: typeIdString('apr'),
  runId: typeIdString('run'),
  flowId: typeIdString('flw'),
  stepName: z.string(),
  title: z.string(),
  status: z.enum(APPROVAL_STATUSES),
  risk: z.enum(APPROVAL_RISKS),
  /** The least role that may decide it; API keys decide `approver` approvals only. */
  role: z.string(),
  sla: z.string(),
  slaDueAt: z.string(),
  slaBreachedAt: z.string().nullable(),
  createdAt: z.string(),
  decidedAt: z.string().nullable(),
});
export type ApiApproval = z.infer<typeof apiApprovalSchema>;

export const apiApprovalPageSchema = z.object({
  items: z.array(apiApprovalSchema),
  nextCursor: z.string().nullable(),
});
export type ApiApprovalPage = z.infer<typeof apiApprovalPageSchema>;

/** Body of `POST /v1/approvals/{id}` (SPEC §8). The service enforces the reject comment. */
export const apiDecideApprovalBodySchema = z.strictObject({
  decision: z
    .enum(APPROVAL_DECISIONS)
    .describe('approved or rejected; the run resumes on the matching branch'),
  comment: z.string().max(2_000).optional().describe('Required to reject'),
});

export const apiDecidedApprovalSchema = z.object({
  approvalId: typeIdString('apr'),
  runId: typeIdString('run'),
  status: z.enum(APPROVAL_DECISIONS),
  decidedAt: z.string(),
});

// ---------------------------------------------------------------------------------------------
// Ledger

export const apiLedgerListQuerySchema = z.strictObject({
  correlationId: typeIdString('cor').optional().describe('Only entries of this correlation'),
  type: z
    .string()
    .regex(LEDGER_TYPE_PATTERN, 'Use a ledger entry type such as run.completed.')
    .optional()
    .describe('Only entries of this type, for example run.completed'),
  cursor: cursorSchema,
  limit: limitSchema,
});
export type ApiLedgerListQuery = z.output<typeof apiLedgerListQuerySchema>;

export const apiLedgerPageSchema = z.object({
  items: z.array(ledgerEntrySchema),
  nextCursor: z.string().nullable(),
});
export type ApiLedgerPage = z.infer<typeof apiLedgerPageSchema>;

export const apiLedgerVerificationSchema = ledgerVerificationSchema.extend({
  /** `seq` of the `ledger.verified` entry that records this check. */
  recordedSeq: z.number().int().nullable(),
});

// ---------------------------------------------------------------------------------------------
// Events and contracts

export const apiEventDetailSchema = z.object({
  event: weirEventSchema,
  runs: z.array(z.object({ id: typeIdString('run') })),
});

export const apiEventListQuerySchema = z.strictObject({
  name: eventNameSchema.optional().describe('Only events with this name'),
  status: z.enum(EVENT_STATUSES).optional().describe('Only accepted or only blocked events'),
  correlationId: typeIdString('cor').optional().describe('Only events of this correlation'),
  test: z
    .enum(['true', 'false'])
    .default('false')
    .transform((value) => value === 'true')
    .describe('true lists test events instead of live events (default false)'),
  cursor: cursorSchema,
  limit: limitSchema,
});
export type ApiEventListQuery = z.output<typeof apiEventListQuerySchema>;

/** A list row: the event without its data and meta, which `GET /v1/events/{id}` returns (D-342). */
export const apiEventSummarySchema = weirEventSchema.omit({ data: true, meta: true });
export type ApiEventSummary = z.infer<typeof apiEventSummarySchema>;

export const apiEventPageSchema = z.object({
  items: z.array(apiEventSummarySchema),
  nextCursor: z.string().nullable(),
});
export type ApiEventPage = z.infer<typeof apiEventPageSchema>;

export const apiContractParamsSchema = z.strictObject({
  name: eventNameSchema.describe('The contract name, for example guest.checkin.early_request'),
});

/** Detail of the 404 for a contract name the workspace does not have. */
export const apiContractNotFound = (name: string): string =>
  `This workspace has no contract named ${name}.`;

export const typeIdParams = (prefix: string, description: string) =>
  z.strictObject({ id: typeIdString(prefix).describe(description) });

// ---------------------------------------------------------------------------------------------
// Contracts, agents and flows for the SDK and CLI (D-342)

/** A contract as `GET /v1/contracts` lists it: the live version and its input JSON Schema. */
const apiContractSchema = z.object({
  id: typeIdString('ctr'),
  name: z.string(),
  title: z.string(),
  description: z.string(),
  risk: z.enum(CONTRACT_RISKS),
  status: z.enum(CONTRACT_STATUSES),
  version: z.number().int(),
  /** The JSON Schema the gateway validates the data against (FR-31). */
  jsonSchema: z.record(z.string(), z.unknown()),
  updatedAt: z.string(),
});
export type ApiContract = z.infer<typeof apiContractSchema>;

export const apiContractListSchema = z.object({ items: z.array(apiContractSchema) });
export type ApiContractList = z.infer<typeof apiContractListSchema>;

/** An agent without its prompt and settings, which stay in the console. */
export const apiAgentSchema = z.object({
  id: typeIdString('ag'),
  name: z.string(),
  purpose: z.string(),
  provider: z.string(),
  model: z.string(),
  status: z.enum(AGENT_STATUSES),
  /** Names of the contracts it is granted (FR-32). */
  contracts: z.array(z.string()),
  /** Event names it subscribes to. */
  subscribes: z.array(z.string()),
  updatedAt: z.string(),
});
export type ApiAgent = z.infer<typeof apiAgentSchema>;

export const apiAgentListSchema = z.object({ items: z.array(apiAgentSchema) });
export type ApiAgentList = z.infer<typeof apiAgentListSchema>;

export const apiFlowListQuerySchema = z.strictObject({
  status: z.enum(FLOW_LIST_FILTERS).default('all').describe('all, active, paused or draft'),
  search: z.string().trim().max(200).optional().describe('Matches name, description and trigger'),
});

export const apiFlowSummarySchema = z.object({
  id: typeIdString('flw'),
  name: z.string(),
  description: z.string(),
  status: z.enum(FLOW_STATUSES),
  /** The live version; null until the first publish. */
  currentVersion: z.number().int().nullable(),
  trigger: z.object({ kind: z.enum(TRIGGER_KINDS), name: z.string() }),
  hasUnpublishedChanges: z.boolean(),
  updatedAt: z.string(),
  publishedAt: z.string().nullable(),
});
export type ApiFlowSummary = z.infer<typeof apiFlowSummarySchema>;

export const apiFlowListSchema = z.object({ items: z.array(apiFlowSummarySchema) });
export type ApiFlowList = z.infer<typeof apiFlowListSchema>;

/** One flow with its draft. `draftRevision` is the `expectedRevision` of the next save or publish. */
export const apiFlowDetailSchema = apiFlowSummarySchema.extend({
  draft: z.record(z.string(), z.unknown()),
  draftRevision: z.number().int(),
  draftHash: z.string(),
  /** Hash of the live version's definition; null until the first publish. */
  definitionHash: z.string().nullable(),
  createdAt: z.string(),
});
export type ApiFlowDetail = z.infer<typeof apiFlowDetailSchema>;

export const apiFlowVersionSchema = z.object({
  version: z.number().int(),
  note: z.string(),
  definitionHash: z.string(),
  publishedAt: z.string(),
  live: z.boolean(),
});
export type ApiFlowVersion = z.infer<typeof apiFlowVersionSchema>;

export const apiFlowVersionListSchema = z.object({ items: z.array(apiFlowVersionSchema) });

export const apiFlowVersionDetailSchema = apiFlowVersionSchema.extend({
  definition: z.record(z.string(), z.unknown()),
});
export type ApiFlowVersionDetail = z.infer<typeof apiFlowVersionDetailSchema>;

export const apiFlowVersionParamsSchema = z.strictObject({
  id: typeIdString('flw').describe('The flow ID (flw_…)'),
  version: z.coerce.number().int().min(1).describe('The version number'),
});

export const apiCreateFlowBodySchema = z.strictObject({
  name: flowNameSchema,
  description: flowDescriptionSchema.optional(),
  draft: flowDraftSchema,
});

export const apiSaveFlowDraftBodySchema = z.strictObject({
  expectedRevision: z.number().int().min(1).describe('The draftRevision you last read'),
  draft: flowDraftSchema,
  name: flowNameSchema.optional(),
  description: flowDescriptionSchema.optional(),
});

export const apiPublishFlowBodySchema = z.strictObject({
  expectedRevision: z.number().int().min(1).describe('The draftRevision you last read'),
  note: publishNoteSchema
    .default('')
    .describe('Optional change note shown in the version history (up to 500 characters)'),
});

export const apiValidateFlowBodySchema = z.strictObject({
  draft: z.record(z.string(), z.unknown()).describe('The draft to check'),
  flowId: typeIdString('flw').optional().describe('The flow the draft belongs to, if any'),
});

export const apiFlowIssueSchema = z.object({
  severity: z.enum(['error', 'warning']),
  code: z.string(),
  message: z.string(),
  nodeId: z.string().optional(),
  edgeId: z.string().optional(),
  path: z.string().optional(),
});

export const apiFlowValidationSchema = z.object({
  ok: z.boolean().describe('True when there is no error: the draft can be published'),
  errors: z.array(apiFlowIssueSchema),
  warnings: z.array(apiFlowIssueSchema),
});
export type ApiFlowValidation = z.infer<typeof apiFlowValidationSchema>;

export const apiPublishedFlowSchema = z.object({
  flow: apiFlowDetailSchema,
  version: apiFlowVersionSchema,
});
export type ApiPublishedFlow = z.infer<typeof apiPublishedFlowSchema>;

// ---------------------------------------------------------------------------------------------
// GET /v1/me (D-345): who and where the credential acts as.

export const apiMeSchema = z
  .object({
    credential: z.discriminatedUnion('kind', [
      z.object({
        kind: z.literal('api_key'),
        name: z.string(),
        prefix: z.string(),
        expiresAt: z.string().nullable(),
      }),
      z.object({
        kind: z.literal('oauth'),
        client: z.string(),
        grantId: typeIdString('ogr'),
        sessionExpiresAt: z.string(),
      }),
    ]),
    person: z
      .object({ id: typeIdString('usr'), name: z.string(), email: z.string().nullable() })
      .nullable()
      .describe('The signed-in person for a CLI session; null for an API key'),
    role: z.string().nullable().describe('The person’s role; null for an API key'),
    organisation: z.object({ id: typeIdString('org'), name: z.string(), slug: z.string() }),
    workspace: z.object({ id: typeIdString('ws'), name: z.string() }),
    scopes: z.array(z.string()).describe('What this credential can do now'),
  })
  .describe('The credential that made the request');
export type ApiMe = z.infer<typeof apiMeSchema>;
