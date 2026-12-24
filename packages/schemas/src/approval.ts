// Approvals (SPEC FR-80..84, §6.6, §7.3 `approval.sla`, §10 `approvals`; D-28, D-95, D-98, D-132).
// Shared by the engine, which creates approvals when a run parks at an approval step, withdraws
// them when the run ends and marks them past SLA, and by the approval service in packages/core,
// which decides them. Both write the same words to the ledger.
//
// Ledger summaries name the step and the flow (things a tenant named) but never the approval title,
// which is rendered from event data and can name a guest, or the person who decided (D-95).

import { z } from 'zod';
import { typeIdString } from './event';
import {
  APPROVAL_FIELD_KEY,
  APPROVAL_FIELD_LIMITS,
  APPROVAL_FIELD_TYPES,
  APPROVAL_ROLES,
  type ApprovalField,
  type ApprovalRole,
} from './flow';

/** D-28: an approval is pending until it is decided or its run stops. */
export const APPROVAL_STATUSES = ['pending', 'approved', 'rejected', 'withdrawn'] as const;
export type ApprovalStatus = (typeof APPROVAL_STATUSES)[number];

/** What a person decides (FR-82); also the approval step's output port (FR-61). */
export const APPROVAL_DECISIONS = ['approved', 'rejected'] as const;
export type ApprovalDecision = (typeof APPROVAL_DECISIONS)[number];

/** Risk tier of an approval: the trigger contract's risk, else `medium` (prototype, D-132). */
export const APPROVAL_RISKS = ['low', 'medium', 'high'] as const;
export type ApprovalRisk = (typeof APPROVAL_RISKS)[number];
export const DEFAULT_APPROVAL_RISK: ApprovalRisk = 'medium';

export const APPROVAL_LIMITS = {
  commentMax: 2000,
  titleMax: 200,
} as const;

/** Member roles that may decide an approval needing `required` (SPEC §2.1, D-98). */
const ROLES_FOR: Readonly<Record<ApprovalRole, readonly string[]>> = {
  approver: ['approver', 'admin', 'owner'],
  admin: ['admin', 'owner'],
  owner: ['owner'],
};

/** True when a member with `role` may decide an approval that needs `required`. */
export function approvalRoleAllows(role: string, required: ApprovalRole): boolean {
  return ROLES_FOR[required].includes(role);
}

const ROLE_PHRASE: Readonly<Record<ApprovalRole, string>> = {
  approver: 'an approver, admin or owner',
  admin: 'an admin or owner',
  owner: 'an owner',
};

const ROLE_NOUN: Readonly<Record<ApprovalRole, string>> = {
  approver: 'an approver',
  admin: 'an admin',
  owner: 'an owner',
};

export const isApprovalRole = (value: unknown): value is ApprovalRole =>
  typeof value === 'string' && (APPROVAL_ROLES as readonly string[]).includes(value);

/** User-facing copy (British English, sentence case, no personal data). */
export const APPROVAL_COPY = {
  notFound: 'Approval not found.',
  alreadyDecided: 'This approval has already been decided.',
  withdrawn: 'This approval was withdrawn because its run stopped.',
  runNotWaiting: 'This run is no longer waiting for this approval.',
  roleRequired: (required: ApprovalRole) =>
    `Only ${ROLE_PHRASE[required]} can decide this approval.`,
  commentRequired: 'Add a comment to explain why you are rejecting.',
  commentTooLong: `Comments can be at most ${APPROVAL_LIMITS.commentMax.toLocaleString('en-GB')} characters.`,
  decisionInvalid: 'Choose approve or reject.',
  /** D-279: delegating a pending approval to another member. */
  delegate: {
    chooseMember: 'Choose who to delegate this approval to.',
    self: 'Choose someone other than yourself.',
    notEligible: (required: ApprovalRole) =>
      `Choose a member who can decide this approval: ${ROLE_PHRASE[required]}.`,
    already: 'This approval is already delegated to them.',
    notPending: 'Only a pending approval can be delegated.',
  },
  /** D-280: a decision made while covering for an away member. */
  coverOnly: (required: ApprovalRole) =>
    `Only ${ROLE_PHRASE[required]}, or someone covering for one, can decide this approval.`,
  /** D-28: the comment of an approval withdrawn by a cancelled run. */
  withdrawnCancelled: 'Run cancelled',
  /** D-132: the comment of an approval withdrawn because the run ended another way. */
  withdrawnEnded: (status: string) => `Run ${status}`,
  log: {
    waiting: (role: ApprovalRole) => `Waiting for ${ROLE_NOUN[role]} in the approvals inbox`,
    decided: (decision: ApprovalDecision) =>
      decision === 'approved'
        ? 'Approved in the approvals inbox'
        : 'Rejected in the approvals inbox',
    /** A decision made with an API key (`POST /v1/approvals/{id}`, D-161). */
    decidedViaApi: (decision: ApprovalDecision) =>
      decision === 'approved' ? 'Approved through the API' : 'Rejected through the API',
    pastSla: 'Past SLA: still waiting for a decision',
  },
} as const;

/** Ledger summaries (SPEC §6.6, D-95, D-132): step and flow names only. */
export const APPROVAL_SUMMARY = {
  requested: (step: string, flow: string) => `${step} requested (${flow})`,
  decided: (step: string, flow: string, decision: ApprovalDecision) =>
    `${step} ${decision} (${flow})`,
  withdrawn: (step: string, flow: string) => `${step} withdrawn (${flow})`,
  slaBreached: (step: string, flow: string) => `${step} past SLA (${flow})`,
  /** D-279: the ledger names neither member (D-95); the payload carries their user IDs. */
  delegated: (step: string, flow: string) => `${step} delegated (${flow})`,
} as const;

/** The ledger type a decision writes (FR-84). */
export const approvalLedgerType = (decision: ApprovalDecision) =>
  decision === 'approved' ? ('approval.granted' as const) : ('approval.rejected' as const);

/**
 * The agent's recommendation (FR-80): the latest agent step of the run before the approval.
 * `reason` is the model's text and may name a guest, so it never goes into the ledger.
 */
export const approvalRecommendationSchema = z.strictObject({
  agentId: z.string().nullable(),
  stepName: z.string(),
  decision: z.string(),
  reason: z.string().nullable(),
});
export type ApprovalRecommendation = z.infer<typeof approvalRecommendationSchema>;

// ---------------------------------------------------------------------------------------------
// D-314: details and editable fields

/** A field as stored on the approval: its template rendered when the approval was created. */
export const approvalFormFieldSchema = z.strictObject({
  key: z.string().regex(APPROVAL_FIELD_KEY),
  label: z.string().min(1).max(APPROVAL_FIELD_LIMITS.labelMax),
  type: z.enum(APPROVAL_FIELD_TYPES),
  /** The prefilled value: text for text fields, a number (or null when blank) for numbers. */
  value: z.union([z.string(), z.number(), z.null()]),
  required: z.boolean(),
  min: z.number().optional(),
  max: z.number().optional(),
});
export type ApprovalFormField = z.infer<typeof approvalFormFieldSchema>;
export const approvalFormFieldsSchema = z
  .array(approvalFormFieldSchema)
  .max(APPROVAL_FIELD_LIMITS.maxFields);

/** A value as the approver sends it: numbers may arrive as text from a form. */
export type ApprovalValue = string | number | null;
export const approvalValuesInputSchema = z
  .record(
    z.string().max(64),
    z.union([z.string().max(APPROVAL_FIELD_LIMITS.longtextMax + 100), z.number(), z.null()]),
  )
  .refine((values) => Object.keys(values).length <= APPROVAL_FIELD_LIMITS.maxFields * 2, {
    message: 'Too many values.',
  });

export const APPROVAL_VALUES_COPY = {
  required: (label: string) => `Fill in ${label}.`,
  number: (label: string) => `${label} must be a number.`,
  min: (label: string, min: number) => `${label} must be at least ${min.toLocaleString('en-GB')}.`,
  max: (label: string, max: number) => `${label} must be at most ${max.toLocaleString('en-GB')}.`,
  tooLong: (label: string, max: number) =>
    `${label} can be at most ${max.toLocaleString('en-GB')} characters.`,
  unknown: (key: string) => `${key} is not a field of this approval.`,
  invalid: 'Check the highlighted values and try again.',
} as const;

const textMaxOf = (type: ApprovalFormField['type']) =>
  type === 'longtext' ? APPROVAL_FIELD_LIMITS.longtextMax : APPROVAL_FIELD_LIMITS.textMax;

/** A number from a value the approver typed (`1,250.50` and `£40` read as numbers), or null. */
export function approvalNumberOf(value: ApprovalValue | undefined): number | null {
  if (typeof value === 'number') return Number.isFinite(value) ? value : null;
  if (typeof value !== 'string') return null;
  const text = value.replace(/[£$€,\s]/g, '');
  if (text === '' || !/^-?\d+(\.\d+)?$/.test(text)) return null;
  const n = Number(text);
  return Number.isFinite(n) ? n : null;
}

/**
 * The stored field of an approval from the step's field and its rendered value text: numbers are
 * read from the text (blank or unreadable is null, for the approver to fill in), text is trimmed
 * and cut to its limit.
 */
export function renderedApprovalField(field: ApprovalField, rendered: string): ApprovalFormField {
  const text = rendered.trim();
  const value =
    field.type === 'number' ? approvalNumberOf(text) : text.slice(0, textMaxOf(field.type));
  return {
    key: field.key,
    label: field.label,
    type: field.type,
    value,
    required: field.required ?? false,
    ...(field.min !== undefined ? { min: field.min } : {}),
    ...(field.max !== undefined ? { max: field.max } : {}),
  };
}

export interface ApprovalValueIssue {
  key: string;
  message: string;
}

export type ApprovalValuesCheck =
  | { ok: true; values: Record<string, string | number | null>; edited: string[] }
  | { ok: false; issues: ApprovalValueIssue[] };

/**
 * D-314: the decided values of an approval's fields. Each field takes the approver's value when
 * given, else its prefilled one; required fields must not be blank, numbers must read as numbers
 * within min and max, text must fit its limit, and keys that are not fields are refused. `edited`
 * names the fields whose value differs from the prefilled one (the ledger records the keys only).
 */
export function checkApprovalValues(
  fields: readonly ApprovalFormField[],
  input: Readonly<Record<string, ApprovalValue>> = {},
): ApprovalValuesCheck {
  const issues: ApprovalValueIssue[] = [];
  const known = new Set(fields.map((f) => f.key));
  for (const key of Object.keys(input)) {
    if (!known.has(key)) issues.push({ key, message: APPROVAL_VALUES_COPY.unknown(key) });
  }
  const values: Record<string, string | number | null> = {};
  const edited: string[] = [];
  for (const field of fields) {
    const given = Object.hasOwn(input, field.key) ? input[field.key] : field.value;
    let value: string | number | null;
    if (field.type === 'number') {
      const blank =
        given === null || given === undefined || (typeof given === 'string' && given.trim() === '');
      value = blank ? null : approvalNumberOf(given);
      if (!blank && value === null) {
        issues.push({ key: field.key, message: APPROVAL_VALUES_COPY.number(field.label) });
        continue;
      }
      if (value !== null && field.min !== undefined && value < field.min) {
        issues.push({ key: field.key, message: APPROVAL_VALUES_COPY.min(field.label, field.min) });
      }
      if (value !== null && field.max !== undefined && value > field.max) {
        issues.push({ key: field.key, message: APPROVAL_VALUES_COPY.max(field.label, field.max) });
      }
    } else {
      value = given === null || given === undefined ? '' : String(given).trim();
      const max = textMaxOf(field.type);
      if (value.length > max) {
        issues.push({ key: field.key, message: APPROVAL_VALUES_COPY.tooLong(field.label, max) });
      }
    }
    if (field.required && (value === null || value === '')) {
      issues.push({ key: field.key, message: APPROVAL_VALUES_COPY.required(field.label) });
    }
    values[field.key] = value;
    const before = field.type === 'number' ? field.value : (field.value ?? '');
    if (value !== before) edited.push(field.key);
  }
  return issues.length > 0 ? { ok: false, issues } : { ok: true, values, edited };
}

/** The prefilled values of an approval's fields, by key (a rejected approval's step output). */
export function prefilledApprovalValues(
  fields: readonly ApprovalFormField[],
): Record<string, string | number | null> {
  return Object.fromEntries(fields.map((f) => [f.key, f.value]));
}

/** The service input of a decision (FR-82): reject needs a comment, approve does not. */
export const decideApprovalSchema = z
  .strictObject({
    decision: z.enum(APPROVAL_DECISIONS, { error: APPROVAL_COPY.decisionInvalid }),
    comment: z
      .string()
      .trim()
      .max(APPROVAL_LIMITS.commentMax, APPROVAL_COPY.commentTooLong)
      .optional()
      .transform((value) => (value === '' ? undefined : value)),
    /**
     * D-314: the approver's values for the approval's fields, by key. Omitted keys keep their
     * prefilled value; checked against the stored fields when approving ({@link checkApprovalValues}).
     */
    values: approvalValuesInputSchema.optional(),
  })
  .superRefine((input, ctx) => {
    if (input.decision === 'rejected' && !input.comment) {
      ctx.addIssue({ code: 'custom', path: ['comment'], message: APPROVAL_COPY.commentRequired });
    }
  });
export type DecideApprovalInput = z.input<typeof decideApprovalSchema>;

/** D-279: the service input of a delegation: the member to hand the approval to. */
export const delegateApprovalSchema = z.strictObject({
  toUserId: z
    .string({ error: APPROVAL_COPY.delegate.chooseMember })
    .regex(/^usr_[0-7][0-9a-hjkmnp-tv-z]{25}$/, APPROVAL_COPY.delegate.chooseMember),
});
export type DelegateApprovalInput = z.input<typeof delegateApprovalSchema>;

/**
 * The output of a decided approval step (FR-61, D-132), readable by later steps as
 * `steps["<approval step>"]`. `decidedBy` is the deciding member's user ID, never a name.
 */
export interface ApprovalStepOutput {
  approvalId: string;
  decision: ApprovalDecision;
  decidedBy: string | null;
  decidedAt: string;
  comment: string | null;
  /**
   * D-314: the approval's field values by key, present when the step has fields: what the approver
   * approved (possibly edited), or the prefilled values when rejected.
   */
  values?: Record<string, string | number | null>;
  /** D-314: the keys of the fields the approver changed (empty when none or rejected). */
  edited?: string[];
}

/** `approval.sla` payload (SPEC §7.3): the approval whose SLA may have passed. */
export const approvalSlaJobSchema = z.strictObject({ approvalId: typeIdString('apr') });
export type ApprovalSlaJob = z.infer<typeof approvalSlaJobSchema>;

/**
 * D-132: how a decision is handed to the engine. The run goes back to `running` with this on
 * `runs.wait_for.resolution`, and the next `run.advance` completes the parked step through `port`.
 */
export const parkedStepResolutionSchema = z.strictObject({
  stepId: typeIdString('stp'),
  port: z.enum(['out', 'approved', 'rejected']),
  output: z.unknown(),
  logs: z
    .array(z.strictObject({ level: z.enum(['debug', 'info', 'warn', 'error']), msg: z.string() }))
    .max(10)
    .optional(),
});
export type ParkedStepResolution = z.infer<typeof parkedStepResolutionSchema>;

/** Keys whose values are credentials (golden rule 6): never copied into an approval's context. */
const SECRET_KEY =
  /^(pass(word|phrase|code)?|pwd|secret|client_?secret|token|access_?token|refresh_?token|id_?token|api_?key|apikey|authori[sz]ation|cookie|set_?cookie|credentials?|private_?key|card_?number|pan|cvv|cvc|security_?code|pin|otp|session(_?id)?)$/i;

/** Text that replaces a credential in an approval's context. */
export const HIDDEN_VALUE = '[hidden]';

/** True when `key` names a credential (case-insensitive; `-` and spaces count as `_`). */
export function isSecretKey(key: string): boolean {
  return SECRET_KEY.test(key.replace(/[-\s]/g, '_'));
}

/**
 * The context an approval shows (FR-80: the trigger data), with every credential-like field
 * replaced by `[hidden]` at any depth. Built from own enumerable properties only, so prototype
 * keys never travel. Non-object data is wrapped as `{ value }`.
 */
export function approvalContextOf(data: unknown): Record<string, unknown> {
  const clean = (value: unknown, depth: number): unknown => {
    if (Array.isArray(value)) return depth > 32 ? [] : value.map((v) => clean(v, depth + 1));
    if (value !== null && typeof value === 'object') {
      if (depth > 32) return {};
      const out: Record<string, unknown> = {};
      for (const [key, inner] of Object.entries(value)) {
        Object.defineProperty(out, key, {
          value: isSecretKey(key) ? HIDDEN_VALUE : clean(inner, depth + 1),
          enumerable: true,
          writable: true,
          configurable: true,
        });
      }
      return out;
    }
    return value;
  };
  const cleaned = clean(data, 0);
  if (cleaned !== null && typeof cleaned === 'object' && !Array.isArray(cleaned)) {
    return cleaned as Record<string, unknown>;
  }
  return data === undefined ? {} : { value: cleaned };
}
